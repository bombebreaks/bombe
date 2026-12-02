// SPDX-License-Identifier: AGPL-3.0-only
// status.json, the site's live data. It is built only from what is already public: day logs whose
// receipt is on chain, Satoshi Watch (public Bitcoin blocks), the boost's volume reading and
// window, today's Picked events, and the GPU heartbeat's time. Nothing in it can show a HOLD, a
// step lease or how far a runner has got inside the current day: the heartbeat's time is the only
// field taken from the box, and the runner keeps beating during a HOLD. (A HOLD still set at a day
// close leaves that day out until it is closed by hand: a missing log is the one sign, accepted on
// purpose.)
// Run it from cron every few minutes and after daily.ts closes a day:
//   node src/status/status.ts

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { dateDay, dayDate, utcDay } from '../daylog.ts';
import type { DayLog } from '../daylog.ts';
import { configFromEnv } from '../daily.ts';
import type { DailyConfig } from '../daily.ts';
import type { ReceiptRecord } from '../receipt.ts';
import { readBurns } from '../picks/indexer.ts';
import { dayPick, loadMenu } from '../picks/tally.ts';
import type { Burn } from '../picks/tally.ts';
import { readState } from '../watch/watcher.ts';
import type { AlarmEvent } from '../watch/watcher.ts';

export const STATUS_FORMAT = 'bombe/status/v1';
/** A heartbeat older than this is not a GPU online: the pull runs every 5 minutes. */
export const FRESH_SECONDS = 900;

export interface StatusDay {
  date: string;
  /** Decimal strings: the total since launch passes 2^53 within weeks. */
  keys: string;
  shares: number;
  blocks: number;
  gpu_hours: number;
  sha256: string;
  /** null when the receipt was found already on chain and its record lost the tx. */
  receipt_tx: `0x${string}` | null;
  /** Relative to status.json's own URL. */
  url: string;
}

export interface Status {
  format: typeof STATUS_FORMAT;
  updated_unix: number;
  puzzle: number;
  launch_date: string | null;
  /** Oldest first. */
  days: StatusDay[];
  totals: { days: number; keys: string; shares: number; blocks: number; gpu_hours: number };
  /** From the newest published day log that has one. */
  experiment: { date: string; idea: string | null; kept: boolean; before_mkeys: number | null; after_mkeys: number | null } | null;
  gpu: { online: number; last_seen_unix: number | null };
  watch: {
    status: 'OK' | 'ALARM';
    last_height: number;
    checked_unix: number | null;
    blocks_checked: number;
    alarms: { txid: string; height: number; btc: string }[];
  } | null;
  boost: {
    running: boolean;
    window: { start_unix: number; end_unix: number } | null;
    volume: { usd: number; source: 'dexscreener' | 'geckoterminal'; unix: number } | null;
  } | null;
  picks: { date: string; burns: number; burned: string; decimals: number; leader: { option: number; title: string; burned: string } | null } | null;
  /** The practice ladder's record: null until the ladder opens. */
  ladder: null;
}

/** Where public files go; dirPublisher writes them to a folder served over HTTPS. */
export interface Publisher {
  get(path: string): Promise<Buffer | null>;
  put(path: string, bytes: Buffer): Promise<void>;
}

export function dirPublisher(dir: string): Publisher {
  return {
    async get(path) {
      const f = join(dir, path);
      return existsSync(f) ? readFileSync(f) : null;
    },
    async put(path, bytes) {
      const f = join(dir, path);
      mkdirSync(dirname(f), { recursive: true });
      writeFileSync(`${f}.tmp`, bytes);
      renameSync(`${f}.tmp`, f);
    },
  };
}

export interface StatusConfig {
  daily: DailyConfig;
  publicDir: string;
  heartbeatFiles: string[];
  /** Written by the boost controller in exactly Status['boost']'s shape. */
  boostFile: string;
  launchDate: string | null;
  decimals: number;
}

export function statusConfigFromEnv(env: NodeJS.ProcessEnv = process.env): StatusConfig {
  const daily = configFromEnv(env);
  const state = dirname(daily.holdFile);
  const launch = env.BOMBE_LAUNCH_DATE || null; // || : an empty line in the env file means unset, never ""
  if (launch) dateDay(launch);
  const decimals = Number(env.BOMBE_TOKEN_DECIMALS || 18);
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) throw new Error('BOMBE_TOKEN_DECIMALS is not 0..36');
  return {
    daily,
    publicDir: env.BOMBE_PUBLIC_DIR ?? join(daily.outDir, 'public'),
    heartbeatFiles: (env.BOMBE_HEARTBEATS || `${join(state, 'heartbeat.json')},${join(state, 'boost', 'heartbeat.json')}`).split(',').filter(Boolean),
    boostFile: env.BOMBE_BOOST_STATUS ?? join(state, 'boost', 'public.json'),
    launchDate: launch,
    decimals,
  };
}

const sha256 = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex');
const readJson = (f: string): unknown => (existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : null);
const hours = (seconds: number): number => Math.round(seconds / 360) / 10;
const isInt = (v: unknown, lo = 0): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= lo;

/**
 * Publishes every closed day whose receipt is on chain and returns the published days. A day
 * without a posted receipt (a --no-receipt day the owner is still checking) stays private.
 * HOLD is not read here: a receipt is only ever posted while no HOLD is set (receipt.ts), so a day
 * with one was built before any find, and its hash is already public on chain. Holding its file
 * back would be the one thing that showed the HOLD.
 */
async function publishDays(cfg: StatusConfig, pub: Publisher): Promise<{ entry: StatusDay; log: DayLog }[]> {
  const out = cfg.daily.outDir;
  const dates = existsSync(out) ? readdirSync(out).flatMap((f) => /^day-(\d{4}-\d{2}-\d{2})\.json$/.exec(f)?.[1] ?? []).sort() : [];
  const res: { entry: StatusDay; log: DayLog }[] = [];
  for (const date of dates) {
    const name = `day-${date}.json`;
    const bytes = readFileSync(join(out, name));
    const hash = sha256(bytes);
    const r = readJson(join(out, `receipt-${date}.json`)) as ReceiptRecord | null;
    // A posted record can lack its tx (found already on chain after a lost record): still public.
    if (!r || r.status !== 'posted' || r.logHash !== `0x${hash}`) continue;
    const path = `days/${name}`;
    const have = await pub.get(path);
    if (have && !have.equals(bytes)) throw new Error(`${path} is published with other content: a day log is never rewritten`);
    if (!have) {
      // The pair, so `sha256sum -c` works on the download.
      await pub.put(`${path}.sha256`, Buffer.from(`${hash}  ${name}\n`));
      await pub.put(path, bytes);
    }
    const log = JSON.parse(bytes.toString('utf8')) as DayLog;
    if (log.date !== date || log.puzzle !== cfg.daily.puzzle) throw new Error(`${name} is not puzzle #${cfg.daily.puzzle}'s day ${date}`);
    const seconds = log.blocks.reduce((s, b) => s + b.seconds, 0);
    res.push({
      log,
      entry: { date, keys: String(log.totals.keys), shares: log.totals.shares, blocks: log.totals.blocks, gpu_hours: hours(seconds), sha256: hash, receipt_tx: r.tx, url: path },
    });
  }
  return res;
}

function experimentOf(days: { log: DayLog }[]): Status['experiment'] {
  for (const { log } of [...days].reverse()) {
    const e = log.experiment as Record<string, unknown> | null;
    if (!e || typeof e !== 'object') continue;
    const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
    return { date: log.date, idea: typeof e.idea === 'string' ? e.idea : null, kept: e.kept === true, before_mkeys: num(e.before_mkeys), after_mkeys: num(e.after_mkeys) };
  }
  return null;
}

function gpuOf(files: string[], now: number): Status['gpu'] {
  // The time only: a heartbeat also carries the runner's state and ledger size, which would show
  // a HOLD or the day's progress.
  const seen = files.flatMap((f) => {
    try {
      const u = (readJson(f) as { unix?: unknown } | null)?.unix;
      return isInt(u, 1) && u <= now + 300 ? [u] : [];
    } catch {
      return [];
    }
  });
  return { online: seen.filter((u) => now - u <= FRESH_SECONDS).length, last_seen_unix: seen.length ? Math.max(...seen) : null };
}

/** A second GPU shows only inside a public boost window. A boost box outlives its window under a
 * HOLD (its disk holds the key) and for a pull or two after a normal end; counting its heartbeat
 * then would show "2 GPUs" beside a boost that reads as over. */
function capGpu(gpu: Status['gpu'], boost: Status['boost'], now: number): Status['gpu'] {
  // the site's own rule for a running boost: a window whose end has passed is over, whatever the last tick wrote
  const on = !!boost?.running && !!boost.window && now < boost.window.end_unix;
  return { ...gpu, online: Math.min(gpu.online, on ? 2 : 1) };
}

function watchOf(dir: string | undefined): Status['watch'] {
  if (!dir) return null;
  const st = readState(dir);
  const last = st?.recent[st.recent.length - 1];
  if (!st || !last) return null;
  const status = readJson(join(dir, 'status.json')) as { updated_unix?: unknown } | null;
  const af = join(dir, 'alarms.jsonl');
  const alarms = existsSync(af)
    ? readFileSync(af, 'utf8').split('\n').filter((l) => l !== '').map((l) => JSON.parse(l) as AlarmEvent)
    : [];
  return {
    status: st.status,
    last_height: last.height,
    checked_unix: isInt(status?.updated_unix) ? status.updated_unix : null,
    blocks_checked: Object.values(st.days).reduce((s, d) => s + d.checked, 0),
    // The site wants exactly 8 decimals; the watcher's own a.btc is a display string ("1,050", "12.5").
    // the newest 1,000: the site refuses more (a sweep of one coin per tx would pass that), and shows the last one
    alarms: alarms.filter((a) => st.alarm_txids.includes(a.txid)).slice(-1000).map((a) => ({
      txid: a.txid, height: a.height, btc: `${Math.floor(a.sats / 1e8)}.${String(a.sats % 1e8).padStart(8, '0')}`,
    })),
  };
}

/** The boost controller's public file, checked, since a bad one must not reach the site. */
export function boostOf(file: string): Status['boost'] {
  const b = readJson(file) as Record<string, any> | null;
  if (!b) return null;
  const w = b.window;
  const v = b.volume;
  const ok =
    typeof b.running === 'boolean' &&
    (w === null || (isInt(w?.start_unix, 1) && isInt(w?.end_unix, 1) && w.end_unix > w.start_unix)) &&
    (v === null || (typeof v?.usd === 'number' && Number.isFinite(v.usd) && v.usd >= 0 && (v.source === 'dexscreener' || v.source === 'geckoterminal') && isInt(v.unix, 1)));
  if (!ok) throw new Error(`${file} is not a boost status`);
  return { running: b.running, window: w && { start_unix: w.start_unix, end_unix: w.end_unix }, volume: v && { usd: v.usd, source: v.source, unix: v.unix } };
}

/** Today's burns so far, tallied the way the day will be closed. */
export function picksOf(burns: Burn[], day: number, menuFile: string, decimals: number): NonNullable<Status['picks']> {
  const votes = burns.filter((b) => /^0x0{64}$/i.test(b.ref));
  const p = dayPick(votes, day, loadMenu(menuFile));
  return {
    date: dayDate(day),
    burns: votes.length,
    burned: String(votes.reduce((s, b) => s + BigInt(b.amount), 0n)),
    decimals,
    leader: p && { option: p.option, title: p.title, burned: p.burned },
  };
}

export interface BuildOptions {
  now?: number;
  publisher?: Publisher;
  /** Injected in tests; defaults to eth_getLogs on BombePicks with the day still open. */
  burnReader?: (day: number) => Promise<Burn[]>;
  log?: (line: string) => void;
}

export async function publishStatus(cfg: StatusConfig, o: BuildOptions = {}): Promise<Status> {
  const now = Math.floor(o.now ?? Date.now() / 1000);
  const pub = o.publisher ?? dirPublisher(cfg.publicDir);
  const log = o.log ?? ((l: string) => console.error(l));
  const days = await publishDays(cfg, pub);
  let picks: Status['picks'] = null;
  const pc = cfg.daily.picks;
  if (pc) {
    const today = utcDay(now);
    const reader = o.burnReader ?? ((d: number) => readBurns({ rpcUrl: cfg.daily.rpcUrl, chainId: cfg.daily.chainId, contract: pc.contract, fromBlock: pc.fromBlock, day: d, live: true }));
    try {
      picks = picksOf(await reader(today), today, pc.menuFile, cfg.decimals);
    } catch (e) {
      // A live tally that cannot be read is left out; the next run tries again.
      log(`status: picks left out: ${(e as Error).message}`);
    }
  }
  let boost: Status['boost'] = null;
  try {
    boost = boostOf(cfg.boostFile);
  } catch (e) {
    log(`status: boost left out: ${(e as Error).message}`);
  }
  const sum = (f: (d: StatusDay) => number) => days.reduce((s, d) => s + f(d.entry), 0);
  const status: Status = {
    format: STATUS_FORMAT,
    updated_unix: now,
    puzzle: cfg.daily.puzzle,
    launch_date: cfg.launchDate ?? days[0]?.entry.date ?? null,
    days: days.map((d) => d.entry),
    totals: {
      days: days.length,
      keys: String(days.reduce((s, d) => s + BigInt(d.entry.keys), 0n)),
      shares: sum((d) => d.shares),
      blocks: sum((d) => d.blocks),
      gpu_hours: Math.round(sum((d) => d.gpu_hours) * 10) / 10,
    },
    experiment: experimentOf(days),
    gpu: capGpu(gpuOf(cfg.heartbeatFiles, now), boost, now),
    watch: watchOf(cfg.daily.watchDir),
    boost,
    picks,
    ladder: null,
  };
  // The day files go out before the status that links them.
  await pub.put('status.json', Buffer.from(`${JSON.stringify(status, null, 2)}\n`));
  return status;
}

if (import.meta.main) {
  try {
    const s = await publishStatus(statusConfigFromEnv());
    console.log(`status: ${s.totals.days} days, gpu ${s.gpu.online} online, watch ${s.watch?.status ?? 'off'}, boost ${s.boost ? (s.boost.running ? 'on' : 'off') : 'unknown'}`);
  } catch (e) {
    console.error(`status: ${(e as Error).message}`);
    process.exitCode = 1;
  }
}
