// SPDX-License-Identifier: AGPL-3.0-only
// Step leases: with a boost box, two runners share the public block order. The controller owns
// one counter (this book, on its disk) and hands each box leases of consecutive steps, so every
// step is leased once. A box runs its queue (runner.ts) and resumes inside its own lease. When a
// box dies, the steps of its leases that no ledger holds go back out first, before new ones.
// The book never leaves the controller: a lease says how far the search has got inside the day.

import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Lease, LeaseQueue } from '../runner.ts';

export type Holder = 'main' | 'boost';

export interface Held extends Lease {
  holder: Holder;
  issued_unix: number;
}
export interface Range {
  from: number;
  steps: number;
}
export interface LeaseBook {
  format: 'bombe/lease-book/v1';
  puzzle: number;
  seed: string;
  /** The first step never leased. */
  next: number;
  /** Steps in the order: 2^30 for #71. */
  end: number;
  /** Steps a new lease gets. */
  size: number;
  next_id: number;
  open: Held[];
  /** Steps of dead leases, handed out before `next`. */
  returned: Range[];
}

// About 3 hours of one 3090 at #71's 2^40-key blocks (874 s a block, measured 30 Nov 2026), 1.3 hours
// of a 4090 (385 s); the queue depth keeps a box busy while the controller is away for a while.
export const LEASE_STEPS = 12;
export const QUEUE_DEPTH = 3;

export function newBook(o: { puzzle: number; seed: string; start: number; end: number; size?: number }): LeaseBook {
  return { format: 'bombe/lease-book/v1', puzzle: o.puzzle, seed: o.seed, next: o.start, end: o.end, size: o.size ?? LEASE_STEPS, next_id: 1, open: [], returned: [] };
}

/** Every step lies in at most one of: an open lease, a returned range, the unleased tail. */
export function checkBook(b: LeaseBook): void {
  const spans = [...b.open, ...b.returned].map((r) => [r.from, r.from + r.steps] as const);
  for (const [a, z] of spans) {
    if (!Number.isSafeInteger(a) || !Number.isSafeInteger(z) || a < 0 || z <= a || z > b.next) throw new Error(`lease book: span ${a}..${z} is outside 0..${b.next}`);
  }
  spans.sort((x, y) => x[0] - y[0]);
  for (let i = 1; i < spans.length; i++) {
    if (spans[i][0] < spans[i - 1][1]) throw new Error(`lease book: ${spans[i - 1][0]}..${spans[i - 1][1]} overlaps ${spans[i][0]}..${spans[i][1]}`);
  }
  if (b.next > b.end) throw new Error('lease book: the counter is past the end of the order');
}

export function readBook(file: string): LeaseBook | null {
  if (!existsSync(file)) return null;
  const b = JSON.parse(readFileSync(file, 'utf8')) as LeaseBook;
  if (b.format !== 'bombe/lease-book/v1') throw new Error(`${file} is not a lease book`);
  checkBook(b);
  return b;
}

export function writeBook(file: string, b: LeaseBook): void {
  checkBook(b);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(`${file}.tmp`, `${JSON.stringify(b, null, 1)}\n`);
  renameSync(`${file}.tmp`, file);
}

/** One more lease for `holder`: from the returned steps first, then from the counter. */
export function grant(b: LeaseBook, holder: Holder, now: number): Held | null {
  let span: Range;
  if (b.returned.length) {
    const r = b.returned[0];
    span = { from: r.from, steps: Math.min(r.steps, b.size) };
    if (span.steps === r.steps) b.returned.shift();
    else b.returned[0] = { from: r.from + span.steps, steps: r.steps - span.steps };
  } else {
    if (b.next >= b.end) return null;
    span = { from: b.next, steps: Math.min(b.size, b.end - b.next) };
    b.next += span.steps;
  }
  const l: Held = { id: b.next_id++, ...span, holder, issued_unix: now };
  b.open.push(l);
  return l;
}

const finished = (l: Range, done: Set<number>) => {
  for (let s = l.from; s < l.from + l.steps; s++) if (!done.has(s)) return false;
  return true;
};

/** Drops the leases whose every step a ledger holds. */
export function settle(b: LeaseBook, done: Set<number>): void {
  b.open = b.open.filter((l) => !finished(l, done));
}

/** The holder's box is gone: the steps of its leases that no ledger holds go back out first. */
export function release(b: LeaseBook, holder: Holder, done: Set<number>): Range[] {
  const back: Range[] = [];
  for (const l of b.open.filter((x) => x.holder === holder)) {
    let start = -1;
    for (let s = l.from; s <= l.from + l.steps; s++) {
      const missing = s < l.from + l.steps && !done.has(s);
      if (missing && start < 0) start = s;
      if (!missing && start >= 0) {
        back.push({ from: start, steps: s - start });
        start = -1;
      }
    }
  }
  b.open = b.open.filter((x) => x.holder !== holder);
  b.returned = [...b.returned, ...back].sort((x, y) => x.from - y.from);
  return back;
}

/** Settles, then leases until the holder has `depth` open leases; returns its queue. */
export function topUp(b: LeaseBook, holder: Holder, done: Set<number>, now: number, depth = QUEUE_DEPTH): LeaseQueue {
  settle(b, done);
  while (b.open.filter((l) => l.holder === holder).length < depth && grant(b, holder, now)) {}
  return queueOf(b, holder);
}

export function queueOf(b: LeaseBook, holder: Holder): LeaseQueue {
  return {
    format: 'bombe/lease-queue/v1',
    puzzle: b.puzzle,
    seed: b.seed,
    leases: b.open.filter((l) => l.holder === holder).map(({ id, from, steps }) => ({ id, from, steps })),
  };
}

/** Runs `fn` alone: the hourly tick and the 5-minute sync both change the book. The lock holds
 * its run's pid: a lock whose process is gone (killed, or the machine restarted) is taken over at
 * once, and any lock older than `staleMs` too. */
export async function withLock<T>(path: string, fn: () => Promise<T>, staleMs = 2 * 3600_000): Promise<T> {
  mkdirSync(dirname(path), { recursive: true });
  try {
    if (!runAlive(path) || Date.now() - statSync(path).mtimeMs > staleMs) rmSync(path, { force: true });
  } catch {}
  let fd: number;
  try {
    fd = openSync(path, 'wx');
  } catch {
    throw new Error(`${path} is held by another run`);
  }
  try {
    writeSync(fd, `${process.pid}\n`);
  } finally {
    closeSync(fd);
  }
  try {
    return await fn();
  } finally {
    rmSync(path, { force: true });
  }
}

// Known limit: the pid alone; one that a restart gave to another process looks alive, and waits
// for staleMs. Add the boot id if that bites.
/** False only when the lock names a process that no longer runs. A lock with no pid (a run cut
 * off before it wrote one) is left to its age. */
function runAlive(path: string): boolean {
  const pid = Number(readFileSync(path, 'utf8').trim());
  if (!Number.isSafeInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}
