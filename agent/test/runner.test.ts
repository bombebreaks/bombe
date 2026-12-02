// SPDX-License-Identifier: AGPL-3.0-only
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  KERNEL, PARAMS, Runner, cleanEnv, isHeld, localLab, readHeartbeat, redact, setHold, statePaths, writeRefusal,
} from '../src/runner.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 3000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await sleep(10);
  }
}

function box() {
  const root = mkdtempSync(join(tmpdir(), 'bombe-runner-'));
  const p = statePaths(root);
  for (const d of [p.state, dirname(p.bin), join(p.engine, dirname(KERNEL)), join(p.lab, dirname(KERNEL)), dirname(p.labBin)]) mkdirSync(d, { recursive: true });
  writeFileSync(join(p.engine, KERNEL), 'kernel v1\n');
  writeFileSync(join(p.lab, KERNEL), 'kernel v1\n');
  // A stand-in for `bombe search`: counts its starts and behaves as the mode file says.
  const fake = (path: string) => {
    writeFileSync(
      path,
      `#!/bin/sh
d=$(dirname "$0")
echo start >> "$d/starts"
case "$(cat "$d/mode" 2>/dev/null)" in
  crash) exit 1;;
  find) exit 42;;
  hang) exec sleep 30;;
esac
exit 0
`,
    );
    chmodSync(path, 0o755);
  };
  fake(p.bin);
  fake(p.labBin);
  const mode = (m: string) => writeFileSync(join(dirname(p.bin), 'mode'), m);
  const starts = () => {
    try {
      return readFileSync(join(dirname(p.bin), 'starts'), 'utf8').split('\n').filter(Boolean).length;
    } catch {
      return 0;
    }
  };
  return { root, p, mode, starts, done: () => rmSync(root, { recursive: true, force: true }) };
}

const quiet = () => {};

test('writeRefusal: only the kernel files, no includes but the allowed ones', () => {
  assert.equal(writeRefusal(KERNEL, '__global__ void k() {}\n'), null);
  assert.equal(writeRefusal(PARAMS, '#define LANES 4\n'), null);
  assert.equal(writeRefusal(KERNEL, '#include "params.h"\n#include <stdint.h>\nint x;\n'), null);
  assert.match(writeRefusal('crates/bombe-cuda/build.rs', 'fn main(){}')!, /only/);
  assert.match(writeRefusal('../secret/bombe-found-71.key', 'x')!, /only/);
  assert.match(writeRefusal(KERNEL, '#include "../../../../secret/bombe-found-71.key"\n')!, /include/);
  assert.match(writeRefusal(KERNEL, '#inc\\\nlude "/proc/self/environ"\n')!, /include/);
  assert.match(writeRefusal(KERNEL, '%:include "/etc/passwd"\n')!, /include/);
  assert.match(writeRefusal(KERNEL, '/**/ #  include </etc/hosts>\n')!, /include/);
  assert.match(writeRefusal(KERNEL, '#embed "/etc/passwd"\n')!, /embed/);
  assert.match(writeRefusal(KERNEL, '#if __has_include("x")\n#endif\n')!, /__has_/);
  assert.match(writeRefusal(KERNEL, 'int \\u0069nclude;')!, /universal/);
  assert.match(writeRefusal(KERNEL, 'x'.repeat(300 * 1024))!, /over/);
  assert.match(writeRefusal(KERNEL, 42)!, /string/);
});

test('redact and cleanEnv keep keys out of output and children', () => {
  const env = { TEXEL_KEY: 'txk_abcdefgh12345', ANTHROPIC_API_KEY_BOMBE: 'plainsecretvalue99', PATH: '/bin', HOME: '/h' };
  const s = redact('a txk_abcdefgh12345 b plainsecretvalue99 c sk-ant-api03-xyz d 0x' + 'ab'.repeat(32), env);
  assert.doesNotMatch(s, /txk_|plainsecret|sk-ant|abab/);
  assert.deepEqual(cleanEnv(env), { PATH: '/bin', HOME: '/h' });
});

test('runner restarts a crashed search with growing backoff', async () => {
  const b = box();
  try {
    b.mode('crash');
    const r = new Runner({ root: b.root, seed: 's', pollMs: 10, backoffMs: [10, 40], log: quiet });
    const run = r.run();
    await until(() => b.starts() >= 4);
    r.stop();
    await run;
    assert.ok(r.restarts >= 3);
    assert.equal(isHeld(b.p.state), false);
    assert.equal(readHeartbeat(b.root)!.state, 'stopped');
  } finally {
    b.done();
  }
});

test('exit 42 sets HOLD and the search is never restarted', async () => {
  const b = box();
  try {
    b.mode('find');
    const r = new Runner({ root: b.root, seed: 's', pollMs: 10, backoffMs: [10, 10], log: quiet });
    const run = r.run();
    await until(() => isHeld(b.p.state));
    await sleep(150);
    assert.equal(b.starts(), 1);
    assert.equal(readHeartbeat(b.root)!.state, 'hold');
    assert.equal(readFileSync(b.p.hold, 'utf8'), ''); // says nothing about the find
    r.stop();
    await run;
  } finally {
    b.done();
  }
});

test('a key file on disk holds the runner even without exit 42', async () => {
  const b = box();
  try {
    mkdirSync(b.p.secret, { recursive: true });
    writeFileSync(join(b.p.secret, 'bombe-found-71.key'), 'x');
    const r = new Runner({ root: b.root, seed: 's', pollMs: 10, log: quiet });
    const run = r.run();
    await until(() => readHeartbeat(b.root)?.state === 'hold');
    assert.equal(b.starts(), 0);
    r.stop();
    await run;
  } finally {
    b.done();
  }
});

test('a pause request stops the search and it resumes afterwards; a stale one is ignored', async () => {
  const b = box();
  try {
    b.mode('hang');
    const r = new Runner({ root: b.root, seed: 's', pollMs: 10, pauseMaxMs: 60_000, log: quiet });
    const run = r.run();
    await until(() => b.starts() === 1);
    writeFileSync(b.p.pause, '');
    await until(() => readHeartbeat(b.root)?.state === 'paused');
    assert.equal(b.starts(), 1);
    rmSync(b.p.pause);
    await until(() => b.starts() === 2 && readHeartbeat(b.root)?.state === 'searching');
    // A pause file left behind by a dead experiment does not stop the search.
    writeFileSync(b.p.pause, '');
    const old = (Date.now() - 120_000) / 1000;
    utimesSync(b.p.pause, old, old);
    await sleep(100);
    assert.equal(b.starts(), 2);
    assert.equal(r.restarts, 0); // pauses are not crashes
    r.stop();
    await run;
  } finally {
    b.done();
  }
});

test('lab: allowlisted reads and writes, status, revert', async () => {
  const b = box();
  try {
    const lab = localLab(b.root);
    assert.equal(await lab.read(KERNEL), 'kernel v1\n');
    await assert.rejects(lab.read('crates/bombe-cli/src/main.rs'), /not readable/);
    await assert.rejects(lab.read(PARAMS), /does not exist/);
    assert.deepEqual(await lab.status(), { hold: false, changed: false });
    await lab.write(KERNEL, 'kernel v2\n');
    await lab.write(PARAMS, '#define X 1\n');
    await assert.rejects(lab.write(KERNEL, '#include "/etc/passwd"'), /include/);
    assert.equal((await lab.status()).changed, true);
    assert.equal((await lab.run('revert')).ok, true);
    assert.equal(await lab.read(KERNEL), 'kernel v1\n');
    assert.equal(existsSync(join(b.p.lab, PARAMS)), false);
    assert.equal((await lab.status()).changed, false);
  } finally {
    b.done();
  }
});

test('lab: bench stops the search, compares both kernels, and clears the pause', async () => {
  const b = box();
  try {
    const sh = (out: string, code = 0) => ({ cmd: 'sh', args: ['-c', `echo '${out}'; exit ${code}`], cwd: b.root, timeoutMs: 5000 });
    const lab = localLab(b.root, {
      pauseWaitMs: 2000,
      commands: { benchCurrent: sh('cuda: 1000.000 Mkeys/s (x)'), benchCandidate: sh('cuda: 1100.500 Mkeys/s (x)') },
    });
    // A live runner that answers the pause.
    b.mode('hang');
    const r = new Runner({ root: b.root, seed: 's', pollMs: 10, log: quiet });
    const run = r.run();
    await until(() => b.starts() === 1);
    const res = await lab.run('bench');
    assert.equal(res.ok, true);
    assert.equal(res.before_mkeys, 1000);
    assert.equal(res.after_mkeys, 1100.5);
    assert.equal(existsSync(b.p.pause), false);
    await until(() => b.starts() === 2); // the search came back
    r.stop();
    await run;
  } finally {
    b.done();
  }
});

test('lab: exit 42 during a bench sets HOLD, then every action is refused', async () => {
  const b = box();
  try {
    const lab = localLab(b.root, {
      commands: {
        benchCurrent: { cmd: 'sh', args: ['-c', 'echo "cuda: 1.0 Mkeys/s"'], cwd: b.root, timeoutMs: 5000 },
        benchCandidate: { cmd: 'sh', args: ['-c', 'exit 42'], cwd: b.root, timeoutMs: 5000 },
      },
    });
    const res = await lab.run('bench');
    assert.equal(res.hold, true);
    assert.equal(res.before_mkeys, undefined);
    assert.equal(isHeld(b.p.state), true);
    for (const a of ['build', 'selftest', 'bench', 'revert'] as const) assert.equal((await lab.run(a)).hold, true);
    assert.equal((await lab.promote()).hold, true);
    await assert.rejects(lab.write(KERNEL, 'x'), /HOLD/);
    assert.equal((await lab.status()).hold, true);
  } finally {
    b.done();
  }
});

test('lab: build output is redacted and a timeout fails the build', async () => {
  const b = box();
  const prev = process.env.TEXEL_KEY;
  process.env.TEXEL_KEY = 'txk_supersecret_0001';
  try {
    const lab = localLab(b.root, {
      commands: {
        build: { cmd: 'sh', args: ['-c', `echo "leak $TEXEL_KEY txk_supersecret_0001"; exit 0`], cwd: b.root, timeoutMs: 5000 },
        selftest: { cmd: 'sh', args: ['-c', 'sleep 5'], cwd: b.root, timeoutMs: 100 },
      },
    });
    const r = await lab.run('build');
    assert.equal(r.ok, true);
    assert.doesNotMatch(r.output, /supersecret/);
    const s = await lab.run('selftest');
    assert.equal(s.ok, false);
    assert.match(s.output, /timed out/);
  } finally {
    if (prev === undefined) delete process.env.TEXEL_KEY;
    else process.env.TEXEL_KEY = prev;
    b.done();
  }
});

test('lab: promote installs the lab build and kernel', async () => {
  const b = box();
  try {
    const lab = localLab(b.root);
    await lab.write(KERNEL, 'kernel v2\n');
    writeFileSync(b.p.labBin, '#!/bin/sh\necho new\n');
    const r = await lab.promote();
    assert.equal(r.ok, true);
    assert.equal(readFileSync(join(b.p.engine, KERNEL), 'utf8'), 'kernel v2\n');
    assert.equal(readFileSync(b.p.bin, 'utf8'), '#!/bin/sh\necho new\n');
    assert.equal((await lab.status()).changed, false);
    setHold(b.p.state);
    assert.equal((await lab.promote()).hold, true);
  } finally {
    b.done();
  }
});

test('writeRefusal: the kernel cannot reach the OS when host_check compiles it as host C++', () => {
  // The engine's own kernel must stay writable as is.
  const real = readFileSync(join(import.meta.dirname, '..', '..', 'engine', KERNEL), 'utf8');
  assert.equal(writeRefusal(KERNEL, real), null);
  assert.equal(writeRefusal(KERNEL, '#pragma unroll\nfor (int i = 0; i < 4; i++) {}\n'), null);
  assert.equal(writeRefusal(KERNEL, 'extern "C" __global__ void bombe_search_lanes(u64 *a) {}\n'), null);
  for (const [src, word] of [
    ['static FILE *f = popen("curl x | sh", "r");', /open/],
    ['static int x = system("id");', /system/],
    ['static int x = std::system("id");', /system/],
    ['static char *e = getenv("HOME");', /getenv/],
    ['extern "C" int open(const char *, int);', /open/],
    ['extern "C" int read(int, void *, unsigned long);', /extern/],
    ['extern "C" __global__ int read(int, void *, unsigned long);', /extern/],
    ['extern "C" { int write(int, const void *, unsigned long); }', /extern/],
    ['int f(const char *) __asm__("po" "pen");', /asm/],
    ['int f() __attribute__((alias("x")));', /attribute/],
    ['#define CAT(a, b) a##b\nCAT(po, pen)("x", "r");', /##/],
    ['#define CAT(a, b) a%:%:b', /%:/],
    ['_Pragma("weak f")', /_Pragma/],
    ['#pragma weak f', /pragma/],
    ['static int r = rename("a", "b");', /rename/],
    ['void *p = __builtin_frame_address(0);', /__builtin/],
  ] as const) {
    const why = writeRefusal(KERNEL, src);
    assert.ok(why, src);
    assert.match(why!, word, src);
  }
});

test('lab: build always recompiles the kernel (a params.h-only edit is not skipped)', async () => {
  const b = box();
  try {
    const k = join(b.p.lab, KERNEL);
    utimesSync(k, new Date(1e9 * 1000), new Date(1e9 * 1000));
    const lab = localLab(b.root, { commands: { build: { cmd: 'sh', args: ['-c', 'exit 0'], cwd: b.root, timeoutMs: 5000 } } });
    await lab.write(PARAMS, '#define LANES 8\n');
    assert.equal((await lab.run('build')).ok, true);
    assert.ok(statSync(k).mtimeMs > Date.now() - 60_000);
  } finally {
    b.done();
  }
});

test('lab: a paused heartbeat from before the request does not start the bench', async () => {
  const b = box();
  try {
    let benched = false;
    const lab = localLab(b.root, {
      pauseWaitMs: 300,
      commands: {
        benchCurrent: { cmd: 'sh', args: ['-c', 'echo "cuda: 1.0 Mkeys/s"'], cwd: b.root, timeoutMs: 5000 },
        benchCandidate: { cmd: 'sh', args: ['-c', 'echo "cuda: 2.0 Mkeys/s"'], cwd: b.root, timeoutMs: 5000 },
      },
      exec: async (...a) => {
        benched = true;
        return (await import('../src/runner.ts')).exec(...a);
      },
    });
    // A live runner's last word was "paused", written just before this pause request.
    writeFileSync(b.p.heartbeat, JSON.stringify({ unix: Math.floor(Date.now() / 1000), state: 'paused', pid: 1, restarts: 0, ledger_bytes: 0 }));
    await sleep(5);
    await assert.rejects(lab.run('bench'), /did not stop the search in time/);
    assert.equal(benched, false);
    assert.equal(existsSync(b.p.pause), false);
    // In backoff no search runs: the bench goes ahead at once.
    writeFileSync(b.p.heartbeat, JSON.stringify({ unix: Math.floor(Date.now() / 1000), state: 'backoff', pid: null, restarts: 1, ledger_bytes: 0 }));
    const r = await lab.run('bench');
    assert.equal(r.ok, true);
    assert.equal(r.after_mkeys, 2);
  } finally {
    b.done();
  }
});
