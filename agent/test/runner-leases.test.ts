// SPDX-License-Identifier: AGPL-3.0-only
// The runner on step leases: it runs its queue's first unfinished lease, goes idle when every
// lease is done, refuses a queue that is not its own, and leaves a lone search the moment a
// queue arrives (the first boost), so it never runs past steps of the other box's lease.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Runner, nextLease, parseLeaseQueue, readHeartbeat, statePaths } from '../src/runner.ts';
import type { LeaseQueue } from '../src/runner.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 4000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await sleep(10);
  }
}

// A stand-in for `bombe search`: logs its arguments; on a lease it appends one ledger line per
// step of the range the ledger lacks, as the engine does; alone, it searches until stopped.
function box() {
  const root = mkdtempSync(join(tmpdir(), 'bombe-lease-'));
  const p = statePaths(root);
  mkdirSync(p.state, { recursive: true });
  mkdirSync(dirname(p.bin), { recursive: true });
  writeFileSync(
    p.bin,
    `#!/bin/sh
d=$(dirname "$0")
echo "$*" >> "$d/args"
from=""; steps=""; ledger=""
while [ $# -gt 0 ]; do
  case "$1" in
    --from-step) from=$2; shift;;
    --steps) steps=$2; shift;;
    --ledger) ledger=$2; shift;;
  esac
  shift
done
if [ -z "$from" ]; then exec sleep 30; fi
s=$from; end=$((from + steps))
while [ $s -lt $end ]; do
  grep -q "\\"step\\":$s," "$ledger" 2>/dev/null || echo "{\\"puzzle\\":71,\\"seed\\":\\"s\\",\\"step\\":$s,\\"block\\":0}" >> "$ledger"
  s=$((s + 1))
done
exit 0
`,
  );
  chmodSync(p.bin, 0o755);
  const args = () => (existsSync(join(dirname(p.bin), 'args')) ? readFileSync(join(dirname(p.bin), 'args'), 'utf8').trim().split('\n') : []);
  // Only whole lines: the stand-in engine may be mid-append (runner.ts ledgerSteps does the same).
  const steps = () => {
    const text = readFileSync(p.ledger, 'utf8');
    return text.slice(0, text.lastIndexOf('\n') + 1).split('\n').filter(Boolean).map((l) => JSON.parse(l).step as number);
  };
  const queue = (leases: [number, number, number][], seed = 's') =>
    writeFileSync(p.leases, JSON.stringify({ format: 'bombe/lease-queue/v1', puzzle: 71, seed, leases: leases.map(([id, from, n]) => ({ id, from, steps: n })) }));
  return { root, p, args, steps, queue, done: () => rmSync(root, { recursive: true, force: true }) };
}

test('parseLeaseQueue and nextLease', () => {
  const q: LeaseQueue = { format: 'bombe/lease-queue/v1', puzzle: 71, seed: 's', leases: [{ id: 1, from: 10, steps: 2 }, { id: 2, from: 30, steps: 2 }] };
  const text = JSON.stringify(q);
  assert.deepEqual(parseLeaseQueue(text, 71, 's'), q);
  assert.throws(() => parseLeaseQueue(text, 71, 'other'), /not for puzzle/);
  assert.throws(() => parseLeaseQueue(text, 70, 's'), /not for puzzle/);
  assert.throws(() => parseLeaseQueue(JSON.stringify({ ...q, leases: [{ id: 1, from: -1, steps: 2 }] }), 71, 's'), /malformed/);
  assert.throws(() => parseLeaseQueue(JSON.stringify({ ...q, leases: [{ id: 1, from: 0, steps: 0 }] }), 71, 's'), /malformed/);
  assert.equal(nextLease(q, new Set())!.id, 1);
  assert.equal(nextLease(q, new Set([10, 11]))!.id, 2);
  assert.equal(nextLease(q, new Set([10, 11, 30, 31])), null);
});

test('runner: runs its leases in order, then waits idle for the next one', async () => {
  const b = box();
  const r = new Runner({ root: b.root, seed: 's', leases: true, pollMs: 20, log: () => {} });
  const run = r.run();
  try {
    await until(() => readHeartbeat(b.root)?.state === 'idle');
    assert.equal(b.args().length, 0); // no queue yet: nothing runs, nothing resumes alone
    b.queue([[1, 40, 3], [2, 7, 2]]);
    await until(() => existsSync(b.p.ledger) && b.steps().length === 5);
    await until(() => readHeartbeat(b.root)?.state === 'idle');
    assert.deepEqual(b.steps(), [40, 41, 42, 7, 8]);
    assert.ok(b.args()[0].includes('--from-step 40 --steps 3') && !b.args()[0].includes('--blocks'));
    // A finished lease is not run again; a new one is picked up.
    b.queue([[1, 40, 3], [2, 7, 2], [3, 100, 1]]);
    await until(() => b.steps().includes(100));
    assert.equal(b.args().length, 3);
    // A queue for another seed is refused: the runner stays idle.
    b.queue([[4, 200, 1]], 'other');
    await sleep(150);
    assert.ok(!b.steps().includes(200));
    assert.equal(readHeartbeat(b.root)?.state, 'idle');
  } finally {
    r.stop();
    await run;
    b.done();
  }
});

test('runner: a lone search stops when a queue arrives and continues on its lease', async () => {
  const b = box();
  const r = new Runner({ root: b.root, seed: 's', pollMs: 20, log: () => {} });
  const run = r.run();
  try {
    await until(() => b.args().length === 1);
    assert.ok(b.args()[0].includes('--blocks 1000000000000'));
    b.queue([[1, 5, 2]]);
    await until(() => existsSync(b.p.ledger) && b.steps().length === 2);
    assert.ok(b.args()[1].includes('--from-step 5 --steps 2'));
    assert.equal(r.restarts, 0); // a switch, not a crash
  } finally {
    r.stop();
    await run;
    b.done();
  }
});

test('action leases: the controller writes a checked queue; a bad one never reaches the disk', async () => {
  const { spawnSync } = await import('node:child_process');
  const b = box();
  try {
    const runner = join(import.meta.dirname, '..', 'src', 'runner.ts');
    const send = (q: unknown) => JSON.parse(spawnSync(process.execPath, [runner, 'action', 'leases', '--root', b.root], { input: JSON.stringify(q), encoding: 'utf8' }).stdout.trim());
    const q = { format: 'bombe/lease-queue/v1', puzzle: 71, seed: 's', leases: [{ id: 1, from: 3, steps: 4 }] };
    assert.deepEqual(send(q), { ok: true, leases: 1 });
    assert.deepEqual(JSON.parse(readFileSync(b.p.leases, 'utf8')), q);
    assert.equal(send({ ...q, puzzle: 70 }).ok, false);
    assert.equal(send({ ...q, leases: [{ id: 1, from: 3, steps: 'x' }] }).ok, false);
    assert.deepEqual(JSON.parse(readFileSync(b.p.leases, 'utf8')), q);
  } finally {
    b.done();
  }
});
