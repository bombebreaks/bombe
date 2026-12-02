// SPDX-License-Identifier: AGPL-3.0-only
// Satoshi Watch: reads every new Bitcoin block once, raw, and checks each input against the
// Patoshi coinbase outputs the snapshot found unspent. It only reads public blocks: an alarm is a
// file on the controller and a post draft, nothing is sent. State lives on disk, so a restart
// catches up from the last checked block, and a reorg re-checks the heights it replaced.
// Usage: node src/watch/watcher.ts --snapshot <file.jsonl> [--state dir] [--start H] [--once] [--interval-s 60]

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dayDate, utcDay } from '../daylog.ts';
import { bitsTarget, parseBlock } from './block.ts';
import type { Block } from './block.ts';
import { loadDataset } from './dataset.ts';
import { esplora, sleep, tipHeight } from './esplora.ts';
import type { Esplora } from './esplora.ts';
import { btc, readSnapshot, watchedFromSnapshot } from './snapshot.ts';
import type { SnapshotMeta, Watched } from './snapshot.ts';

/** Blocks remembered for reorgs; a deeper one stops the watcher for the owner to look at. */
export const KEEP = 144;
/**
 * The easiest target a mainnet block may have here: 2^72 hashes a block, some 100x below the
 * difficulty of recent years (2^79 and up). Retargets move at most 4x, so real blocks stay far
 * inside it, while a block an explorer mined cheaply to fake an alarm cannot.
 */
export const MAINNET_FLOOR = 1n << 184n;

export interface Seen {
  height: number;
  hash: string;
  /** Null only for the block the watcher started after: it was taken on trust. */
  bits: number | null;
}
export interface DayCount {
  checked: number;
  last_height: number | null;
  alarms: string[];
}
export interface WatchState {
  format: 'bombe/watch-state/v1';
  /** Oldest first; the last entry is the last checked block. */
  recent: Seen[];
  days: Record<string, DayCount>;
  status: 'OK' | 'ALARM';
  alarm_txids: string[];
  reorgs: number;
}
export interface AlarmEvent {
  format: 'bombe/watch-alarm/v1';
  height: number;
  block: string;
  txid: string;
  outpoints: { txid: string; vout: number; mined_height: number; sats: number }[];
  sats: number;
  btc: string;
  detected_unix: number;
}

const files = (dir: string) => ({
  state: join(dir, 'state.json'),
  alarms: join(dir, 'alarms.jsonl'),
  status: join(dir, 'status.json'),
});

const writeAtomic = (path: string, data: string): void => {
  writeFileSync(`${path}.tmp`, data);
  renameSync(`${path}.tmp`, path);
};

export const readState = (dir: string): WatchState | null =>
  existsSync(files(dir).state) ? (JSON.parse(readFileSync(files(dir).state, 'utf8')) as WatchState) : null;

/**
 * Between retargets the bits never change, and at one the target moves at most 4x. With the
 * header's own proof of work, this keeps an explorer from feeding in cheap blocks of its own.
 */
export function checkBits(height: number, bits: number, prev: number | null, maxTarget = MAINNET_FLOOR): void {
  // The first block has no checked block before it, so the floor is what stops a cheap one there.
  if (bitsTarget(bits) > maxTarget) throw new Error(`block ${height}: difficulty below the mainnet floor`);
  if (prev === null) return;
  if (height % 2016 !== 0) {
    if (bits !== prev) throw new Error(`block ${height}: bits changed outside a retarget`);
    return;
  }
  const t = bitsTarget(bits);
  const p = bitsTarget(prev);
  if (t > p * 4n || t * 4n < p) throw new Error(`block ${height}: target moved more than 4x`);
}

export function findSpends(block: Block, height: number, watched: Map<string, Watched>, now: number): AlarmEvent[] {
  const out: AlarmEvent[] = [];
  for (const tx of block.txs) {
    const hits = tx.inputs.flatMap((i) => {
      const w = watched.get(`${i.txid}:${i.vout}`);
      return w ? [{ txid: i.txid, vout: i.vout, mined_height: w.height, sats: w.sats }] : [];
    });
    if (!hits.length) continue;
    const sats = hits.reduce((s, h) => s + h.sats, 0);
    out.push({ format: 'bombe/watch-alarm/v1', height, block: block.header.hash, txid: tx.txid, outpoints: hits, sats, btc: btc(sats), detected_unix: now });
  }
  return out;
}

export function alarmDraft(a: AlarmEvent): string {
  const blocks = [...new Set(a.outpoints.map((o) => o.mined_height))].sort((x, y) => x - y);
  const n = a.outpoints.length;
  return (
    `Satoshi Watch alarm: coins from ${blocks.length === 1 ? 'a block' : `${blocks.length} blocks`} attributed to Satoshi just moved.\n\n` +
    `Bitcoin block ${a.height.toLocaleString('en-US')}, transaction ${a.txid}, spent ${n} coinbase output${n === 1 ? '' : 's'} ` +
    `mined in block${blocks.length === 1 ? '' : 's'} ${blocks.join(', ')}: ${a.btc} BTC. Nothing was attacked; Satoshi Watch only reads the chain.\n` +
    `https://mempool.space/tx/${a.txid}\n`
  );
}

export interface PollOptions {
  api: Esplora;
  dir: string;
  watched: Map<string, Watched>;
  /** The first height to check, used only when there is no state yet. */
  start?: number;
  now?: () => number;
  maxBlocks?: number;
  /** Tests on regtest-difficulty blocks lift the mainnet floor; nothing else should. */
  maxTarget?: bigint;
}

export interface PollResult {
  checked: number;
  height: number;
  alarms: AlarmEvent[];
}

/** The provider's chain no longer holds our last block: walk back to the newest block both share. */
async function rewind(api: Esplora, st: WatchState): Promise<void> {
  const top = st.recent[st.recent.length - 1];
  if ((await api.hash(`/block-height/${top.height}`)) === top.hash) {
    throw new Error(`block ${top.height + 1} does not extend block ${top.height} on the same explorer; trying again later`);
  }
  for (let i = st.recent.length - 2; i >= 0; i--) {
    const s = st.recent[i];
    if ((await api.hash(`/block-height/${s.height}`)) === s.hash) {
      st.recent = st.recent.slice(0, i + 1);
      st.reorgs++;
      return;
    }
  }
  throw new Error(`reorg deeper than the ${st.recent.length} blocks kept: the owner has to look`);
}

export async function poll(o: PollOptions): Promise<PollResult> {
  const f = files(o.dir);
  const now = () => Math.floor((o.now ?? Date.now)() / 1000);
  mkdirSync(o.dir, { recursive: true });
  let st = readState(o.dir);
  if (!st) {
    if (o.start === undefined || !Number.isInteger(o.start) || o.start < 1) throw new Error('no watch state yet: a start height is needed');
    const hash = await o.api.hash(`/block-height/${o.start - 1}`);
    st = { format: 'bombe/watch-state/v1', recent: [{ height: o.start - 1, hash, bits: null }], days: {}, status: 'OK', alarm_txids: [], reorgs: 0 };
    writeAtomic(f.state, JSON.stringify(st));
  }
  const res: PollResult = { checked: 0, height: st.recent[st.recent.length - 1].height, alarms: [] };
  // From the alarm file, not the state: a crash between the two must not alarm twice.
  const known = new Set(existsSync(f.alarms) ? readJsonl(readFileSync(f.alarms, 'utf8')).map((a) => a.txid) : []);
  const tip = await tipHeight(o.api);
  while (res.checked < (o.maxBlocks ?? Infinity)) {
    const last = st.recent[st.recent.length - 1];
    if (last.height >= tip) break;
    const height = last.height + 1;
    const hash = await o.api.hash(`/block-height/${height}`);
    const block = parseBlock(await o.api.bytes(`/block/${hash}/raw`), hash);
    if (block.header.prev !== last.hash) {
      // The orphaned heights are checked again on the new branch by the next turns of this loop.
      await rewind(o.api, st);
      writeAtomic(f.state, JSON.stringify(st));
      continue;
    }
    checkBits(height, block.header.bits, last.bits, o.maxTarget);
    const t = now();
    const date = dayDate(utcDay(t));
    const day = (st.days[date] ??= { checked: 0, last_height: null, alarms: [] });
    // A spend seen again after a reorg is the same movement, not a second alarm.
    for (const a of findSpends(block, height, o.watched, t)) {
      if (!known.has(a.txid)) {
        known.add(a.txid);
        // The draft first: once the alarm line exists this spend is known and the draft never rewritten.
        writeFileSync(join(o.dir, `alarm-${a.height}-${a.txid}.txt`), alarmDraft(a));
        appendFileSync(f.alarms, `${JSON.stringify(a)}\n`);
        res.alarms.push(a);
      }
      // Also after a crash that wrote the alarm but not the state.
      if (!st.alarm_txids.includes(a.txid)) {
        st.alarm_txids.push(a.txid);
        day.alarms.push(a.txid);
      }
      st.status = 'ALARM';
    }
    day.checked++;
    day.last_height = height;
    st.recent = [...st.recent, { height, hash, bits: block.header.bits }].slice(-KEEP);
    writeAtomic(f.state, JSON.stringify(st));
    res.checked++;
    res.height = height;
    writeStatus(f.status, st, o.watched.size, t);
  }
  writeStatus(f.status, st, o.watched.size, now());
  return res;
}

function writeStatus(path: string, st: WatchState, watched: number, t: number): void {
  const last = st.recent[st.recent.length - 1];
  // For the site's live data. ALARM stays until the owner clears it by hand.
  writeAtomic(
    path,
    JSON.stringify({ format: 'bombe/watch-status/v1', status: st.status, height: last.height, hash: last.hash, updated_unix: t, watched, alarms: st.alarm_txids.length }),
  );
}

export interface WatchDay {
  blocks_checked: number;
  last_height: number | null;
  movement: boolean;
  alarms: AlarmEvent[];
}

/** The day log's watch entry for UTC day `day`, or null when the watcher has never run here. */
export function watchDay(dir: string | undefined, day: number): WatchDay | null {
  if (!dir) return null;
  const st = readState(dir);
  if (!st) return null;
  const d = st.days[dayDate(day)] ?? { checked: 0, last_height: null, alarms: [] };
  const f = files(dir).alarms;
  const all = existsSync(f) ? readJsonl(readFileSync(f, 'utf8')) : [];
  const alarms = all.filter((a) => d.alarms.includes(a.txid));
  return { blocks_checked: d.checked, last_height: d.last_height, movement: alarms.length > 0, alarms };
}

const readJsonl = (t: string) => t.split('\n').filter((l) => l !== '').map((l) => JSON.parse(l) as AlarmEvent);

export function watchLine(w: WatchDay): string {
  const n = `${w.blocks_checked.toLocaleString('en-US')} block${w.blocks_checked === 1 ? '' : 's'} checked`;
  const at = w.last_height === null ? '' : `, last height ${w.last_height.toLocaleString('en-US')}`;
  if (!w.movement) return `Satoshi Watch: ${n}${at}, no movement.`;
  const sats = w.alarms.reduce((s, a) => s + a.sats, 0);
  return `Satoshi Watch: ${n}${at}. ALARM: ${btc(sats)} BTC moved in ${w.alarms.map((a) => `${a.txid} (block ${a.height})`).join(', ')}.`;
}

const AGENT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

async function main(argv: string[]): Promise<void> {
  const arg = (k: string) => {
    const i = argv.indexOf(k);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const snapFile = arg('--snapshot');
  if (!snapFile) throw new Error('--snapshot <file.jsonl> is required');
  const dir = arg('--state') ?? join(process.env.BOMBE_STATE_DIR ?? join(AGENT_DIR, 'state'), 'watch');
  const lines = readSnapshot(readFileSync(snapFile, 'utf8'));
  const { heights, source } = loadDataset();
  const meta = JSON.parse(readFileSync(`${snapFile}.meta.json`, 'utf8')) as SnapshotMeta;
  // A partial snapshot would leave coins unwatched while the status says OK.
  const have = new Set(lines.map((l) => l.height));
  const missing = heights.filter((h) => !have.has(h)).length;
  if (missing || meta.dataset_sha256 !== source.heights_sha256) throw new Error(`the snapshot is not complete for this dataset (${missing} blocks missing)`);
  const watched = watchedFromSnapshot(lines, meta.tip_height);
  const start = arg('--start') ? Number(arg('--start')) : meta.tip_height + 1;
  const api = esplora();
  const interval = Number(arg('--interval-s') ?? 60) * 1000;
  for (;;) {
    try {
      const r = await poll({ api, dir, watched, start });
      if (r.checked) console.log(`checked ${r.checked} block(s) to ${r.height}${r.alarms.length ? `: ALARM ${r.alarms.map((a) => a.txid).join(', ')}` : ''}`);
    } catch (e) {
      // A transient explorer failure waits for the next turn; a deep reorg or a --once run stops here.
      if (argv.includes('--once') || /owner has to look/.test((e as Error).message)) throw e;
      console.error(`watch: ${(e as Error).message}`);
    }
    if (argv.includes('--once')) return;
    await sleep(interval);
  }
}

if (import.meta.main) {
  try {
    await main(process.argv.slice(2));
  } catch (e) {
    console.error(`watch: ${(e as Error).message}`);
    process.exitCode = 1;
  }
}
