// SPDX-License-Identifier: AGPL-3.0-only
// status.json: only anchored day logs go out, a HOLD changes nothing anyone can see, the box's
// heartbeat gives its time and nothing else, and the site's fixtures are this builder's output.
// BOMBE_WRITE_FIXTURE=1 node --test test/status.test.ts rewrites the fixtures after a schema change.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dateDay, logHash, serializeDayLog } from '../src/daylog.ts';
import type { DayLog } from '../src/daylog.ts';
import type { DailyConfig } from '../src/daily.ts';
import { MENU_FILE } from '../src/picks/tally.ts';
import type { Burn } from '../src/picks/tally.ts';
import { publishStatus } from '../src/status/status.ts';
// The watcher writes its alarm btc in this display form ("50"); status.ts must turn it into the site's.
import { btc } from '../src/watch/snapshot.ts';
import type { StatusConfig } from '../src/status/status.ts';
// The site's own reader: what the controller writes must be what the site accepts.
import { parseStatus } from '../../site/src/live.ts';

const FIXTURES = join(import.meta.dirname, '..', '..', 'site', 'scripts', 'fixtures');
const LAUNCH = '2026-12-01';
// 2026-12-13 15:20 UTC: twelve days closed, the thirteenth running.
const NOW = dateDay('2026-12-13') * 86400 + 15 * 3600 + 20 * 60;
const KEYS = 2 ** 40;

function dayLog(date: string, blocks: number, experiment: unknown = null): DayLog {
  const day = dateDay(date);
  const list = Array.from({ length: blocks }, (_, i) => ({
    step: day * 1000 + i, block: 646528987 + i, keys: KEYS, shares: [] as string[],
    started_unix: day * 86400 + i * 300, seconds: 300, backend: 'cuda', engine: 'bombe 0.1.0',
  }));
  return {
    format: 'bombe/day-log/v1', day, date, puzzle: 71, seed: 'bombe-v1', block_bits: 40, share_bits: 36,
    engines: ['bombe 0.1.0'], blocks: list,
    totals: { blocks, keys: blocks * KEYS, shares: blocks * 16, work_estimate: blocks * 16 * 2 ** 36 },
    experiment, burns: [], picks: [],
  };
}

const tx = (i: number) => `0x${i.toString(16).padStart(64, '0')}` as const;

function closeDay(out: string, log: DayLog, receipt: 'posted' | 'pending' | null, i: number): void {
  const bytes = serializeDayLog(log);
  const h = logHash(bytes);
  writeFileSync(join(out, `day-${log.date}.json`), bytes);
  writeFileSync(join(out, `day-${log.date}.json.sha256`), `${h.slice(2)}  day-${log.date}.json\n`);
  if (receipt) {
    writeFileSync(join(out, `receipt-${log.date}.json`), JSON.stringify({
      day: log.day, logHash: h, keysChecked: String(log.totals.keys), shares: log.totals.shares, chainId: 4663,
      contract: `0x${'cd'.repeat(20)}`, tx: receipt === 'posted' ? tx(0xa000 + i) : null, status: receipt,
    }));
  }
}

const burn = (burner: string, option: number, amount: bigint, i: number, ref = `0x${'0'.repeat(64)}`): Burn => ({
  burner: burner as `0x${string}`, option, amount: String(amount), ref: ref as `0x${string}`, block: 9_000_000 + i, log_index: 0, tx: tx(0xb000 + i),
});
const E18 = 10n ** 18n;
const BURNS: Burn[] = [
  burn(`0x${'a1'.repeat(20)}`, 5, 400_000n * E18, 1),
  burn(`0x${'b2'.repeat(20)}`, 1, 250_000n * E18, 2),
  burn(`0x${'c3'.repeat(20)}`, 5, 450_000n * E18, 3),
  // A ladder key (a burn with a ref) is not a vote and is not counted.
  burn(`0x${'d4'.repeat(20)}`, 5, 9n * E18, 4, `0x${'ef'.repeat(32)}`),
];

interface Setup { cfg: StatusConfig; state: string; out: string; pub: string; root: string }

function setup(o: { alarm?: boolean; boostOn?: boolean } = {}): Setup {
  const root = mkdtempSync(join(tmpdir(), 'bombe-status-'));
  const state = join(root, 'state');
  const out = join(root, 'out');
  const pub = join(out, 'public');
  mkdirSync(join(state, 'watch'), { recursive: true });
  mkdirSync(join(state, 'boost'), { recursive: true });
  mkdirSync(out, { recursive: true });
  for (let d = 0; d < 12; d++) {
    const date = new Date((dateDay(LAUNCH) + d) * 86400_000).toISOString().slice(0, 10);
    const exp = d === 11 ? { version: 1, idea: 'Unroll the inner hash loop by four.', kept: true, before_mkeys: 3120.5, after_mkeys: 3264.25, change: 'x' } : null;
    closeDay(out, dayLog(date, 270 + (d % 3) * 3, exp), 'posted', d);
  }
  // Closed with --no-receipt: the owner is still checking it, so it stays private.
  closeDay(out, dayLog('2026-11-30', 5), 'pending', 99);

  const h = 927_400;
  writeFileSync(join(state, 'watch', 'state.json'), JSON.stringify({
    format: 'bombe/watch-state/v1', recent: [{ height: h, hash: 'ab'.repeat(32), bits: 0x17023a04 }],
    days: { '2026-12-12': { checked: 1700, last_height: h - 90, alarms: [] }, '2026-12-13': { checked: 90, last_height: h, alarms: o.alarm ? [tx(0xc0).slice(2)] : [] } },
    status: o.alarm ? 'ALARM' : 'OK', alarm_txids: o.alarm ? [tx(0xc0).slice(2)] : [], reorgs: 0,
  }));
  writeFileSync(join(state, 'watch', 'status.json'), JSON.stringify({ format: 'bombe/watch-status/v1', status: o.alarm ? 'ALARM' : 'OK', height: h, updated_unix: NOW - 240 }));
  if (o.alarm) {
    writeFileSync(join(state, 'watch', 'alarms.jsonl'), `${JSON.stringify({ format: 'bombe/watch-alarm/v1', height: h - 3, block: 'cd'.repeat(32), txid: tx(0xc0).slice(2), outpoints: [], sats: 5_000_000_000, btc: btc(5_000_000_000), detected_unix: NOW - 3000 })}\n`);
  }
  writeFileSync(join(state, 'boost', 'public.json'), JSON.stringify(o.boostOn === false
    ? { running: false, window: null, volume: { usd: 6420.5, source: 'geckoterminal', unix: NOW - 1200 } }
    : { running: true, window: { start_unix: NOW - 5 * 3600, end_unix: NOW + 19 * 3600 }, volume: { usd: 18250.75, source: 'dexscreener', unix: NOW - 1200 } }));
  writeFileSync(join(state, 'heartbeat.json'), JSON.stringify({ unix: NOW - 70, state: 'searching', pid: 4242, restarts: 0, ledger_bytes: 812345 }));
  if (o.boostOn !== false) writeFileSync(join(state, 'boost', 'heartbeat.json'), JSON.stringify({ unix: NOW - 30, state: 'searching', pid: 77, restarts: 1, ledger_bytes: 1234 }));

  const daily = {
    puzzle: 71, seed: 'bombe-v1', ledgerFile: join(state, 'ledger.jsonl'), holdFile: join(state, 'HOLD'),
    experimentDir: join(state, 'experiments'), outDir: out, rpcUrl: 'http://127.0.0.1:1', chainId: 4663, contract: null,
    siteUrl: 'https://bombebreaks.com', gpu: null, watchDir: join(state, 'watch'),
    picks: { contract: `0x${'ee'.repeat(20)}`, fromBlock: 1n, menuFile: MENU_FILE, planDir: join(state, 'plans') },
  } as DailyConfig;
  const cfg: StatusConfig = {
    daily, publicDir: pub, heartbeatFiles: [join(state, 'heartbeat.json'), join(state, 'boost', 'heartbeat.json')],
    boostFile: join(state, 'boost', 'public.json'), launchDate: LAUNCH, decimals: 18,
  };
  return { cfg, state, out, pub, root };
}

const quiet = { log: () => {} };

test('status: anchored days only, totals, watch, boost, live picks, and the site fixtures', async () => {
  for (const [name, opts, burns] of [['status-v1.json', {}, BURNS], ['status-v1-alarm.json', { alarm: true, boostOn: false }, []]] as const) {
    const s = setup(opts);
    try {
      const st = await publishStatus(s.cfg, { now: NOW, burnReader: async () => [...burns], ...quiet });
      assert.equal(st.days.length, 12);
      assert.ok(!st.days.some((d) => d.date === '2026-11-30'), 'a day without a posted receipt stays private');
      assert.ok(!existsSync(join(s.pub, 'days', 'day-2026-11-30.json')));
      for (const d of st.days) {
        const bytes = readFileSync(join(s.pub, d.url));
        assert.equal(logHash(bytes).slice(2), d.sha256);
        assert.equal(readFileSync(join(s.pub, `${d.url}.sha256`), 'utf8'), `${d.sha256}  day-${d.date}.json\n`);
      }
      assert.equal(BigInt(st.totals.keys), st.days.reduce((a, d) => a + BigInt(d.keys), 0n));
      assert.equal(typeof st.totals.keys, 'string');
      assert.equal(st.experiment?.date, '2026-12-12');
      const text = readFileSync(join(s.pub, 'status.json'), 'utf8');
      assert.deepEqual(JSON.parse(text), st);
      // Nothing from the box but the heartbeat's time.
      assert.doesNotMatch(text, /hold|lease|ledger_bytes|searching|restarts|"step"/i);
      assert.equal(parseStatus(text, NOW).days, 12);
      const fixture = join(FIXTURES, name);
      if (process.env.BOMBE_WRITE_FIXTURE) writeFileSync(fixture, text);
      assert.equal(readFileSync(fixture, 'utf8'), text, `${name} is out of date: rerun with BOMBE_WRITE_FIXTURE=1`);
    } finally {
      rmSync(s.root, { recursive: true, force: true });
    }
  }
});

test('status: the live tally counts menu burns only, and a failed read leaves picks out', async () => {
  const s = setup();
  try {
    const st = await publishStatus(s.cfg, { now: NOW, burnReader: async () => [...BURNS], ...quiet });
    assert.deepEqual(st.picks, { date: '2026-12-13', burns: 3, burned: String(1_100_000n * E18), decimals: 18, leader: { option: 5, title: st.picks!.leader!.title, burned: String(850_000n * E18) } });
    let asked = -1;
    const none = await publishStatus(s.cfg, { now: NOW, burnReader: async (d) => { asked = d; throw new Error('rpc down'); }, ...quiet });
    assert.equal(asked, dateDay('2026-12-13'));
    assert.equal(none.picks, null);
    assert.equal(none.days.length, 12);
  } finally {
    rmSync(s.root, { recursive: true, force: true });
  }
});

test('status: a HOLD looks exactly like a normal run, even for a day anchored just before the find', async () => {
  const s = setup();
  try {
    // Day 13's receipt is on chain, then a find before the status run: its hash is public, so
    // holding its file back would be the visible sign of the HOLD.
    closeDay(s.out, dayLog('2026-12-13', 280), 'posted', 50);
    writeFileSync(s.cfg.daily.holdFile, '');
    writeFileSync(join(s.state, 'heartbeat.json'), JSON.stringify({ unix: NOW - 60, state: 'hold', pid: null, restarts: 0, ledger_bytes: 812345 }));
    const held = await publishStatus(s.cfg, { now: NOW, burnReader: async () => [], ...quiet });
    const heldText = readFileSync(join(s.pub, 'status.json'), 'utf8');
    assert.equal(held.days.at(-1)?.date, '2026-12-13');
    assert.ok(existsSync(join(s.pub, 'days', 'day-2026-12-13.json')));
    assert.doesNotMatch(heldText, /hold/i);
    // The runner beats during a HOLD: the same bytes as a run without one, heartbeat state aside.
    rmSync(s.cfg.daily.holdFile);
    writeFileSync(join(s.state, 'heartbeat.json'), JSON.stringify({ unix: NOW - 60, state: 'searching', pid: 4242, restarts: 0, ledger_bytes: 912345 }));
    await publishStatus(s.cfg, { now: NOW, burnReader: async () => [], ...quiet });
    assert.equal(readFileSync(join(s.pub, 'status.json'), 'utf8'), heldText);
  } finally {
    rmSync(s.root, { recursive: true, force: true });
  }
});

test('status: a receipt found already on chain (record without tx) is public; no second GPU outside a boost window', async () => {
  const s = setup({ boostOn: false });
  try {
    const log = dayLog('2026-12-13', 280);
    closeDay(s.out, log, 'posted', 51);
    const rf = join(s.out, 'receipt-2026-12-13.json');
    writeFileSync(rf, JSON.stringify({ ...JSON.parse(readFileSync(rf, 'utf8')), tx: null }));
    // The boost box outlives its window (a HOLD keeps it, or the pull after a normal end).
    writeFileSync(join(s.state, 'boost', 'heartbeat.json'), JSON.stringify({ unix: NOW - 30, state: 'hold', pid: null, restarts: 0, ledger_bytes: 1 }));
    const st = await publishStatus(s.cfg, { now: NOW, burnReader: async () => [], ...quiet });
    assert.equal(st.days.at(-1)?.date, '2026-12-13');
    assert.equal(st.days.at(-1)?.receipt_tx, null);
    assert.equal(st.boost?.running, false);
    assert.equal(st.gpu.online, 1);
  } finally {
    rmSync(s.root, { recursive: true, force: true });
  }
});

test('status: a published day is never rewritten, a stale heartbeat is offline, a bad boost file is left out', async () => {
  const s = setup();
  try {
    await publishStatus(s.cfg, { now: NOW, burnReader: async () => [], ...quiet });
    const later = await publishStatus(s.cfg, { now: NOW + 3600, burnReader: async () => [], ...quiet });
    assert.equal(later.gpu.online, 0);
    assert.equal(later.gpu.last_seen_unix, NOW - 30);
    writeFileSync(s.cfg.boostFile, JSON.stringify({ running: 'yes', window: null, volume: null }));
    const lines: string[] = [];
    const bad = await publishStatus(s.cfg, { now: NOW, burnReader: async () => [], log: (l) => lines.push(l) });
    assert.equal(bad.boost, null);
    assert.match(lines.join('\n'), /boost left out/);
    writeFileSync(join(s.pub, 'days', 'day-2026-12-01.json'), '{}');
    await assert.rejects(publishStatus(s.cfg, { now: NOW, burnReader: async () => [], ...quiet }), /never rewritten/);
  } finally {
    rmSync(s.root, { recursive: true, force: true });
  }
});

test('status: the site refuses a status file that fails any check', async () => {
  const good = JSON.parse(readFileSync(join(FIXTURES, 'status-v1.json'), 'utf8'));
  const base = new URL('https://status.example.test/run/status.json');
  const read = (v: unknown) => parseStatus(JSON.stringify(v), NOW, base);
  assert.equal(read(good).watch?.alarm, false);
  assert.equal(read({ ...good, launch_date: null }).launch, null);
  // The day logs the log checker offers: each one next to status.json, under the controller's own name.
  const logs = read(good).logs;
  assert.equal(logs.length, good.days.length);
  assert.equal(new URL(logs[0]!.path, base).href, `https://status.example.test/run/days/day-${good.days[0].date}.json`);
  const day0 = good.days[0];
  const bad = [
    { ...good, format: 'bombe/status/v2' },
    { ...good, updated_unix: NOW + 86400 },
    { ...good, totals: { ...good.totals, keys: 1e20 } },
    { ...good, gpu: { online: -1, last_seen_unix: null } },
    { ...good, watch: { ...good.watch, status: 'FINE' } },
    { ...good, watch: { ...good.watch, alarms: [{ txid: '<img src=x>', height: 1, btc: '1.00000000' }] } },
    { ...good, boost: { ...good.boost, volume: { ...good.boost.volume, source: 'somewhere' } } },
    // A 24-hour window cannot end days from now.
    { ...good, boost: { ...good.boost, window: { start_unix: NOW, end_unix: NOW + 3 * 86400 } } },
    { ...good, watch: { ...good.watch, alarms: [{ txid: 'ab'.repeat(32), height: 1, btc: '1e3' }] } },
    { ...good, launch_date: '2026-13-01' },
    // A day log is only ever fetched from next to status.json: no other host, no other path.
    { ...good, days: [{ ...day0, url: 'https://elsewhere.example/day.json' }] },
    { ...good, days: [{ ...day0, url: `../days/day-${day0.date}.json` }] },
    { ...good, days: [{ ...day0, url: 'days/day-2020-01-01.json' }] },
    { ...good, days: [{ ...day0, sha256: 'ab' }] },
    { ...good, days: [{ ...day0, receipt_tx: '0x12' }] },
    { ...good, days: [{ ...day0, date: '2026-12-1' }] },
  ];
  for (const b of bad) assert.throws(() => read(b), /status: bad/);
  assert.throws(() => parseStatus('{', NOW, base));
  // The layout's worst case (status-v1-long.json) is a file the site accepts.
  const long = parseStatus(readFileSync(join(FIXTURES, 'status-v1-long.json'), 'utf8'), NOW, base);
  assert.equal(long.watch?.alarms.length, 3);
  // An ALARM is shown even when its details did not come through.
  assert.equal(read({ ...good, watch: { ...good.watch, status: 'ALARM', alarms: [] } }).watch?.alarm, true);
});
