// SPDX-License-Identifier: AGPL-3.0-only
// The boost: volume from two untrusted sources, the lease book, the hourly tick against mock
// DexScreener and GeckoTerminal servers, a mock Texel wallet in Texel's real shapes
// (texel-mock.ts) and scripted SSH boxes, and a day built from two runners' ledgers that the
// public checker passes.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AGREE, decide, dexScreener, geckoTerminal, readVolume } from '../src/boost/volume.ts';
import type { Reading } from '../src/boost/volume.ts';
import { checkBook, grant, newBook, release, topUp } from '../src/boost/leases.ts';
import type { LeaseBook } from '../src/boost/leases.ts';
import { boostConfigFromEnv, boostDay, boostPaths, brief, creditBalance, readEvents, readWindow, sync, tick } from '../src/boost/boost.ts';
import type { BoostConfig, BoostDeps } from '../src/boost/boost.ts';
import { texel, waitForSsh } from '../src/texel.ts';
import { TEST_PUB, answer, fixture, insId, put, wallet as newWallet } from './texel-mock.ts';
import type { Wallet } from './texel-mock.ts';
import type { Exec, LeaseQueue } from '../src/runner.ts';
import { blockOrder, verifyDayLog } from '../src/verify.ts';
import { runDay } from '../src/daily.ts';
import type { DailyConfig } from '../src/daily.ts';
import { dayDate } from '../src/daylog.ts';

const TOKEN = '0x00000000000000000000000000000000b0b0b0b0';
const OTHER = '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168';
const SEED = 'bombe-v1';
const KEY = 'txk_boost_test_key_not_real';

// ---------------------------------------------------------------------------------------------
// One local server standing in for DexScreener, GeckoTerminal and Texel.

interface Market {
  ds: number[] | null;
  gt: number | string | null;
  dsStatus?: number;
}
async function mockApis(market: Market, wallet: Wallet) {
  const json = (res: ServerResponse, status: number, v: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(v));
  };
  const server = createServer((req: IncomingMessage, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const u = req.url!;
      if (u.startsWith('/ds/latest/dex/tokens/')) {
        if (market.dsStatus) return json(res, market.dsStatus, {});
        const pairs = market.ds?.map((v, i) => ({
          chainId: 'robinhood',
          baseToken: { address: i % 2 ? OTHER : TOKEN.toUpperCase().replace('0X', '0x') },
          quoteToken: { address: i % 2 ? TOKEN : OTHER },
          volume: { h24: v },
        }));
        // A pair on another chain with the same address never counts.
        return json(res, 200, { schemaVersion: '1.0.0', pairs: pairs ? [...pairs, { chainId: 'base', baseToken: { address: TOKEN }, quoteToken: { address: OTHER }, volume: { h24: 1e9 } }] : null });
      }
      if (u.startsWith('/gt/networks/robinhood/tokens/')) {
        if (market.gt === null) return json(res, 404, { errors: [{ status: '404' }] });
        return json(res, 200, { data: { id: `robinhood_${TOKEN}`, type: 'token', attributes: { address: TOKEN, volume_usd: { h24: String(market.gt) } } } });
      }
      if (u.startsWith('/texel/')) {
        const [status, v] = answer(wallet, req.method!, u.slice('/texel'.length), body, String(req.headers.authorization));
        return status === 0 ? req.socket.destroy() : json(res, status, v);
      }
      json(res, 404, {});
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return { base, close: () => new Promise((r) => server.close(r)) };
}

// ---------------------------------------------------------------------------------------------
// Scripted boxes behind SSH: a ledger, a HOLD flag, a lease queue.

interface Box {
  ledger: string;
  hold: boolean;
  queue: LeaseQueue | null;
  takesLeases: boolean;
  /** SSH does not answer. */
  down?: boolean;
}
const order = blockOrder(SEED, 30);
const line = (step: number, unix: number) =>
  JSON.stringify({
    puzzle: 71, seed: SEED, step, block: Number(order(BigInt(step))), block_bits: 40, keys: 2 ** 40, share_bits: 36, shares: [],
    started_unix: unix, seconds: 300, backend: 'cuda', engine: '0.1.0',
  }) + '\n';
/** The box runs `n` steps of its queue, as runner.ts would: first unfinished lease first. */
function work(b: Box, n: number, unix: number) {
  const have = new Set(b.ledger.split('\n').filter(Boolean).map((l) => JSON.parse(l).step));
  for (const l of b.queue?.leases ?? []) {
    for (let s = l.from; s < l.from + l.steps && n > 0; s++) {
      if (have.has(s)) continue;
      b.ledger += line(s, unix);
      have.add(s);
      n--;
    }
  }
}
function boxes(map: Record<string, Box>): { exec: Exec; calls: string[] } {
  const calls: string[] = [];
  const exec: Exec = async (cmd, args, o = {}) => {
    // A fresh rental's endpoint loses its old host key first (provision.ts forgetHostKey).
    if (cmd === 'ssh-keygen') {
      calls.push(`forget ${args[1]}`);
      return { code: 0, signal: null, timedOut: false, out: '', stdout: '' };
    }
    assert.equal(cmd, 'ssh');
    const host = args.find((a) => a.includes('@'))!.split('@')[1];
    const command = args[args.length - 1];
    const b = map[host];
    calls.push(`${host}: ${command.replace(/^export PATH=[^;]*; /, '')}`);
    const ok = (stdout: string) => ({ code: 0, signal: null, timedOut: false, out: stdout, stdout });
    if (!b || b.down) return { code: 255, signal: null, timedOut: false, out: 'no route', stdout: '' };
    if (command.includes('cat bombe/state/ledger.jsonl')) return ok(b.ledger);
    if (command.includes('action status')) return ok(JSON.stringify({ ok: true, hold: b.hold, changed: false, heartbeat: { unix: 1, state: 'searching', pid: 1, restarts: 0, ledger_bytes: 0 } }) + '\n');
    if (command.includes('action leases')) {
      if (!b.takesLeases) return ok(JSON.stringify({ ok: false, output: 'unknown action leases' }) + '\n');
      b.queue = JSON.parse(String(o.input));
      return ok(JSON.stringify({ ok: true }) + '\n');
    }
    return { code: 1, signal: null, timedOut: false, out: `unexpected ${command}`, stdout: '' };
  };
  return { exec, calls };
}

const balance = (credits: number) => ({ ...fixture('credits.json'), balanceMicros: credits * 1e6 });
const sansComment = TEST_PUB.split(' ').slice(0, 2).join(' ');

function setup(market: Market, credits: unknown = balance(40.5)) {
  const dir = mkdtempSync(join(tmpdir(), 'bombe-boost-'));
  const state = join(dir, 'state');
  mkdirSync(state, { recursive: true });
  let clock = 1_800_000_000;
  // Texel's clock is the test's: an instance a POST makes is created at the tick's time.
  const wallet: Wallet = newWallet({ credits, clock: () => clock });
  const main: Box = { ledger: '', hold: false, queue: null, takesLeases: true };
  const boost: Box = { ledger: '', hold: false, queue: null, takesLeases: true };
  // The main box ran alone so far: steps 0..4, in order.
  for (let s = 0; s < 5; s++) main.ledger += line(s, 100 + s);
  const hosts: Record<string, Box> = { 'main.test': main, 'boost.test': boost };
  const net = boxes(hosts);
  const cfg: BoostConfig = {
    puzzle: 71, seed: SEED, stateDir: state, token: TOKEN, gpu: 'rtx-3090', minCredits: 13, sshKey: join(dir, 'k'),
    dailyCap: '15',
    main: { host: 'main.test', port: 22, user: 'root', key: join(dir, 'k') },
  };
  const provisioned: LeaseQueue[] = [];
  return {
    dir, state, cfg, main, boost, wallet, net, hosts, provisioned,
    at: (t: number) => (clock = t),
    async start() {
      const api = await mockApis(market, wallet);
      const deps: BoostDeps = {
        now: () => clock,
        volume: () => readVolume(TOKEN, { fetch, dexscreener: `${api.base}/ds`, geckoterminal: `${api.base}/gt`, now: () => clock }),
        texel: () => texel({ key: KEY, base: `${api.base}/texel`, retries: 0 }),
        waitForSsh: async () => ({ host: 'boost.test', port: 22, user: 'root' }),
        provision: async (_t, q) => {
          provisioned.push(q);
          boost.queue = q;
        },
        exec: net.exec,
        sshPublicKey: () => TEST_PUB,
      };
      return { deps, close: api.close };
    },
    done: () => rmSync(dir, { recursive: true, force: true }),
  };
}

const steps = (q: LeaseQueue | null) => (q?.leases ?? []).flatMap((l) => Array.from({ length: l.steps }, (_, i) => l.from + i));
const events = (state: string) => (readEvents(state) ?? []).filter((e) => e.type !== 'reading');
const publicFile = (state: string) => JSON.parse(readFileSync(boostPaths(state).public, 'utf8'));

// ---------------------------------------------------------------------------------------------

test('volume: both sources parsed and checked; wrong chain, wrong token and bad numbers refused', async () => {
  const market: Market = { ds: [6000, 5000.5], gt: '11200.25' };
  const api = await mockApis(market, newWallet());
  const o = { dexscreener: `${api.base}/ds`, geckoterminal: `${api.base}/gt` };
  try {
    // Base pair and quote pair both count; the other chain's 1e9 does not.
    assert.equal(await dexScreener(TOKEN, o), 11000.5);
    assert.equal(await geckoTerminal(TOKEN, o), 11200.25);
    await assert.rejects(geckoTerminal(OTHER, o), /not this token/);
    await assert.rejects(dexScreener('0x1111111111111111111111111111111111111111', o), /no pair/);
    market.ds = [5000, -3];
    await assert.rejects(dexScreener(TOKEN, o), /not a USD amount/);
    market.ds = [1e12];
    await assert.rejects(dexScreener(TOKEN, o), /not a USD amount/);
    market.ds = null;
    await assert.rejects(dexScreener(TOKEN, o), /no pair/);
    market.gt = '1e5';
    await assert.rejects(geckoTerminal(TOKEN, o), /not a USD amount/);
    market.dsStatus = 503;
    const r = await readVolume(TOKEN, { ...o, now: () => 7 });
    assert.deepEqual(r.map((x) => [x.source, x.usd, x.unix]), [['dexscreener', null, 7], ['geckoterminal', null, 7]]);
    assert.match(r[0].error!, /HTTP 503/);
    await assert.rejects(readVolume('0x12', o), /not an address/);
  } finally {
    await api.close();
  }
});

test('decide: strictly above the line, agreeing sources, fail closed', () => {
  const r = (source: 'dexscreener' | 'geckoterminal', usd: number | null): Reading => ({ source, unix: 1, usd });
  assert.equal(decide([r('dexscreener', 10_000), r('geckoterminal', 10_000)]).boost, false);
  const v = decide([r('dexscreener', 10_500), r('geckoterminal', 10_100)]);
  assert.equal(v.boost, true);
  assert.equal(v.reading!.usd, 10_100); // the lower of the two
  // GeckoTerminal is the fallback when DexScreener fails, and the other way round.
  assert.equal(decide([r('dexscreener', null), r('geckoterminal', 12_000)]).boost, true);
  assert.equal(decide([r('dexscreener', 12_000), r('geckoterminal', null)]).boost, true);
  assert.deepEqual(decide([r('dexscreener', null), r('geckoterminal', null)]), { boost: false, reading: null, refusal: 'no volume source answered' });
  const split = decide([r('dexscreener', 30_000), r('geckoterminal', 30_000 * (1 - AGREE) - 1)]);
  assert.equal(split.boost, false);
  assert.match(split.refusal!, /disagree/);
  // Two that disagree below the line refuse nothing: there was nothing to start.
  assert.equal(decide([r('dexscreener', 100), r('geckoterminal', 300)]).refusal, null);
});

test('lease book: every step leased once, dead leases go back out first, end of the order', () => {
  const b = newBook({ puzzle: 71, seed: SEED, start: 5, end: 60, size: 4 });
  const q = topUp(b, 'main', new Set(), 1, 3);
  assert.deepEqual(q.leases.map((l) => [l.from, l.steps]), [[5, 4], [9, 4], [13, 4]]);
  const qb = topUp(b, 'boost', new Set(), 1, 2);
  assert.deepEqual(steps(qb), [17, 18, 19, 20, 21, 22, 23, 24]);
  // Main finished its first lease: settled, and one more takes its place.
  const done = new Set([5, 6, 7, 8, 17, 18]);
  assert.deepEqual(topUp(b, 'main', done, 2, 3).leases.map((l) => l.from), [9, 13, 25]);
  // The boost box dies having done 17 and 18: 19..24 go back out, before 29.
  assert.deepEqual(release(b, 'boost', done), [{ from: 19, steps: 2 }, { from: 21, steps: 4 }]);
  assert.deepEqual([1, 2, 3].map(() => grant(b, 'main', 3)).map((l) => [l!.from, l!.steps]), [[19, 2], [21, 4], [29, 4]]);
  checkBook(b);
  // A forged book with two leases on one step is refused.
  const bad: LeaseBook = JSON.parse(JSON.stringify(b));
  bad.open.push({ ...bad.open[0], id: 99 });
  assert.throws(() => checkBook(bad), /overlaps/);
  // Gaps inside a dead lease come back as separate ranges.
  const g = newBook({ puzzle: 71, seed: SEED, start: 0, end: 60, size: 6 });
  topUp(g, 'boost', new Set(), 1, 1);
  assert.deepEqual(release(g, 'boost', new Set([1, 2, 4])), [{ from: 0, steps: 1 }, { from: 3, steps: 1 }, { from: 5, steps: 1 }]);
  // The last lease is cut at the end of the order, then there are none.
  const e = newBook({ puzzle: 71, seed: SEED, start: 55, end: 60, size: 4 });
  assert.deepEqual(topUp(e, 'main', new Set(), 1, 5).leases.map((l) => [l.from, l.steps]), [[55, 4], [59, 1]]);
  assert.equal(grant(e, 'boost', 1), null);
});

test('lease book: random grants, settles and releases never lease a step twice', () => {
  let seed = 12345;
  const rnd = (n: number) => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) % n);
  const b = newBook({ puzzle: 71, seed: SEED, start: 0, end: 2000, size: 7 });
  const done = new Set<number>();
  for (let i = 0; i < 400; i++) {
    const h = rnd(2) ? 'main' : 'boost';
    const k = rnd(4);
    if (k === 0) release(b, h, done);
    else {
      const q = topUp(b, h, done, i, 1 + rnd(3));
      for (const s of steps(q)) if (rnd(3) === 0) done.add(s);
    }
    checkBook(b);
    // A done step is never in an open lease's undone part twice, and no open step is in two leases.
    const all = b.open.flatMap((l) => Array.from({ length: l.steps }, (_, j) => l.from + j));
    assert.equal(new Set(all).size, all.length);
  }
});

test('tick: below the line nothing starts; readings are kept for the day log and the site', async () => {
  const s = setup({ ds: [4000], gt: 4100 });
  const { deps, close } = await s.start();
  try {
    assert.equal(await tick(s.cfg, deps), 'none');
    const r = readEvents(s.state)!;
    assert.deepEqual(r.map((e) => [e.type, (e as Reading).source, (e as Reading).usd]), [['reading', 'dexscreener', 4000], ['reading', 'geckoterminal', 4100]]);
    assert.deepEqual(publicFile(s.state), { running: false, window: null, volume: { usd: 4000, source: 'dexscreener', unix: 1_800_000_000 } });
    assert.equal(s.wallet.created.length, 0);
    assert.equal(existsSync(boostPaths(s.state).book), false); // the main box keeps running alone
  } finally {
    await close();
    s.done();
  }
});

test('tick: a boost window from start to end, leases never overlap, the main box moves onto leases', async () => {
  const m: Market = { ds: [9000, 3000], gt: 12_400 };
  const s = setup(m);
  const { deps, close } = await s.start();
  try {
    const t0 = 1_800_000_000;
    assert.equal(await tick(s.cfg, deps), 'started');
    assert.deepEqual(s.wallet.created, [{ gpu: 'rtx-3090' }]);
    assert.deepEqual(s.wallet.added, [{ name: 'bombe-gpu', publicKey: sansComment }]);
    assert.ok(s.wallet.auth.every((a) => a === `Bearer ${KEY}`));
    // The main box got its queue first, from the step after its ledger's last.
    assert.equal(s.main.queue!.leases[0].from, 5);
    assert.equal(s.net.calls.findIndex((c) => c.startsWith('main.test') && c.includes('action leases')) >= 0, true);
    const mainSteps = steps(s.main.queue), boostSteps = steps(s.boost.queue);
    assert.equal(s.provisioned.length, 1);
    // Texel may hand a fresh rental an endpoint seen before: its old host key goes first.
    assert.ok(s.net.calls.includes('forget boost.test'));
    assert.deepEqual(mainSteps.filter((x) => boostSteps.includes(x)), []);
    assert.equal(Math.min(...boostSteps), Math.max(...mainSteps) + 1);
    const w = readWindow(s.state)!;
    assert.deepEqual([w.start_unix, w.end_unix, w.instance], [t0, t0 + 86400, insId(1)]);
    assert.deepEqual(events(s.state), [{ type: 'start', unix: t0, end_unix: t0 + 86400, volume_usd: 12000, source: 'dexscreener' }]);
    assert.deepEqual(publicFile(s.state).window, { start_unix: t0, end_unix: t0 + 86400 });
    assert.equal(publicFile(s.state).running, true);

    // An hour on: both boxes worked, the sync pulls them and keeps their queues three deep.
    s.at(t0 + 3600);
    work(s.main, 14, t0 + 3000);
    work(s.boost, 5, t0 + 3000);
    assert.equal(await tick(s.cfg, deps), 'running');
    assert.equal(s.main.queue!.leases.length, 3);
    assert.deepEqual(steps(s.main.queue).filter((x) => steps(s.boost.queue).includes(x)), []);

    // The window ends with the volume still above the line: terminate, then a new window.
    s.at(t0 + 86400);
    work(s.boost, 3, t0 + 80000);
    const boostDone = s.boost.ledger.split('\n').filter(Boolean).map((l) => JSON.parse(l).step);
    const leftover = steps(s.boost.queue).filter((x) => !boostDone.includes(x));
    assert.equal(await tick(s.cfg, deps), 'started');
    assert.deepEqual(s.wallet.terminated, [insId(1)]);
    assert.equal(readWindow(s.state)!.instance, insId(2));
    // The ended instance is not adopted, and the key on the wallet is not added again.
    assert.deepEqual(s.wallet.created, [{ gpu: 'rtx-3090' }, { gpu: 'rtx-3090' }]);
    assert.equal(s.wallet.added.length, 1);
    assert.deepEqual(events(s.state).map((e) => e.type), ['start', 'end', 'start']);
    assert.equal((events(s.state)[1] as { reason: string }).reason, 'the 24-hour window is over');
    // The dead box's unfinished steps were handed out again, ahead of new ones (the main box
    // topped up first, so they may land on either box); each step sits in one queue only.
    const now = [...steps(s.main.queue), ...steps(s.provisioned[1])];
    for (const x of leftover) assert.ok(now.includes(x), `step ${x} went back out`);
    assert.equal(new Set(now).size, now.length);
    // The last pull before the end kept the boost box's blocks.
    assert.equal(readFileSync(boostPaths(s.state).ledger, 'utf8'), s.boost.ledger);

    // The volume falls: the window ends and none follows.
    s.at(t0 + 2 * 86400);
    m.ds = [500];
    m.gt = 600;
    assert.equal(await tick(s.cfg, deps), 'none');
    assert.deepEqual(s.wallet.terminated, [insId(1), insId(2)]);
    assert.deepEqual(events(s.state).map((e) => e.type), ['start', 'end', 'start', 'end']);
    assert.deepEqual(publicFile(s.state), { running: false, window: null, volume: { usd: 500, source: 'dexscreener', unix: t0 + 2 * 86400 } });
    // The day log of the first day has its start, every reading, nothing about leases.
    const d0 = boostDay(s.state, Math.floor(t0 / 86400))!;
    assert.deepEqual(d0.events.map((e) => e.type), ['start']);
    assert.equal(d0.readings.length, 4);
    assert.ok(!JSON.stringify(d0).match(/lease|step|"hold|HOLD/));
  } finally {
    await close();
    s.done();
  }
});

test('tick: credits, disagreement, an old main runner and a failed bring-up all refuse, and say why', async () => {
  const cases: [Market, unknown, Partial<Box>, RegExp][] = [
    [{ ds: [20_000], gt: 21_000 }, balance(5), {}, /not enough credits on the boost wallet: 5 of the 13/],
    [{ ds: [20_000], gt: 21_000 }, { nothing: true }, {}, /credits could not be read/],
    [{ ds: [30_000], gt: 9_000 }, balance(50), {}, /disagree/],
    [{ ds: null, gt: null, dsStatus: 500 }, balance(50), {}, /no volume source answered/],
    [{ ds: [20_000], gt: 21_000 }, balance(50), { takesLeases: false }, /main box could not take leases/],
  ];
  for (const [market, credits, main, why] of cases) {
    const s = setup(market, credits);
    Object.assign(s.main, main);
    const { deps, close } = await s.start();
    try {
      assert.equal(await tick(s.cfg, deps), 'none');
      assert.equal(s.wallet.created.length, 0);
      const e = events(s.state);
      assert.equal(e.length, 1);
      assert.equal(e[0].type, 'no-boost');
      assert.match((e[0] as { reason: string }).reason, why);
    } finally {
      await close();
      s.done();
    }
  }
  // Bring-up fails: the instance goes, its leases come back, the day log says so.
  const s = setup({ ds: [20_000], gt: 21_000 });
  const { deps, close } = await s.start();
  try {
    deps.provision = async () => {
      throw new Error('gpu-check failed');
    };
    assert.equal(await tick(s.cfg, deps), 'failed');
    assert.deepEqual(s.wallet.terminated, [insId(1)]);
    assert.deepEqual(events(s.state).map((e) => e.type), ['start', 'end']);
    assert.equal(readWindow(s.state), null);
    const book = JSON.parse(readFileSync(boostPaths(s.state).book, 'utf8')) as LeaseBook;
    assert.ok(book.returned.length > 0 && book.open.every((l) => l.holder === 'main'));
    assert.equal(publicFile(s.state).running, false);
  } finally {
    await close();
    s.done();
  }
});

test('tick under HOLD: the volume is still read, nothing starts or ends, the box with the key stays', async () => {
  const s = setup({ ds: [20_000], gt: 21_000 });
  const { deps, close } = await s.start();
  try {
    assert.equal(await tick(s.cfg, deps), 'started');
    // The boost box finds a key; the sync's pull copies its HOLD to the controller.
    s.boost.hold = true;
    s.at(1_800_000_000 + 600);
    await sync(s.cfg, deps);
    assert.ok(existsSync(join(s.state, 'HOLD')));
    s.at(1_800_000_000 + 86400 + 60);
    assert.equal(await tick(s.cfg, deps), 'hold');
    assert.deepEqual(s.wallet.terminated, []);
    assert.equal(s.wallet.created.length, 1);
    assert.deepEqual(events(s.state).map((e) => e.type), ['start']);
    // The public file looks like any window that ran its 24 hours.
    assert.deepEqual(publicFile(s.state), { running: false, window: null, volume: { usd: 20_000, source: 'dexscreener', unix: 1_800_000_000 + 86400 + 60 } });
    assert.ok(!JSON.stringify(publicFile(s.state)).match(/hold|lease/i));
  } finally {
    await close();
    s.done();
  }
});

test('tick: an instance that ended early ends its window and gives its steps back', async () => {
  const s = setup({ ds: [20_000], gt: 21_000 });
  const { deps, close } = await s.start();
  try {
    await tick(s.cfg, deps);
    Object.assign(s.wallet.instances.get(insId(1))!, { status: 'ended', endReason: 'credits' }); // out of credits
    s.at(1_800_000_000 + 7200);
    (s.cfg as { minCredits: number }).minCredits = 1e9; // and no new window
    assert.equal(await tick(s.cfg, deps), 'none');
    assert.deepEqual(s.wallet.terminated, []);
    assert.deepEqual(events(s.state).map((e) => [e.type, (e as { reason?: string }).reason ?? '']).slice(1, 2), [['end', 'the instance ended before its window did']]);
    const book = JSON.parse(readFileSync(boostPaths(s.state).book, 'utf8')) as LeaseBook;
    assert.ok(book.open.every((l) => l.holder === 'main'));
  } finally {
    await close();
    s.done();
  }
});

test('creditBalance reads balanceMicros as credits, and nothing else', () => {
  assert.equal(creditBalance(fixture('credits.json')), 10);
  assert.equal(creditBalance({ balanceMicros: 12_500_000 }), 12.5);
  for (const v of [{ balanceMicros: '12500000' }, { balanceMicros: 1.5 }, { credits: 40 }, 12.5, null]) assert.equal(creditBalance(v), null);
});

test('a day built from two runners verifies, and carries the boost entry', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bombe-boost-day-'));
  try {
    const state = join(dir, 'state');
    const day = 20_800;
    const at = (i: number) => day * 86400 + 600 * i;
    // Main ran 0..4 alone, then leases 5..8 and 13..16; the boost box ran 9..12 and part of 17..20.
    let main = '', boost = '';
    for (const s of [0, 1, 2, 3, 4, 5, 6, 7, 8, 13, 14, 15, 16]) main += line(s, at(s));
    for (const s of [9, 10, 11, 12, 17, 18]) boost += line(s, at(s));
    // One step run on both boxes (a lease handed back after a late pull): one block in the log.
    boost += line(6, at(30));
    mkdirSync(join(state, 'boost'), { recursive: true });
    writeFileSync(join(state, 'ledger.jsonl'), main);
    writeFileSync(boostPaths(state).ledger, boost);
    writeFileSync(boostPaths(state).events, [
      { type: 'reading', source: 'dexscreener', unix: at(1), usd: 15000 },
      { type: 'reading', source: 'geckoterminal', unix: at(1), usd: null, error: 'HTTP 503' },
      { type: 'start', unix: at(1), end_unix: at(1) + 86400, volume_usd: 15000, source: 'dexscreener' },
      { type: 'reading', source: 'dexscreener', unix: (day + 1) * 86400 + 5, usd: 9000 },
    ].map((e) => JSON.stringify(e)).join('\n') + '\n');
    const cfg: DailyConfig = {
      puzzle: 71, seed: SEED, ledgerFile: join(state, 'ledger.jsonl'), holdFile: join(state, 'HOLD'), experimentDir: join(state, 'experiments'),
      outDir: join(dir, 'out'), rpcUrl: 'http://127.0.0.1:1', chainId: 31337, contract: null, siteUrl: 'https://example.test', gpu: null, boostState: state,
    };
    let pulled = 0;
    const r = await runDay(cfg, { day, now: (day + 1) * 86400 + 3600, puller: async () => ({ ledger: main, hold: false }), boostPuller: async () => (pulled++, { hold: false }), receipt: false });
    assert.equal(pulled, 1);
    const bytes = readFileSync(join(cfg.outDir, `day-${dayDate(day)}.json`));
    const check = verifyDayLog(bytes);
    assert.deepEqual(check.errors, []);
    assert.deepEqual(check.log!.blocks.map((b) => b.step), [...Array(19).keys()]);
    assert.equal(r.held, false);
    const b = (check.log as unknown as { boost: ReturnType<typeof boostDay> }).boost!;
    assert.equal(b.readings.length, 2); // the next day's reading belongs to the next day's log
    assert.deepEqual(b.events.map((e) => e.type), ['start']);
    // A find on the boost box holds the day: nothing more is written.
    rmSync(cfg.outDir, { recursive: true });
    const h = await runDay(cfg, { day: day + 1, now: (day + 2) * 86400 + 3600, puller: async () => ({ ledger: main, hold: false }), boostPuller: async () => ({ hold: true }), receipt: false });
    assert.equal(h.held, true);
    assert.ok(existsSync(cfg.holdFile));
    assert.equal(existsSync(cfg.outDir), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('provision: a lease queue goes onto the disk before the runner starts', async () => {
  const { provisionSteps } = await import('../src/provision.ts');
  const q = '{"format":"bombe/lease-queue/v1","puzzle":71,"seed":"s","leases":[]}\n';
  const names = provisionSteps({ target: { host: 'h', key: '/k' }, seed: 's', leaseQueue: q }).map((s) => s.name);
  assert.ok(names.indexOf('write the lease queue') >= 0 && names.indexOf('write the lease queue') === names.indexOf('start the runner') - 1);
  assert.equal(provisionSteps({ target: { host: 'h', key: '/k' }, seed: 's' }).some((s) => s.name === 'write the lease queue'), false);
});

test('tick: a HOLD that the main box\'s pull brings in starts nothing', async () => {
  const s = setup({ ds: [20_000], gt: 21_000 });
  s.main.hold = true;
  const { deps, close } = await s.start();
  try {
    assert.equal(await tick(s.cfg, deps), 'hold');
    assert.ok(existsSync(join(s.state, 'HOLD')));
    assert.equal(s.wallet.created.length, 0);
    assert.deepEqual(events(s.state), []);
  } finally {
    await close();
    s.done();
  }
});

test('tick: a rent that fails starts nothing and says why', async () => {
  const s = setup({ ds: [20_000], gt: 21_000 });
  s.wallet.failCreate = 503;
  const { deps, close } = await s.start();
  try {
    assert.equal(await tick(s.cfg, deps), 'none');
    assert.equal(readWindow(s.state), null);
    const e = events(s.state);
    assert.deepEqual(e.map((x) => x.type), ['no-boost']);
    assert.match((e[0] as { reason: string }).reason, /could not rent/);
    assert.equal(publicFile(s.state).running, false);
  } finally {
    await close();
    s.done();
  }
});

test('tick: a failed bring-up whose terminate fails keeps its leases until the box is surely gone', async () => {
  const s = setup({ ds: [20_000], gt: 21_000 });
  const { deps, close } = await s.start();
  try {
    deps.provision = async (_t, q) => {
      s.boost.queue = q; // the queue reached the disk, then a later step failed
      throw new Error('start the runner failed');
    };
    s.wallet.failTerminate = true;
    const t0 = 1_800_000_000;
    assert.equal(await tick(s.cfg, deps), 'failed');
    const book = () => JSON.parse(readFileSync(boostPaths(s.state).book, 'utf8')) as LeaseBook;
    const boostHeld = book().open.filter((l) => l.holder === 'boost');
    assert.ok(boostHeld.length > 0, 'the box may be searching them: they stay its');
    assert.equal(book().returned.length, 0);
    assert.equal(readWindow(s.state)!.end_unix, t0);
    assert.equal(publicFile(s.state).running, false);
    // An hour on Texel answers: the box is pulled, terminated, and only then its steps go back.
    s.wallet.failTerminate = false;
    s.at(t0 + 3600);
    work(s.boost, 2, t0 + 1800);
    (s.cfg as { minCredits: number }).minCredits = 1e9;
    assert.equal(await tick(s.cfg, deps), 'none');
    assert.deepEqual(s.wallet.terminated, [insId(1)]);
    assert.equal(readWindow(s.state), null);
    assert.ok(book().open.every((l) => l.holder === 'main'));
    const back = book().returned.flatMap((r) => Array.from({ length: r.steps }, (_, i) => r.from + i));
    const ran = s.boost.ledger.split('\n').filter(Boolean).map((l) => JSON.parse(l).step as number);
    assert.deepEqual([...back, ...ran].sort((a, b) => a - b), steps({ format: 'bombe/lease-queue/v1', puzzle: 71, seed: SEED, leases: boostHeld }));
  } finally {
    await close();
    s.done();
  }
});

test('tick: a boost box that cannot be read at the end of its window is not terminated', async () => {
  const s = setup({ ds: [20_000], gt: 21_000 });
  const { deps, close } = await s.start();
  try {
    const t0 = 1_800_000_000;
    assert.equal(await tick(s.cfg, deps), 'started');
    s.boost.down = true;
    s.at(t0 + 86400);
    assert.equal(await tick(s.cfg, deps), 'running');
    assert.deepEqual(s.wallet.terminated, []);
    assert.ok(readWindow(s.state));
    assert.deepEqual(events(s.state).map((e) => e.type), ['start']);
    // It answers again, with a find: HOLD, and the box stays.
    s.boost.down = false;
    s.boost.hold = true;
    s.at(t0 + 86400 + 3600);
    assert.equal(await tick(s.cfg, deps), 'hold');
    assert.deepEqual(s.wallet.terminated, []);
  } finally {
    await close();
    s.done();
  }
});

test('tick: boost leases with no boost window (a sync racing the end) go back out', async () => {
  const s = setup({ ds: [500], gt: 600 });
  const { deps, close } = await s.start();
  try {
    const p = boostPaths(s.state);
    mkdirSync(p.dir, { recursive: true });
    const b = newBook({ puzzle: 71, seed: SEED, start: 5, end: 2 ** 30 });
    topUp(b, 'main', new Set(), 1);
    const orphan = steps(topUp(b, 'boost', new Set(), 1));
    writeFileSync(p.book, JSON.stringify(b));
    assert.equal(await tick(s.cfg, deps), 'none');
    const after = JSON.parse(readFileSync(p.book, 'utf8')) as LeaseBook;
    assert.ok(after.open.every((l) => l.holder === 'main'));
    assert.deepEqual(after.returned.flatMap((r) => Array.from({ length: r.steps }, (_, i) => r.from + i)), orphan);
  } finally {
    await close();
    s.done();
  }
});

test('tick: steps a main box ran alone past the counter are never leased again', async () => {
  const s = setup({ ds: [20_000], gt: 21_000 });
  const { deps, close } = await s.start();
  try {
    // An old runner refuses its queue: the book opens at 5, the box keeps going alone.
    s.main.takesLeases = false;
    assert.equal(await tick(s.cfg, deps), 'none');
    for (let x = 5; x < 60; x++) s.main.ledger += line(x, 2000 + x);
    s.main.takesLeases = true;
    s.at(1_800_000_000 + 3600);
    assert.equal(await tick(s.cfg, deps), 'started');
    const all = [...steps(s.main.queue), ...steps(s.boost.queue)];
    assert.ok(all.every((x) => x >= 60), `leased again: ${all.filter((x) => x < 60)}`);
    assert.equal(new Set(all).size, all.length);
    assert.equal(Math.min(...all), 60);
  } finally {
    await close();
    s.done();
  }
});

/** Every file under a directory, as text. */
const filesUnder = (dir: string) =>
  (readdirSync(dir, { recursive: true }) as string[]).map((f) => join(dir, f)).filter((f) => statSync(f).isFile()).map((f) => readFileSync(f, 'utf8'));

test('tick: a rent whose answer never came adopts the instance it made, and its Jupyter token goes nowhere', async (t) => {
  const token = 'jupyter-token-sentinel-not-real';
  const s = setup({ ds: [20_000], gt: 21_000 });
  s.wallet.token = token;
  s.wallet.dropCreate = true;
  const logs = t.mock.method(console, 'error', () => {});
  const { deps, close } = await s.start();
  try {
    assert.equal(await tick(s.cfg, deps), 'started');
    assert.equal(s.wallet.created.length, 1);
    assert.equal(readWindow(s.state)!.instance, insId(1));
    assert.equal(existsSync(boostPaths(s.state).rent), false);
    assert.equal(s.provisioned.length, 1);
    assert.deepEqual(events(s.state).map((e) => e.type), ['start']);
    const said = logs.mock.calls.map((c) => c.arguments.join(' '));
    assert.ok(said.some((l) => l.includes(`adopting ${insId(1)} (rtx-3090, starting)`)));
    for (const text of [...said, ...filesUnder(s.state)]) assert.ok(!text.includes(token));
  } finally {
    await close();
    s.done();
  }
});

test('tick: a rent that meets a 409 adopts the instance that landed first', async () => {
  const s = setup({ ds: [20_000], gt: 21_000 });
  s.wallet.race = true;
  const { deps, close } = await s.start();
  try {
    assert.equal(await tick(s.cfg, deps), 'started');
    assert.equal(s.wallet.created.length, 1);
    assert.equal(readWindow(s.state)!.instance, insId(1));
    assert.equal(s.wallet.instances.size, 1);
  } finally {
    await close();
    s.done();
  }
});

test('tick: no cap, one a day of the GPU does not fit, or one that is no number refuses before the main box moves onto leases', async () => {
  const cases: [string | null, RegExp][] = [
    [null, /^no daily spend cap is configured for this key: set TEXEL_DAILY_CAP_BOOST to /],
    // Exactly 24 hours of a 3090 leaves nothing to spare.
    ['12', /^a day at 0.5 credits an hour needs a daily spend cap of 12.5 \(24 hours and one to spare\), above the 12 of TEXEL_DAILY_CAP_BOOST: Texel would end the rental early$/],
    ['15credits', /^TEXEL_DAILY_CAP_BOOST is not a number of credits$/],
  ];
  for (const [value, why] of cases) {
    const s = setup({ ds: [20_000], gt: 21_000 });
    s.cfg.dailyCap = value;
    const { deps, close } = await s.start();
    try {
      assert.equal(await tick(s.cfg, deps), 'none');
      assert.deepEqual([s.wallet.created, s.wallet.added], [[], []]);
      assert.equal(existsSync(boostPaths(s.state).book), false);
      assert.equal(s.main.queue, null);
      const e = events(s.state);
      assert.deepEqual(e.map((x) => x.type), ['no-boost']);
      assert.match((e[0] as { reason: string }).reason, why);
    } finally {
      await close();
      s.done();
    }
  }
  // A day of a 3090 and an hour to spare are 12.5 credits: a cap of exactly that starts.
  const s = setup({ ds: [20_000], gt: 21_000 });
  s.cfg.dailyCap = '12.5';
  const { deps, close } = await s.start();
  try {
    assert.equal(await tick(s.cfg, deps), 'started');
    // A cap that turns into a typo is read only when a window would start: sync goes on, and the
    // window still ends on time.
    s.cfg.dailyCap = '15credits';
    await sync(s.cfg, deps);
    s.at(1_800_000_000 + 86400);
    assert.equal(await tick(s.cfg, deps), 'none');
    assert.deepEqual(s.wallet.terminated, [insId(1)]);
    assert.deepEqual(events(s.state).map((e) => e.type), ['start', 'end', 'no-boost']);
  } finally {
    await close();
    s.done();
  }
  // Nor does the config read it: every command gets past it.
  assert.equal(boostConfigFromEnv({ TEXEL_DAILY_CAP_BOOST: '15credits' }).dailyCap, '15credits');
});

test('tick: the credits must last 25 hours of the boost GPU itself, not only the 3090 floor', async () => {
  // 20 credits pass the floor of 13 but are 22.5 hours of a 4090 at 0.89 an hour; 22.25 is 25 hours.
  for (const [credits, want] of [[20, 'none'], [22.25, 'started']] as const) {
    const s = setup({ ds: [20_000], gt: 21_000 }, balance(credits));
    s.cfg.gpu = 'rtx-4090';
    s.cfg.dailyCap = '23';
    const { deps, close } = await s.start();
    try {
      assert.equal(await tick(s.cfg, deps), want);
      if (want === 'none') {
        // refused before the main box moves onto leases
        assert.deepEqual([s.wallet.created, s.wallet.added], [[], []]);
        assert.equal(s.main.queue, null);
        const e = events(s.state);
        assert.deepEqual(e.map((x) => x.type), ['no-boost']);
        assert.match((e[0] as { reason: string }).reason, /^not enough credits on the boost wallet: 20 of the 22.25 that 24 hours of rtx-4090 need \(one hour to spare\)$/);
      } else {
        assert.equal(s.wallet.created.length, 1);
      }
    } finally {
      await close();
      s.done();
    }
  }
});

test('tick: an instance the boost did not rent is never adopted, provisioned or ended, even the main box', async () => {
  const market: Market = { ds: [20_000], gt: 21_000 };
  const s = setup(market);
  // TEXEL_KEY_BOOST is by mistake a second key of the main box's wallet, which lists the main box.
  const mainBox = put(s.wallet, 1, 'running');
  s.hosts[mainBox.ssh.host] = s.main;
  s.cfg.main = { ...s.cfg.main!, host: mainBox.ssh.host, port: mainBox.ssh.port };
  const { deps, close } = await s.start();
  // The real wait, so an adopted instance would come back with its own endpoint, the main box's.
  deps.waitForSsh = (t, id) => waitForSsh(t, id, { pollMs: 1 });
  try {
    const t0 = 1_800_000_000;
    for (const [at, usd] of [[t0, 20_000], [t0 + 86400, 20_000], [t0 + 2 * 86400, 500]] as const) {
      s.at(at);
      market.ds = [usd];
      market.gt = usd * 1.05;
      assert.equal(await tick(s.cfg, deps), 'none');
    }
    assert.deepEqual([s.provisioned, s.wallet.terminated], [[], []]);
    assert.equal(readWindow(s.state), null);
    assert.equal(mainBox.status, 'running');
    // Texel refused each rent, since the wallet runs one instance; nothing else was taken for it.
    const e = events(s.state);
    assert.deepEqual(e.map((x) => x.type), ['no-boost', 'no-boost']);
    for (const x of e) assert.match((x as { reason: string }).reason, /^the boost wallet could not rent a GPU: texel POST \/instances: 409 /);
  } finally {
    await close();
    s.done();
  }
});

test('tick: a terminate the list has not caught up with is never followed by adopting the ended box', async () => {
  const s = setup({ ds: [20_000], gt: 21_000 });
  const { deps, close } = await s.start();
  try {
    const t0 = 1_800_000_000;
    assert.equal(await tick(s.cfg, deps), 'started');
    s.wallet.lagTerminate = true;
    s.at(t0 + 86400);
    assert.equal(await tick(s.cfg, deps), 'none');
    assert.deepEqual(s.wallet.terminated, [insId(1)]);
    assert.equal(readWindow(s.state), null);
    assert.equal(s.provisioned.length, 1);
    assert.deepEqual(events(s.state).map((e) => e.type), ['start', 'end', 'no-boost']);
    // Once Texel shows it ended, the next window gets a box of its own.
    s.wallet.instances.get(insId(1))!.status = 'ended';
    s.at(t0 + 86400 + 3600);
    assert.equal(await tick(s.cfg, deps), 'started');
    assert.equal(readWindow(s.state)!.instance, insId(2));
    assert.deepEqual(s.wallet.terminated, [insId(1)]);
  } finally {
    await close();
    s.done();
  }
});

test('tick: an instance the boost rented but never brought up is ended next tick, whatever the volume', async (t) => {
  const t0 = 1_800_000_000;
  const logs = t.mock.method(console, 'error', () => {});
  for (const usd of [500, 20_000]) {
    const s = setup({ ds: [usd], gt: usd });
    // A tick died between its POST and its window file: its record and its instance are left.
    mkdirSync(boostPaths(s.state).dir, { recursive: true });
    writeFileSync(boostPaths(s.state).rent, JSON.stringify({ format: 'bombe/boost-rent/v1', since: t0 - 3600 }));
    put(s.wallet, 1, 'running', 'rtx-3090', t0 - 3590);
    const { deps, close } = await s.start();
    try {
      assert.equal(await tick(s.cfg, deps), usd > 10_000 ? 'started' : 'none');
      assert.deepEqual(s.wallet.terminated, [insId(1)]);
      assert.equal(s.provisioned.length, usd > 10_000 ? 1 : 0);
      if (usd > 10_000) assert.equal(readWindow(s.state)!.instance, insId(2));
      assert.equal(existsSync(boostPaths(s.state).rent), false);
    } finally {
      await close();
      s.done();
    }
  }
  assert.equal(logs.mock.calls.filter((c) => String(c.arguments[0]).includes(`ended ${insId(1)}, which the boost rented but never brought up`)).length, 2);
});

test('brief: a public reason over 200 characters is cut at a word', () => {
  assert.equal(brief('short txk_secret_value_0123'), 'short [redacted]');
  const long = `${'word '.repeat(60)}end`;
  const b = brief(long);
  assert.ok(b.length <= 200 && b.endsWith('word...'), b);
});
