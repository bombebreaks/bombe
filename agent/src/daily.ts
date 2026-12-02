// SPDX-License-Identifier: AGPL-3.0-only
// The controller's day, run hourly: pull the ledger from the GPU box, close day D (yesterday) into
// its day log, post the receipt, and leave the files to publish plus a post draft in out/. A
// closed day stays as it is, and a close that failed is tried again on the next run. While a HOLD
// is set it builds and posts nothing: a find must change nothing public until the coins are safe.
// With BombePicks set, the day's burns go into its log and the winning pick becomes the next
// day's plan for the experiment.
// A box that cannot be pulled holds the day, unless Texel (TEXEL_KEY) shows the instance that
// state/main-box.json names ended: then its disk is gone, and the day closes from the controller's
// copy of the ledger.
// Usage: node src/daily.ts [--day YYYY-MM-DD] [--no-pull] [--no-receipt]

import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { buildDayLog, DAY_SECONDS, dateDay, dayDate, logHash, parseLedger, serializeDayLog, utcDay } from './daylog.ts';
import { holdIsSet, postReceipt, redact, ROBINHOOD_CHAIN_ID } from './receipt.ts';
import type { ReceiptRecord } from './receipt.ts';
import { RPC_URL, verifyDayLog } from './verify.ts';
import { readBurns } from './picks/indexer.ts';
import { dayPick, loadMenu, MENU_FILE, planFor, shortAddress } from './picks/tally.ts';
import type { Burn, DayPick } from './picks/tally.ts';
import { watchDay } from './watch/watcher.ts';
import { boostDay, boostPaths, pullBoostForDay } from './boost/boost.ts';
import { alert } from './alerts.ts';
import type { AlertOptions } from './alerts.ts';
import { readMainBox, sshArgs } from './provision.ts';
import type { SshTarget } from './provision.ts';
import { texel } from './texel.ts';

export interface DailyConfig {
  puzzle: number;
  seed: string;
  /** Local copies; the GPU box's disk dies with its instance. */
  ledgerFile: string;
  holdFile: string;
  experimentDir: string;
  outDir: string;
  rpcUrl: string;
  chainId: number;
  contract: `0x${string}` | null;
  siteUrl: string;
  /** `root` is the runner's --root on the box (runner.ts: state/ledger.jsonl, state/HOLD, secret/).
   * `target`: the box came from state/main-box.json and is reached as provision.ts reaches it;
   * `instance` is the Texel instance that file names (null: a box brought up by hand). */
  gpu: { host: string; port: number; sshKey: string; root: string; target?: SshTarget; instance?: string | null } | null;
  /** BombePicks after launch; without it the day log's burns and picks stay empty. `planDir`
   * gets <date>.json, the plan experiment.ts reads with --plan on the picked day. */
  picks?: { contract: `0x${string}`; fromBlock: bigint; menuFile: string; planDir: string } | null;
  /** Satoshi Watch's state dir (watch/watcher.ts); the day log has no watch entry until it has run. */
  watchDir?: string;
  /** The controller's state dir, where boost/boost.ts keeps the boost box's ledger and events;
   * the day log has no boost entry until a boost tick has run. */
  boostState?: string;
}

const AGENT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** A box pinned by BOMBE_GPU_HOST (`user@host` or `host` with BOMBE_GPU_USER, root by default) is reached
 * as a rented one is, through provision.ts sshArgs, so ~/.ssh/config never applies to it either. */
function pinnedBox(spec: string, user: string | undefined, port: number, sshKey: string, root: string) {
  const [u, host] = spec.includes('@') ? spec.split('@') : [user ?? 'root', spec];
  return { host, port, sshKey, root, target: { host, port, user: u, key: sshKey } };
}

export function configFromEnv(env: NodeJS.ProcessEnv = process.env): DailyConfig {
  const state = env.BOMBE_STATE_DIR ?? join(AGENT_DIR, 'state');
  const contract = env.BOMBE_RECEIPTS ?? null;
  if (contract && !/^0x[0-9a-fA-F]{40}$/.test(contract)) throw new Error('BOMBE_RECEIPTS is not an address');
  const picks = env.BOMBE_PICKS ?? null;
  if (picks && !/^0x[0-9a-fA-F]{40}$/.test(picks)) throw new Error('BOMBE_PICKS is not an address');
  // The deploy block bounds the scan; guessing it would either miss burns or scan from genesis.
  if (picks && !/^[0-9]+$/.test(env.BOMBE_PICKS_FROM_BLOCK ?? '')) throw new Error('BOMBE_PICKS_FROM_BLOCK (the deploy block) is not set');
  const sshKey = env.BOMBE_SSH_KEY ?? join(homedir(), '.ssh', 'bombe_gpu');
  const root = env.BOMBE_REMOTE_ROOT ?? 'bombe';
  // Without BOMBE_GPU_HOST, the box the keeper (or provision.ts rent/up) last pointed the file at.
  const box = env.BOMBE_GPU_HOST ? null : readMainBox(state);
  return {
    puzzle: Number(env.BOMBE_PUZZLE ?? 71),
    seed: env.BOMBE_SEED ?? 'bombe-v1',
    ledgerFile: join(state, 'ledger.jsonl'),
    holdFile: join(state, 'HOLD'),
    experimentDir: join(state, 'experiments'),
    outDir: env.BOMBE_OUT_DIR ?? join(AGENT_DIR, 'out'),
    rpcUrl: env.BOMBE_RPC_URL ?? RPC_URL,
    chainId: Number(env.BOMBE_CHAIN_ID ?? ROBINHOOD_CHAIN_ID),
    contract: contract as `0x${string}` | null,
    siteUrl: (env.BOMBE_SITE_URL ?? 'https://bombebreaks.com').replace(/\/$/, ''),
    gpu: env.BOMBE_GPU_HOST
      ? pinnedBox(env.BOMBE_GPU_HOST, env.BOMBE_GPU_USER, Number(env.BOMBE_GPU_PORT ?? 22), sshKey, root)
      : box && { host: box.host, port: box.port, sshKey, root, target: { host: box.host, port: box.port, user: box.user, key: sshKey }, instance: box.instance },
    picks: picks
      ? {
          contract: picks as `0x${string}`,
          fromBlock: BigInt(env.BOMBE_PICKS_FROM_BLOCK!),
          menuFile: env.BOMBE_PICK_MENU ?? MENU_FILE,
          planDir: join(state, 'plans'),
        }
      : null,
    watchDir: join(state, 'watch'),
    boostState: state,
  };
}

export interface Pulled {
  ledger: string;
  hold: boolean;
}

const sh = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

export async function pullOverSsh(gpu: NonNullable<DailyConfig['gpu']>): Promise<Pulled> {
  const run = promisify(execFile);
  // A box from the endpoint file has its host key in bombe_known_hosts, put there by provision.ts.
  const base = gpu.target
    ? sshArgs(gpu.target)
    : ['-i', gpu.sshKey, '-p', String(gpu.port), '-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes', '-o', 'ConnectTimeout=20', gpu.host];
  const root = sh(gpu.root);
  // A key file on the box is a find even if the runner died before it could set HOLD. Looked for where the runner's
  // foundKeyPresent looks: gpu-check's bench, run from engine/, writes its key file there.
  const check = `if test -e ${root}/state/HOLD || ls ${root}/secret ${root}/engine ${root}/lab ${root} 2>/dev/null | grep -q '^bombe-found-'; then echo hold; else echo clear; fi`;
  const held = async () => (await run('ssh', [...base, check])).stdout.trim() === 'hold';
  if (await held()) return { ledger: '', hold: true };
  const { stdout } = await run('ssh', [...base, `cat ${root}/state/ledger.jsonl`], { maxBuffer: 1 << 30 });
  // Asked again after the copy: a find between the two calls must not let this ledger through.
  if (await held()) return { ledger: '', hold: true };
  return { ledger: stdout, hold: false };
}

/**
 * Adds the remote's complete lines that the local copy lacks. Lines are compared as bytes: the
 * engine never rewrites one, so an equal line is the same block, and the local copy keeps every
 * block even after the box that ran it is gone.
 */
export function mergeLedger(local: string, remote: string): string {
  const have = new Set(local.split('\n'));
  const parts = remote.split('\n');
  parts.pop(); // a torn last line waits for the next pull
  const add = parts.filter((l) => l.trim() !== '' && !have.has(l));
  const base = local === '' || local.endsWith('\n') ? local : `${local}\n`;
  return base + add.map((l) => `${l}\n`).join('');
}

const writeAtomic = (path: string, data: string | Uint8Array): void => {
  writeFileSync(`${path}.tmp`, data);
  renameSync(`${path}.tmp`, path);
};

export function humanCount(n: number): string {
  // Truncated, never rounded up, as the site's keysWord (site/src/live.ts) words the page this post links to.
  const k = BigInt(Math.trunc(n));
  for (const [v, name] of [[10n ** 15n, 'quadrillion'], [10n ** 12n, 'trillion'], [10n ** 9n, 'billion'], [10n ** 6n, 'million']] as const) {
    if (k >= v) return `${(Number((k * 10n) / v) / 10).toFixed(1).replace(/\.0$/, '')} ${name}`;
  }
  return n.toLocaleString('en-US');
}

export function postDraft(keys: number, puzzle: number, link: string, pick?: DayPick | null): string {
  const head = `Checked ${humanCount(keys)} keys of Bitcoin puzzle #${puzzle} in one day.`;
  if (!pick) return `${head} Log and on-chain receipt:\n${link}\n`;
  const [first, ...rest] = pick.burners;
  const by = shortAddress(first.address) + (rest.length ? ` and ${rest.length} other${rest.length > 1 ? 's' : ''}` : '');
  return `${head}\nNext up, picked with $BOMBE burns by ${by}: ${pick.title}.\nLog and on-chain receipt:\n${link}\n`;
}

// The box's clock and ours may differ a little; a block that ended at 23:59:59 there must be in
// the ledger before the day is closed here.
export const CLOSE_GRACE_SECONDS = 600;

export interface DayOptions {
  day?: number;
  now?: number;
  pull?: boolean;
  receipt?: boolean;
  /** Injected in tests; defaults to SSH to the GPU box. */
  puller?: () => Promise<Pulled>;
  agentKey?: string;
  /** Injected in tests; defaults to eth_getLogs on BombePicks. */
  burnReader?: (day: number) => Promise<Burn[]>;
  /** Injected in tests; defaults to SSH to the boost box while a boost window is up. */
  boostPuller?: () => Promise<{ hold: boolean }>;
  /** Injected in tests; defaults to Texel with TEXEL_KEY: is the instance the box came from (state/
   * main-box.json) still there? Anything but Texel saying it ended counts as live. */
  boxLive?: () => Promise<boolean>;
  /** Injected in tests: the alert that says a day closed without its box (alerts.ts). */
  alerts?: AlertOptions;
}

export interface DayResult {
  held: boolean;
  day: number;
  files: string[];
  logHash?: `0x${string}`;
  receipt?: ReceiptRecord;
}

export async function runDay(cfg: DailyConfig, o: DayOptions = {}): Promise<DayResult> {
  const now = o.now ?? Date.now() / 1000;
  const day = o.day ?? utcDay(now) - 1;
  const held: DayResult = { held: true, day, files: [] };
  if (now < (day + 1) * DAY_SECONDS + CLOSE_GRACE_SECONDS) throw new Error(`day ${dayDate(day)} has not ended yet`);
  if (holdIsSet(cfg.holdFile)) return held;
  mkdirSync(dirname(cfg.ledgerFile), { recursive: true });

  const date = dayDate(day);
  const logFile = join(cfg.outDir, `day-${date}.json`);
  // A day whose receipt is on chain is closed for good: an experiment report or a boost reading that
  // lands later must not turn every hourly re-close into a refused rewrite.
  const recFile = join(cfg.outDir, `receipt-${date}.json`);
  const rec = existsSync(recFile) ? (JSON.parse(readFileSync(recFile, 'utf8')) as ReceiptRecord) : null;
  // A receipt already sent (its 300 s wait may have run out) is finished from its own record, against the log it hashed.
  if (rec && (rec.status === 'posted' || rec.tx) && existsSync(logFile)) {
    const receipt = rec.status === 'posted' || o.receipt === false
      ? rec
      : await postReceipt({ rpcUrl: cfg.rpcUrl, chainId: rec.chainId, contract: rec.contract, day, logHash: rec.logHash, keysChecked: Number(rec.keysChecked), shares: rec.shares, holdFile: cfg.holdFile, recordFile: recFile, agentKey: o.agentKey });
    return { held: false, day, files: [logFile, recFile], logHash: rec.logHash, receipt };
  }
  // Told once the day is closed, and only by the run that closed it (a closed day is run again).
  let withoutBox = false;
  if (o.pull !== false) {
    const puller = o.puller ?? (cfg.gpu ? () => pullOverSsh(cfg.gpu!) : null);
    if (!puller) throw new Error('BOMBE_GPU_HOST is not set and there is no state/main-box.json: cannot pull the ledger (or pass --no-pull)');
    let p: Pulled;
    try {
      p = await puller();
    } catch (e) {
      // Only a box that is gone has nothing more to give: its disk went with it. That is asked of
      // the very instance the box came from: a box pinned by BOMBE_GPU_HOST or brought up by hand
      // is no instance Texel can vouch for, and one that may answer later (or that Texel cannot be
      // asked about) can still hold lines of the day. All of those throw the pull's error.
      const id = cfg.gpu?.instance;
      const live = o.boxLive ?? (async () => !id || (await texel().instance(id)).status !== 'ended');
      if (await Promise.resolve().then(live).catch(() => true)) throw e;
      withoutBox = !existsSync(logFile);
      p = { ledger: '', hold: false };
    }
    if (p.hold) {
      // Sticky: only the owner removes it, after the sweep.
      writeFileSync(cfg.holdFile, '');
      return held;
    }
    const local = existsSync(cfg.ledgerFile) ? readFileSync(cfg.ledgerFile, 'utf8') : '';
    const merged = mergeLedger(local, p.ledger);
    if (merged !== local) writeAtomic(cfg.ledgerFile, merged);
    // The boost box's blocks of D too; a find there holds the day like one on the main box.
    if (cfg.boostState) {
      const b = await (o.boostPuller ?? (() => pullBoostForDay(cfg.boostState!, cfg.gpu?.sshKey ?? join(homedir(), '.ssh', 'bombe_gpu'))))();
      if (b.hold) {
        writeFileSync(cfg.holdFile, '');
        return held;
      }
    }
  }

  const expFile = join(cfg.experimentDir, `${date}.json`);
  const experiment = existsSync(expFile) ? JSON.parse(readFileSync(expFile, 'utf8')) : null;
  // Both boxes' ledgers: with step leases each holds its own steps, and the day log keys blocks by step.
  const ledgers = [cfg.ledgerFile, ...(cfg.boostState ? [boostPaths(cfg.boostState).ledger] : [])];
  const lines = ledgers.flatMap((f) => (existsSync(f) ? parseLedger(readFileSync(f, 'utf8')) : []));
  // A receipt can never be redone, so a config typo must not anchor an empty day: every block
  // that finished in D has to belong to the configured search.
  const strays = lines.filter((l) => utcDay(l.started_unix + l.seconds) === day && (l.puzzle !== cfg.puzzle || l.seed !== cfg.seed));
  if (strays.length) throw new Error(`${strays.length} ledger lines of day ${date} are not puzzle #${cfg.puzzle} with seed ${JSON.stringify(cfg.seed)}`);
  // Before the search's first block there is no day to close: a 0-key receipt of a pre-launch day could never be taken back.
  if (!lines.some((l) => l.puzzle === cfg.puzzle && l.seed === cfg.seed && utcDay(l.started_unix + l.seconds) <= day)) return { held: false, day, files: [] };
  // Read before anything is written: a log closed without the day's burns could never be fixed.
  let burns: Burn[] = [];
  let pick: DayPick | null = null;
  if (cfg.picks) {
    const pc = cfg.picks;
    const reader = o.burnReader ?? ((d: number) => readBurns({ rpcUrl: cfg.rpcUrl, chainId: cfg.chainId, contract: pc.contract, fromBlock: pc.fromBlock, day: d }));
    burns = await reader(day);
    pick = dayPick(burns, day, loadMenu(pc.menuFile));
  }
  const log = buildDayLog({ lines, day, puzzle: cfg.puzzle, seed: cfg.seed, experiment, burns, picks: pick ? [pick] : [], watch: watchDay(cfg.watchDir, day), boost: boostDay(cfg.boostState, day) });
  const bytes = serializeDayLog(log);
  const hash = logHash(bytes);
  // The public checker runs here first: a log it would fail is never written or anchored.
  const check = verifyDayLog(bytes);
  if (check.errors.length) throw new Error(`day ${date} fails its own check: ${check.errors.join('; ')}`);

  if (holdIsSet(cfg.holdFile)) return held;
  mkdirSync(cfg.outDir, { recursive: true });
  if (existsSync(logFile) && !readFileSync(logFile).equals(bytes)) {
    throw new Error(`${logFile} exists with other content: a day log is never rewritten`);
  }
  writeAtomic(logFile, bytes);
  const sumFile = `${logFile}.sha256`;
  // sha256sum's own format, so `sha256sum -c` checks the published pair.
  writeAtomic(sumFile, `${hash.slice(2)}  ${basename(logFile)}\n`);
  const files = [logFile, sumFile];
  if (pick && cfg.picks) {
    mkdirSync(cfg.picks.planDir, { recursive: true });
    const planFile = join(cfg.picks.planDir, `${pick.date}.json`);
    writeAtomic(planFile, `${JSON.stringify(planFor(pick), null, 2)}\n`);
    files.push(planFile);
  }
  // Before the receipt: neither needs it, and a receipt whose wait fails is finished later from its record, a path
  // that never comes back here (the draft and the alert would be lost).
  const draftFile = join(cfg.outDir, `post-${date}.txt`);
  // The site checks the linked day in the reader's browser: the log, its receipt, every share and burn.
  writeAtomic(draftFile, postDraft(log.totals.keys, cfg.puzzle, `${cfg.siteUrl}/?log=${date}#verify`, pick));
  files.push(draftFile);
  if (withoutBox) await alert(dirname(cfg.holdFile), `day ${date}`, `day ${date} closed from the controller's copy of the ledger: the box could not be pulled and Texel shows its instance ended, so the lines it finished after the last pull are gone with its disk`, o.alerts);

  let receipt: ReceiptRecord | undefined;
  if (o.receipt !== false) {
    if (!cfg.contract) throw new Error('BOMBE_RECEIPTS is not set: no contract to post to (or pass --no-receipt)');
    receipt = await postReceipt({
      rpcUrl: cfg.rpcUrl,
      chainId: cfg.chainId,
      contract: cfg.contract,
      day,
      logHash: hash,
      keysChecked: log.totals.keys,
      shares: log.totals.shares,
      holdFile: cfg.holdFile,
      recordFile: join(cfg.outDir, `receipt-${date}.json`),
      agentKey: o.agentKey,
    });
    files.push(join(cfg.outDir, `receipt-${date}.json`));
  }
  return { held: false, day, files, logHash: hash, receipt };
}

async function main(argv: string[]): Promise<number> {
  const i = argv.indexOf('--day');
  const day = i >= 0 ? dateDay(argv[i + 1] ?? '') : undefined;
  const r = await runDay(configFromEnv(), { day, pull: !argv.includes('--no-pull'), receipt: !argv.includes('--no-receipt') });
  // The site's status, held or not: its refresh at the close must look the same either way.
  try {
    const { publishStatus, statusConfigFromEnv } = await import('./status/status.ts');
    await publishStatus(statusConfigFromEnv());
  } catch (e) {
    console.error(`daily: status not refreshed: ${(e as Error).message}`);
  }
  if (r.held) {
    console.log('HOLD is set: nothing built, nothing posted.');
    return 0;
  }
  if (!r.logHash) {
    console.log(`day ${dayDate(r.day)}: the search had not started, nothing closed`);
    return 0;
  }
  console.log(`day ${dayDate(r.day)}: log sha256 ${r.logHash!.slice(2)}`);
  if (r.receipt) console.log(`receipt ${r.receipt.status}: tx ${r.receipt.tx ?? '(already on chain)'}`);
  for (const f of r.files) console.log(`  ${f}`);
  return 0;
}

if (import.meta.main) {
  main(process.argv.slice(2)).then(
    (code) => (process.exitCode = code),
    (e) => {
      console.error(`daily: ${redact(e, process.env.BOMBE_AGENT_KEY).message}`);
      process.exitCode = 1;
    },
  );
}
