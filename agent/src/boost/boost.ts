// SPDX-License-Identifier: AGPL-3.0-only
// The boost: when $BOMBE's 24-hour volume passes $10,000, a second GPU joins for the next 24
// hours. Burns never buy GPU time; only trading volume adds the boost.
//
//   node src/boost/boost.ts tick      hourly: read the volume, end a window that is over, start one
//   node src/boost/boost.ts sync      every 5 minutes, after the ledger pull: pull the boost box,
//                                     top both boxes' lease queues up
//   node src/boost/boost.ts up-main   bring a fresh main box up once leases are on
//   node src/boost/boost.ts release --holder main|boost   a box is gone for good: its steps go back out
//
// The boost box rents on its own wallet (TEXEL_KEY_BOOST: Texel runs one instance per wallet).
// It adopts, provisions and ends only instances its own rent made: anything else that wallet runs
// is left alone, since a second key of the main box's wallet would list the main box. Texel ends
// a rental once its key's daily spend cap is spent, so a GPU whose day (and an hour to spare)
// costs more than that key's cap (TEXEL_DAILY_CAP_BOOST) never starts a window.
// Every volume reading and every start, end or refusal goes into state/boost/events.jsonl, and
// from there into the day log. The site gets state/boost/public.json: running or not, the
// window, the last reading. Neither ever says anything about a lease, a runner's progress or a
// HOLD. Under HOLD the tick still reads the volume and refreshes the public file, but starts and
// ends nothing: the key may be on the boost box's disk, which goes when its instance ends.

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { mergeLedger } from '../daily.ts';
import { DAY_SECONDS, orderBits, parseLedger, utcDay } from '../daylog.ts';
import { forgetHostKey, keptFile, mainTarget, pull, provision, setMainBox, ssh } from '../provision.ts';
import type { SshTarget } from '../provision.ts';
import { exec, isHeld, redact, setHold } from '../runner.ts';
import type { Exec, Heartbeat, LeaseQueue } from '../runner.ts';
import { TexelError, capRefusal, dailyCap, gpuRate, liveInstance, rentOrAdopt, texel, waitForSsh } from '../texel.ts';
import type { DailyCap, Instance, SshEndpoint, Texel } from '../texel.ts';
import { newBook, readBook, release, topUp, withLock, writeBook } from './leases.ts';
import type { Holder, LeaseBook } from './leases.ts';
import { THRESHOLD_USD, decide, readVolume } from './volume.ts';
import type { Reading, Source, Verdict } from './volume.ts';

export const WINDOW_SECONDS = DAY_SECONDS;
// A floor: a 3090 at about 0.5 credits an hour (Texel, 29 Nov 2026), plus room for the bring-up. A
// window also needs 25 hours of the boost GPU's own rate (22.25 credits for a 4090), checked in tick.
export const MIN_CREDITS = 13;
const CAP_ENV = 'TEXEL_DAILY_CAP_BOOST';
// Texel stamps createdAt by its own clock: a minute of slack keeps a controller clock a little
// ahead from disowning the boost's own instance after a rent whose answer was lost.
export const CLOCK_SLACK_SECONDS = 60;

export interface BoostConfig {
  puzzle: number;
  seed: string;
  /** The controller's state dir: HOLD, the main ledger. */
  stateDir: string;
  /** $BOMBE; it exists only at launch, and without it no boost starts. */
  token: string | null;
  /** The GPU id for POST /instances. */
  gpu: string | null;
  minCredits: number;
  /** The boost key's daily spend cap as set (TEXEL_DAILY_CAP_BOOST). Read only when a window would
   * start, so a typo in it never stops sync, release, up-main or the end of a window. */
  dailyCap: string | null;
  sshKey: string;
  /** The main box, so it can take leases before a second box searches. */
  main: SshTarget | null;
}

const AGENT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

export function boostConfigFromEnv(env: NodeJS.ProcessEnv = process.env): BoostConfig {
  const token = env.BOMBE_TOKEN ?? null;
  if (token && !/^0x[0-9a-fA-F]{40}$/.test(token)) throw new Error('BOMBE_TOKEN is not an address');
  const sshKey = env.BOMBE_SSH_KEY ?? join(homedir(), '.ssh', 'bombe_gpu');
  const [user, host] = (env.BOMBE_GPU_HOST ?? '').includes('@') ? env.BOMBE_GPU_HOST!.split('@') : [env.BOMBE_GPU_USER ?? 'root', env.BOMBE_GPU_HOST];
  const stateDir = env.BOMBE_STATE_DIR ?? join(AGENT_DIR, 'state');
  // Without BOMBE_GPU_HOST, the box state/main-box.json names (the keeper moves it on a replacement).
  const main = mainTarget(stateDir, host, env.BOMBE_GPU_PORT, user);
  return {
    puzzle: Number(env.BOMBE_PUZZLE ?? 71),
    seed: env.BOMBE_SEED ?? 'bombe-v1',
    stateDir,
    token,
    gpu: env.BOMBE_BOOST_GPU ?? null,
    minCredits: Number(env.BOMBE_BOOST_MIN_CREDITS ?? MIN_CREDITS),
    dailyCap: env[CAP_ENV] ?? null,
    sshKey,
    main: main && { ...main, key: sshKey },
  };
}

export const boostPaths = (stateDir: string) => {
  const dir = join(stateDir, 'boost');
  return {
    dir,
    events: join(dir, 'events.jsonl'),
    window: join(dir, 'window.json'),
    /** Written before a rent and gone once a window holds its instance. */
    rent: join(dir, 'rent.json'),
    book: join(dir, 'book.json'),
    bookLock: join(dir, 'book.lock'),
    tickLock: join(dir, 'tick.lock'),
    ledger: join(dir, 'ledger.jsonl'),
    heartbeat: join(dir, 'heartbeat.json'),
    public: join(dir, 'public.json'),
  };
};

export interface Window {
  format: 'bombe/boost-window/v1';
  instance: string;
  start_unix: number;
  end_unix: number;
  ssh: SshEndpoint | null;
}

export type BoostEvent =
  | ({ type: 'reading' } & Reading)
  | { type: 'start'; unix: number; end_unix: number; volume_usd: number; source: Source }
  | { type: 'end'; unix: number; reason: string }
  | { type: 'no-boost'; unix: number; reason: string };

const writeAtomic = (path: string, data: string): void => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(`${path}.tmp`, data);
  renameSync(`${path}.tmp`, path);
};
const readJson = <T>(path: string): T | null => (existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as T) : null);

export function appendEvent(stateDir: string, e: BoostEvent): void {
  const p = boostPaths(stateDir);
  mkdirSync(p.dir, { recursive: true });
  appendFileSync(p.events, `${JSON.stringify(e)}\n`);
}

/** A reason as the public day log carries it: redacted, at most 200 characters, cut at a word. */
export function brief(reason: string): string {
  const r = redact(reason);
  if (r.length <= 200) return r;
  const cut = r.lastIndexOf(' ', 196);
  return `${r.slice(0, cut > 0 ? cut : 196)}...`;
}

export function readEvents(stateDir: string): BoostEvent[] | null {
  const f = boostPaths(stateDir).events;
  if (!existsSync(f)) return null;
  return readFileSync(f, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l) as BoostEvent);
}

export interface BoostDay {
  threshold_usd: number;
  readings: Reading[];
  events: Exclude<BoostEvent, { type: 'reading' }>[];
}

/** The day log's boost entry: every reading of the day, and every start, end and refusal.
 * Null on a controller that has never run the boost, so earlier logs keep their bytes. */
export function boostDay(stateDir: string | undefined, day: number): BoostDay | null {
  const all = stateDir ? readEvents(stateDir) : null;
  if (!all) return null;
  const mine = all.filter((e) => utcDay(e.unix) === day);
  return {
    threshold_usd: THRESHOLD_USD,
    readings: mine.filter((e) => e.type === 'reading').map(({ type: _t, ...r }) => r as Reading),
    events: mine.filter((e) => e.type !== 'reading') as BoostDay['events'],
  };
}

/** What the site may show: state/boost/public.json, in status.ts's shape. */
function writePublic(stateDir: string, w: Window | null, v: Verdict, now: number): void {
  const p = boostPaths(stateDir);
  const old = readJson<{ volume?: unknown }>(p.public);
  const running = w !== null && now < w.end_unix;
  const volume = v.reading ? { usd: v.reading.usd, source: v.reading.source, unix: v.reading.unix } : (old?.volume ?? null);
  writeAtomic(p.public, `${JSON.stringify({ running, window: running ? { start_unix: w!.start_unix, end_unix: w!.end_unix } : null, volume })}\n`);
}

/** The balance of GET /credits in credits (Texel answers in micros, millionths of a credit), or
 * null when the answer carries none. */
export function creditBalance(v: unknown): number | null {
  const m = (v as { balanceMicros?: unknown } | null)?.balanceMicros;
  return Number.isSafeInteger(m) ? (m as number) / 1e6 : null;
}

// ---------------------------------------------------------------------------------------------
// The boxes.

export interface BoostDeps {
  now: () => number;
  volume: () => Promise<Reading[]>;
  /** On the boost wallet's key. */
  texel: () => Texel;
  waitForSsh: (t: Texel, id: string) => Promise<SshEndpoint>;
  /** Brings the boost box up with its first lease queue already on its disk. */
  provision: (target: SshTarget, queue: LeaseQueue) => Promise<void>;
  exec: Exec;
  sshPublicKey: () => string;
}

export function defaultDeps(cfg: BoostConfig): BoostDeps {
  return {
    now: () => Math.floor(Date.now() / 1000),
    volume: () => readVolume(cfg.token!),
    texel: () => {
      if (!process.env.TEXEL_KEY_BOOST) throw new Error('TEXEL_KEY_BOOST (the boost wallet\'s key) is not set');
      return texel({ key: process.env.TEXEL_KEY_BOOST });
    },
    waitForSsh: (t, id) => waitForSsh(t, id),
    provision: (target, queue) => provision({ target, seed: cfg.seed, puzzle: cfg.puzzle, leaseQueue: `${JSON.stringify(queue)}\n`, kept: keptFile(cfg.stateDir) }, { stateDir: cfg.stateDir }),
    exec,
    sshPublicKey: () => readFileSync(`${cfg.sshKey}.pub`, 'utf8').trim(),
  };
}

const boxTarget = (cfg: BoostConfig, e: SshEndpoint): SshTarget => ({ host: e.host, port: e.port, user: e.user, key: cfg.sshKey });

const RUNNER = 'node bombe/agent/src/runner.ts';

/** The boost box's ledger into state/boost/ledger.jsonl, then its HOLD and heartbeat. Its
 * ledger has gaps (the main box's leases), so lines are merged as a set, not as a prefix. */
export async function pullBoost(stateDir: string, t: SshTarget, run: Exec = exec): Promise<{ hold: boolean }> {
  const p = boostPaths(stateDir);
  const r = await ssh(t, 'cat bombe/state/ledger.jsonl 2>/dev/null; true', { exec: run, timeoutMs: 5 * 60_000 });
  if (r.code !== 0) throw new Error(`boost pull failed (exit ${r.code}): ${redact(r.out.slice(-300))}`);
  const local = existsSync(p.ledger) ? readFileSync(p.ledger, 'utf8') : '';
  const merged = mergeLedger(local, r.stdout);
  if (merged !== local) writeAtomic(p.ledger, merged);
  // Asked after the copy: a find between the two must still stop the day.
  const s = await ssh(t, `${RUNNER} action status --root bombe`, { exec: run });
  let st: { hold?: boolean; heartbeat?: Heartbeat | null };
  try {
    st = JSON.parse(s.stdout.trim().split('\n').pop() ?? '');
  } catch {
    throw new Error(`boost status failed (exit ${s.code}): ${redact(s.out.slice(-300))}`);
  }
  if (st.hold) setHold(stateDir);
  if (st.heartbeat) writeAtomic(p.heartbeat, `${JSON.stringify(st.heartbeat)}\n`);
  return { hold: Boolean(st.hold) };
}

/** For the day's close: the boost box's last blocks, if one is up. */
export async function pullBoostForDay(stateDir: string, sshKey: string): Promise<{ hold: boolean }> {
  const w = readWindow(stateDir);
  if (!w?.ssh) return { hold: false };
  return pullBoost(stateDir, { host: w.ssh.host, port: w.ssh.port, user: w.ssh.user, key: sshKey });
}

/** Sends a queue through the runner's own check. An old runner answers "unknown action", which
 * is what keeps a box that cannot take leases from searching beside another. */
export async function pushQueue(t: SshTarget, q: LeaseQueue, run: Exec): Promise<void> {
  const r = await ssh(t, `${RUNNER} action leases --root bombe`, { exec: run, input: JSON.stringify(q) });
  let reply: { ok?: boolean; output?: string };
  try {
    reply = JSON.parse(r.stdout.trim().split('\n').pop() ?? '');
  } catch {
    reply = { ok: false, output: `exit ${r.code}` };
  }
  if (!reply.ok) throw new Error(`the box refused its lease queue: ${redact(String(reply.output)).slice(0, 200)}`);
}

type Search = Pick<BoostConfig, 'puzzle' | 'seed' | 'stateDir'>;

/** Every step a ledger on the controller holds, from both boxes. */
export function doneSteps(cfg: Search): Set<number> {
  const done = new Set<number>();
  for (const f of [join(cfg.stateDir, 'ledger.jsonl'), boostPaths(cfg.stateDir).ledger]) {
    if (!existsSync(f)) continue;
    for (const l of parseLedger(readFileSync(f, 'utf8'))) if (l.puzzle === cfg.puzzle && l.seed === cfg.seed) done.add(l.step);
  }
  return done;
}

/** Changes the book under its lock. The first call opens it at the step after the highest one
 * any ledger holds: until then the main box ran alone, in order. */
async function withBook<T>(cfg: Search, fn: (b: LeaseBook, done: Set<number>) => T): Promise<T> {
  const p = boostPaths(cfg.stateDir);
  return withLock(p.bookLock, async () => {
    const done = doneSteps(cfg);
    let start = 0;
    for (const s of done) start = Math.max(start, s + 1);
    const b = readBook(p.book) ?? newBook({ puzzle: cfg.puzzle, seed: cfg.seed, start, end: 2 ** orderBits(cfg.puzzle) });
    if (b.puzzle !== cfg.puzzle || b.seed !== cfg.seed) throw new Error('the lease book is for another search');
    // Steps at the counter that a ledger already holds were run by a main box still alone (its
    // queue had not reached it yet); leasing them again would only repeat them.
    while (b.next < b.end && done.has(b.next)) b.next++;
    const out = fn(b, done);
    writeBook(p.book, b);
    return out;
  });
}

/** The main box's lease queue, topped up: what a fresh main box starts on once leases are on. The
 * dead box's unfinished leases are still the main box's, so its replacement runs them first. */
export const mainQueue = (cfg: Search, now: number): Promise<LeaseQueue> => withBook(cfg, (b, dn) => topUp(b, 'main', dn, now));

export const readWindow = (stateDir: string): Window | null => readJson<Window>(boostPaths(stateDir).window);
const held = (cfg: BoostConfig) => isHeld(cfg.stateDir);

export async function instanceGone(t: Texel, id: string): Promise<boolean> {
  try {
    return (await t.instance(id)).status === 'ended';
  } catch (e) {
    // Unknown is not gone: a lost lease is cheaper than two boxes on one wallet's window.
    return e instanceof TexelError && e.status === 404;
  }
}

/** Ends the boost's own instance that no window holds: its rent's answer was lost, or its tick
 * died before writing the window. It never got a queue, so it holds no key. Only an instance
 * created at or after the rent record is the boost's; nothing else on the wallet is touched.
 * False while the wallet cannot be read: the record stays, and the next tick tries again. */
async function endStray(cfg: BoostConfig, t: Texel): Promise<boolean> {
  const p = boostPaths(cfg.stateDir);
  const rec = readJson<{ since: number }>(p.rent);
  if (!rec) return true;
  try {
    const i = await liveInstance(t, rec.since);
    if (i) {
      await t.terminate(i.id);
      console.error(`boost: ended ${i.id}, which the boost rented but never brought up`);
    }
  } catch (e) {
    console.error(`boost: the boost wallet's instances could not be read: ${redact((e as Error).message).slice(0, 200)}`);
    return false;
  }
  rmSync(p.rent, { force: true });
  return true;
}

/** Main box: pull it, top its queue up, send it. Its first queue moves it onto leases. */
async function syncMain(cfg: BoostConfig, d: BoostDeps): Promise<void> {
  if (!cfg.main) throw new Error('BOMBE_GPU_HOST is not set and there is no state/main-box.json: the main box cannot take leases');
  await pull(cfg.main, cfg.stateDir, { exec: d.exec });
  const q = await withBook(cfg, (b, done) => topUp(b, 'main', done, d.now()));
  await pushQueue(cfg.main, q, d.exec);
}

// ---------------------------------------------------------------------------------------------
// The hourly tick.

export type TickResult = 'hold' | 'running' | 'none' | 'started' | 'failed';

export async function tick(cfg: BoostConfig, d: BoostDeps): Promise<TickResult> {
  if (!cfg.token) throw new Error('BOMBE_TOKEN is not set: no token, no volume, no boost');
  return withLock(boostPaths(cfg.stateDir).tickLock, () => tickLocked(cfg, d), 3 * 3600_000);
}

async function tickLocked(cfg: BoostConfig, d: BoostDeps): Promise<TickResult> {
  const now = d.now();
  const p = boostPaths(cfg.stateDir);
  const readings = await d.volume();
  for (const r of readings) appendEvent(cfg.stateDir, { type: 'reading', ...r });
  const v = decide(readings);
  let w = readWindow(cfg.stateDir);
  const done = (r: TickResult) => {
    writePublic(cfg.stateDir, w, v, now);
    return r;
  };
  const say = (type: 'end' | 'no-boost', reason: string) => appendEvent(cfg.stateDir, { type, unix: now, reason: brief(reason) });
  if (held(cfg)) return done('hold');
  const t = d.texel();

  if (w) {
    // The window holds the instance its rent made; a record beside it is from that same rent.
    rmSync(p.rent, { force: true });
    const gone = await instanceGone(t, w.instance);
    if (!gone && now < w.end_unix) {
      await sync(cfg, d).catch((e) => console.error(`boost: sync: ${(e as Error).message}`));
      return done(held(cfg) ? 'hold' : 'running');
    }
    if (!gone && w.ssh) {
      // The last pull: steps it finished since the last sync are not searched again, and a HOLD
      // on the box is seen before its disk goes. A box that cannot be read may hold a key, so it
      // is never terminated blind: the next tick tries again (the owner can end it by hand).
      try {
        await pullBoost(cfg.stateDir, boxTarget(cfg, w.ssh), d.exec);
      } catch (e) {
        console.error(`boost: the last pull failed, the box stays up: ${redact((e as Error).message).slice(0, 200)}`);
        return done('running');
      }
      if (held(cfg)) return done('hold');
    }
    // Terminate before the leases go back out, so the box can never run a step it gave back.
    if (!gone) await t.terminate(w.instance);
    await withBook(cfg, (b, dn) => release(b, 'boost', dn));
    say('end', gone ? 'the instance ended before its window did' : 'the 24-hour window is over');
    rmSync(boostPaths(cfg.stateDir).window, { force: true });
    w = null;
  } else if (existsSync(boostPaths(cfg.stateDir).book)) {
    // No window, so no boost box: leases a racing sync or a crash left on 'boost' would never be
    // run. They go back out (an orphan instance never got a queue, so it runs none of them).
    await withBook(cfg, (b, dn) => release(b, 'boost', dn));
  }
  // Whatever the volume says: left running, such an instance would bill until the credits ran out.
  const settled = await endStray(cfg, t);

  if (!v.boost) {
    if (v.refusal) say('no-boost', v.refusal);
    return done('none');
  }
  if (!settled) {
    // A rent now would write a new record and lose track of the instance that may still run.
    say('no-boost', "the boost wallet's instances could not be read");
    return done('none');
  }
  let credits: number | null = null;
  try {
    credits = creditBalance(await t.credits());
  } catch {}
  if (credits === null) {
    say('no-boost', 'the boost wallet\'s credits could not be read');
    return done('none');
  }
  if (credits < cfg.minCredits) {
    say('no-boost', `not enough credits on the boost wallet: ${credits} of the ${cfg.minCredits} that 24 hours need`);
    return done('none');
  }
  if (!cfg.gpu) {
    say('no-boost', 'no GPU type is configured for the boost');
    return done('none');
  }
  let cap: DailyCap;
  try {
    cap = dailyCap(cfg.dailyCap, CAP_ENV);
  } catch (e) {
    say('no-boost', (e as Error).message);
    return done('none');
  }
  // A cap that a day of the GPU does not fit would end the window early. Refused here, before the
  // main box moves onto leases; rentOrAdopt checks again at the rate of the instance it gets.
  let capWhy: string | null;
  let rate = 0;
  try {
    rate = await gpuRate(t, cfg.gpu);
    capWhy = capRefusal(cap, rate);
  } catch (e) {
    capWhy = `the boost GPU's rate could not be read: ${(e as Error).message}`;
  }
  if (capWhy) {
    say('no-boost', capWhy);
    return done('none');
  }
  // The credits must last the window at this GPU's rate too: minCredits (13 by default) is a 3090's
  // day, and Texel ends an instance whose credits run out. Same rule as the cap, in micros.
  if (Math.round(credits * 1e6) < 25 * rate) {
    say('no-boost', `not enough credits on the boost wallet: ${credits} of the ${(25 * rate) / 1e6} that 24 hours of ${cfg.gpu} need (one hour to spare)`);
    return done('none');
  }
  // The main box goes onto leases first: from here on no box resumes on its own.
  try {
    await syncMain(cfg, d);
  } catch (e) {
    if (held(cfg)) return done('hold');
    say('no-boost', `the main box could not take leases: ${(e as Error).message}`);
    return done('none');
  }
  // The main box's pull can bring its HOLD: then nothing starts.
  if (held(cfg)) return done('hold');

  // Down before the POST, so that an instance whose answer is lost, or whose tick dies before the
  // window, is known to be the boost's own: only one created at or after it is adopted or ended.
  const since = now - CLOCK_SLACK_SECONDS;
  writeAtomic(p.rent, `${JSON.stringify({ format: 'bombe/boost-rent/v1', since })}\n`);
  let inst: Instance;
  try {
    const r = await rentOrAdopt(t, { gpu: cfg.gpu, cap, publicKey: d.sshPublicKey(), since });
    inst = r.instance;
    if (r.adopted) console.error(`boost: adopting ${inst.id} (${inst.gpu}, ${inst.status}), created since this rent began`);
  } catch (e) {
    // Settles this rent's record: whatever it made with no answer is ended now, not next tick.
    await endStray(cfg, t);
    say('no-boost', `the boost wallet could not rent a GPU: ${(e as Error).message}`);
    return done('none');
  }
  w = { format: 'bombe/boost-window/v1', instance: String(inst.id), start_unix: now, end_unix: now + WINDOW_SECONDS, ssh: null };
  writeAtomic(p.window, `${JSON.stringify(w)}\n`);
  rmSync(p.rent, { force: true });
  appendEvent(cfg.stateDir, { type: 'start', unix: now, end_unix: w.end_unix, volume_usd: v.reading!.usd!, source: v.reading!.source });
  writePublic(cfg.stateDir, w, v, now);
  try {
    w.ssh = await d.waitForSsh(t, w.instance);
    writeAtomic(boostPaths(cfg.stateDir).window, `${JSON.stringify(w)}\n`);
    await forgetHostKey(w.ssh, d.exec);
    const q = await withBook(cfg, (b, dn) => topUp(b, 'boost', dn, now));
    await d.provision(boxTarget(cfg, w.ssh), q);
    return done('started');
  } catch (e) {
    // A find during gpu-check's bench: the key is on that disk, so the instance stays.
    if (held(cfg)) return done('hold');
    console.error(`boost: bring-up failed: ${redact((e as Error).message).slice(0, 300)}`);
    // Its leases go back out only once the box is surely gone: a runner that did start would
    // otherwise search steps the main box gets too. Not gone: the window stays, ended now, so the
    // next tick pulls the box and terminates it the usual way.
    if (!(await t.terminate(w.instance).then(() => true, () => false))) {
      w.end_unix = now;
      writeAtomic(boostPaths(cfg.stateDir).window, `${JSON.stringify(w)}\n`);
      return done('failed');
    }
    await withBook(cfg, (b, dn) => release(b, 'boost', dn));
    say('end', 'the boost box failed to come up');
    rmSync(boostPaths(cfg.stateDir).window, { force: true });
    w = null;
    return done('failed');
  }
}

/** Every 5 minutes: pull the boost box, then top up and send both queues. Under HOLD it still
 * pulls (reading changes nothing) and keeps the main box fed: an idle GPU is not public, but a
 * GPU that stops beating is, and the heartbeat goes on either way. */
export async function sync(cfg: BoostConfig, d: BoostDeps): Promise<void> {
  const w = readWindow(cfg.stateDir);
  const errors: string[] = [];
  if (w?.ssh) {
    try {
      await pullBoost(cfg.stateDir, boxTarget(cfg, w.ssh), d.exec);
      const q = await withBook(cfg, (b, dn) => topUp(b, 'boost', dn, d.now()));
      await pushQueue(boxTarget(cfg, w.ssh), q, d.exec);
    } catch (e) {
      errors.push(`boost box: ${(e as Error).message}`);
    }
  }
  // The main box needs leases only once the book exists (the first boost started it).
  if (existsSync(boostPaths(cfg.stateDir).book)) {
    try {
      await syncMain(cfg, d);
    } catch (e) {
      errors.push(`main box: ${(e as Error).message}`);
    }
  }
  if (errors.length) throw new Error(redact(errors.join('; ')));
}

// ---------------------------------------------------------------------------------------------
// CLI

async function main(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { holder: { type: 'string' }, host: { type: 'string' }, port: { type: 'string' }, user: { type: 'string' } },
  });
  const cfg = boostConfigFromEnv();
  const d = defaultDeps(cfg);
  const cmd = positionals[0];
  if (cmd === 'tick') return console.log(`boost: ${await tick(cfg, d)}`);
  if (cmd === 'sync') return void (await sync(cfg, d));
  if (cmd === 'release') {
    const h = values.holder as Holder;
    if (h !== 'main' && h !== 'boost') throw new Error('--holder main|boost');
    const back = await withBook(cfg, (b, dn) => release(b, h, dn));
    return console.log(`released ${back.reduce((s, r) => s + r.steps, 0)} steps`);
  }
  if (cmd === 'up-main') {
    if (!values.host) throw new Error('--host is required');
    const target: SshTarget = { host: values.host, port: Number(values.port ?? 22), user: values.user ?? 'root', key: cfg.sshKey };
    const q = await mainQueue(cfg, d.now());
    const ledger = join(cfg.stateDir, 'ledger.jsonl');
    await provision({ target, seed: cfg.seed, puzzle: cfg.puzzle, ledger, leaseQueue: `${JSON.stringify(q)}\n`, kept: keptFile(cfg.stateDir) }, { stateDir: cfg.stateDir });
    // The box brought up by hand is the main box: the pull, the day and the experiment go there.
    setMainBox(cfg.stateDir, { instance: null, gpu: null, host: target.host, port: target.port!, user: target.user! });
    return console.log('main box up on leases');
  }
  throw new Error('usage: boost.ts tick | sync | up-main --host <h> [--port p] [--user u] | release --holder main|boost');
}

if (import.meta.main) {
  main(process.argv.slice(2)).catch((e) => {
    console.error(`boost: ${redact(e instanceof Error ? e.message : String(e))}`);
    process.exitCode = 1;
  });
}
