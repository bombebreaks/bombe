// SPDX-License-Identifier: AGPL-3.0-only
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KERNEL, isHeld, type Exec, type ExecResult } from '../src/runner.ts';
import { mergeLedger, provision, provisionSteps, pull, q, rent, sshArgs, sshLab } from '../src/provision.ts';
import { texel } from '../src/texel.ts';
import { TEST_PUB, insId, serve, wallet } from './texel-mock.ts';

const target = { host: 'gpu.example', port: 40022, user: 'ubuntu', key: '/keys/bombe_gpu' };
const ok = (stdout = '', code: number | null = 0): ExecResult => ({ code, signal: null, timedOut: false, out: stdout, stdout });

// Records every command instead of running it.
function recorder(answer: (cmd: string, args: string[], input?: string) => ExecResult = () => ok()) {
  const calls: { cmd: string; args: string[]; input?: string }[] = [];
  const exec: Exec = async (cmd, args, o = {}) => {
    calls.push({ cmd, args, input: o.input?.toString() });
    return answer(cmd, args, o.input?.toString());
  };
  return { exec, calls };
}

test('ssh uses the dedicated key only, and its own known_hosts', () => {
  const a = sshArgs(target);
  assert.deepEqual(a.slice(0, 2), ['-i', '/keys/bombe_gpu']);
  assert.ok(a.includes('IdentitiesOnly=yes'));
  assert.ok(a.includes('BatchMode=yes'));
  // The owner's ssh config never applies, and nothing is forwarded to the box.
  assert.equal(a[a.indexOf('-F') + 1], '/dev/null');
  assert.ok(a.includes('ForwardAgent=no') && a.includes('ClearAllForwardings=yes'));
  assert.ok(a.some((x) => x.startsWith('UserKnownHostsFile=') && x.endsWith('bombe_known_hosts')));
  assert.deepEqual(a.slice(-3), ['-p', '40022', 'ubuntu@gpu.example']);
  assert.equal(q("it's"), `'it'\\''s'`);
});

test('bring-up steps: source only, toolchains, gpu-check, runner with the quoted seed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bombe-prov-'));
  try {
    const steps = provisionSteps({ target, seed: "block 900000's hash", engineDir: '/src/engine', agentDir: '/src/agent', nodeVersion: 'v25.9.0' });
    const names = steps.map((s) => s.name);
    assert.deepEqual(names, [
      'layout', 'upload engine source', 'upload runner', 'install Rust if missing', 'install Node v25.9.0 if missing',
      'build and gpu-check', 'install binary and lab copy', 'start the runner',
    ]);
    const upload = steps[1].local!;
    for (const x of ["'target'", "'*.key'", "'.env'", "'.git'", "'/src/engine'", "'/keys/bombe_gpu'"]) assert.ok(upload.includes(x), x);
    assert.match(steps[2].local!, /package\.json src\/runner\.ts/);
    assert.match(steps[4].remote!, /sha256sum -c/);
    assert.equal(steps[5].remote, 'cd bombe/engine && scripts/gpu-check.sh');
    assert.ok(steps.at(-1)!.remote!.includes(`--seed 'block 900000'\\''s hash'`));
    // The box searches the controller's puzzle: #71 unless BOMBE_PUZZLE says another, and never a made-up one.
    assert.match(steps.at(-1)!.remote!, / --puzzle 71 /);
    assert.match(provisionSteps({ target, seed: 's', puzzle: 60 }).at(-1)!.remote!, / --puzzle 60 /);
    for (const bad of [0, 161, 1.5, Number.NaN]) assert.throws(() => provisionSteps({ target, seed: 's', puzzle: bad }), /is not one of #1..#160/);
    assert.match(steps[0].remote!, /-m 700 bombe\/secret/);
    // With a controller ledger, the new box resumes from it (and never over its own).
    writeFileSync(join(dir, 'ledger.jsonl'), '{"step":0}\n');
    const withLedger = provisionSteps({ target, seed: 's', ledger: join(dir, 'ledger.jsonl') });
    const restore = withLedger.find((s) => s.name === 'restore the ledger')!;
    assert.equal(restore.input, '{"step":0}\n');
    assert.match(restore.remote!, /^test -s /);
    // Nothing in any step carries an API key or reads an env file.
    assert.doesNotMatch(JSON.stringify(withLedger), /ANTHROPIC|TEXEL_KEY|BOMBE_AGENT_KEY|source .*\.env/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI up: the seed is --seed or else BOMBE_SEED, and with neither nothing reaches the box', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bombe-up-seed-'));
  // A stand-in ssh that runs nothing: it records each remote command and drops its stdin.
  writeFileSync(join(dir, 'ssh'), `#!/bin/sh\nfor a; do last="$a"; done\nprintf '%s\\n' "$last" >> "${dir}/calls"\ncat > /dev/null\n`);
  chmodSync(join(dir, 'ssh'), 0o755);
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${dir}:${process.env.PATH}`, BOMBE_STATE_DIR: join(dir, 'state'), BOMBE_SSH_KEY: join(dir, 'bombe_gpu') };
  for (const k of ['BOMBE_SEED', 'BOMBE_PUZZLE', 'BOMBE_TELEGRAM_TOKEN', 'BOMBE_TELEGRAM_CHAT']) delete env[k];
  const up = (extra: NodeJS.ProcessEnv) =>
    spawnSync(process.execPath, ['src/provision.ts', 'up', '--host', 'gpu.example'], { cwd: join(import.meta.dirname, '..'), env: { ...env, ...extra }, encoding: 'utf8' });
  try {
    for (const none of [{}, { BOMBE_SEED: '' }]) {
      const r = up(none);
      assert.equal(r.status, 1);
      assert.match(r.stderr, /--seed is required/);
      assert.equal(existsSync(join(dir, 'calls')), false);
    }
    const r = up({ BOMBE_SEED: "block 900000's hash" });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(readFileSync(join(dir, 'calls'), 'utf8').includes(`--seed 'block 900000'\\''s hash'`));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('provision stops at the first failure, and exit 42 means HOLD', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bombe-prov-'));
  try {
    const fail = recorder((cmd, args) => (args.at(-1)!.includes('gpu-check') ? ok('nvcc failed', 1) : ok()));
    await assert.rejects(provision({ target, seed: 's' }, { exec: fail.exec, log: () => {} }), /build and gpu-check failed/);
    assert.ok(!fail.calls.some((c) => c.args.at(-1)!.includes('runner.ts run')));

    const found = recorder((cmd, args) => (args.at(-1)!.includes('gpu-check') ? ok('MATCH', 42) : ok()));
    await assert.rejects(provision({ target, seed: 's' }, { exec: found.exec, log: () => {}, stateDir: dir }), /HOLD/);
    assert.equal(isHeld(dir), true);
    assert.ok(!found.calls.some((c) => c.args.at(-1)!.includes('runner.ts run')));

    const good = recorder();
    await provision({ target, seed: 's' }, { exec: good.exec, log: () => {} });
    assert.equal(good.calls.filter((c) => c.cmd === 'sh').length, 2); // the two uploads
    assert.match(good.calls.at(-1)!.args.at(-1)!, /runner\.ts run/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ledger merge: append-only, torn last line waits, divergence is a conflict', () => {
  const a = '{"step":0}\n', b = '{"step":1}\n';
  assert.deepEqual(mergeLedger('', a + b), { text: a + b, added: 2, conflict: false });
  assert.deepEqual(mergeLedger(a, a + b + '{"st'), { text: a + b, added: 1, conflict: false });
  assert.deepEqual(mergeLedger(a + b, ''), { text: a + b, added: 0, conflict: false });
  assert.deepEqual(mergeLedger(a + b, a), { text: a + b, added: 0, conflict: false });
  assert.deepEqual(mergeLedger(a, b), { text: a, added: 0, conflict: true });
});

test('pull copies new ledger lines and the HOLD flag', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bombe-pull-'));
  try {
    writeFileSync(join(dir, 'ledger.jsonl'), '{"step":0}\n');
    let hold = false;
    const r = recorder((cmd, args) => {
      const c = args.at(-1)!;
      if (c.includes('cat bombe/state/ledger.jsonl')) return ok('{"step":0}\n{"step":1}\n{"ste');
      return ok(JSON.stringify({ ok: true, hold, changed: false, heartbeat: { unix: 1, state: hold ? 'hold' : 'searching', pid: 9, restarts: 0, ledger_bytes: 22 } }) + '\n');
    });
    const p1 = await pull(target, dir, { exec: r.exec });
    assert.deepEqual([p1.added, p1.hold, p1.conflict, p1.heartbeat!.state], [1, false, false, 'searching']);
    assert.equal(readFileSync(join(dir, 'ledger.jsonl'), 'utf8'), '{"step":0}\n{"step":1}\n');
    assert.equal(isHeld(dir), false);
    hold = true;
    const p2 = await pull(target, dir, { exec: r.exec });
    assert.equal(p2.hold, true);
    assert.equal(isHeld(dir), true);

    writeFileSync(join(dir, 'ledger.jsonl'), '{"step":7}\n');
    const p3 = await pull(target, dir, { exec: r.exec });
    assert.equal(p3.conflict, true);
    assert.equal(readFileSync(join(dir, 'ledger.jsonl'), 'utf8'), '{"step":7}\n');
    assert.ok(readdirSync(dir).some((f) => f.startsWith('ledger.conflict-')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('sshLab: fixed remote commands, checks on this end too', async () => {
  const r = recorder((cmd, args, input) => {
    const c = args.at(-1)!;
    if (c.includes(' read ')) return ok(JSON.stringify({ ok: true, content: 'kernel v1' }));
    if (c.includes(' write ')) return ok(JSON.stringify({ ok: true, got: input }));
    if (c.includes(' bench ')) return ok(JSON.stringify({ ok: true, before_mkeys: 1, after_mkeys: 2, output: '' }));
    if (c.includes(' status ')) return ok(JSON.stringify({ ok: true, hold: false, changed: true }));
    return ok('not json', 255);
  });
  const lab = sshLab(target, { exec: r.exec });
  assert.equal(await lab.read(KERNEL), 'kernel v1');
  await lab.write(KERNEL, 'kernel v2');
  assert.equal(r.calls[1].input, 'kernel v2');
  assert.equal((await lab.run('bench')).after_mkeys, 2);
  assert.deepEqual(await lab.status(), { hold: false, changed: true });
  assert.match(r.calls[0].args.at(-1)!, /node bombe\/agent\/src\/runner\.ts action read 'crates\/bombe-cuda\/kernels\/search\.cu' --root bombe$/);
  const before = r.calls.length;
  await assert.rejects(lab.read('/etc/passwd'), /not readable/);
  await assert.rejects(lab.write(KERNEL, '#include "/etc/passwd"'), /include/);
  await assert.rejects(lab.run('rm -rf /' as any), /unknown action/);
  assert.equal(r.calls.length, before); // refused before anything left this machine
  await assert.rejects(lab.run('revert'), /lab over ssh failed/);
  assert.ok(existsSync('/') && r.calls.every((c) => c.cmd === 'ssh'));
});

test('rent: a fresh rent waits until the box runs; a second rent adopts it instead of renting twice', async () => {
  const token = 'jupyter-token-sentinel-not-real';
  const w = wallet({ token });
  const m = await serve(w);
  try {
    const t = texel({ key: 'txk_test_key_not_real_0123', base: m.base });
    const o = { gpu: 'rtx-3090', cap: { credits: 15, env: 'TEXEL_DAILY_CAP' }, publicKey: TEST_PUB };
    const first = await rent(t, o);
    assert.deepEqual(first, { instance: insId(1), adopted: false, gpu: 'rtx-3090', host: '192.0.2.10', port: 40022, user: 'root' });
    const second = await rent(t, o);
    assert.deepEqual(second, { ...first, adopted: true });
    assert.deepEqual(w.created, [{ gpu: 'rtx-3090' }]);
    // This is what the CLI prints: no Jupyter token in it.
    assert.ok(!JSON.stringify([first, second]).includes(token));
    // Without a cap for the main key nothing is rented, adopted or written.
    const fresh = wallet();
    const f = await serve(fresh);
    try {
      await assert.rejects(rent(texel({ key: 'txk_test_key_not_real_0123', base: f.base }), { ...o, cap: { credits: null, env: 'TEXEL_DAILY_CAP' } }), /set TEXEL_DAILY_CAP/);
      assert.deepEqual([fresh.created, fresh.added], [[], []]);
    } finally {
      await f.close();
    }
  } finally {
    await m.close();
  }
});
