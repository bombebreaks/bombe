// SPDX-License-Identifier: AGPL-3.0-only
// The keeper: the main box comes back by itself. Every 5 minutes from cron, right after the pull,
// which copies a HOLD on the box back here first:
//
//   node src/provision.ts pull; node src/keeper.ts tick
//
// - Under HOLD it rents, ends and brings up nothing: a found key may be on the box's disk, and only
//   the owner clears it. It still reads the credits: Texel ends the box, disk and all, when they
//   run out.
// - A main instance that Texel shows starting or running is never ended, replaced or brought up
//   again, whether it answers or not: it may hold a find. The keeper points state/main-box.json at
//   it, and tells the owner when no heartbeat has come from it for 30 minutes and when the
//   wallet's credits fall under two days of it.
// - With none live, and the instance state/main-box.json names ended (terminated, out of credits,
//   or its key's daily cap spent), it rents the first GPU of BOMBE_GPUS that has a card free and
//   whose 25 hours both the key's cap and the credits cover. It adopts only what its own rent made
//   (an answer that was lost), never renting twice. It brings it up as `provision.ts up` does:
//   gpu-check before any search, the latest kept kernel, and the controller's ledger, so the search
//   goes on after its last line. Then it points state/main-box.json at it, which the pull,
//   daily.ts, the experiment and the boost follow. A bring-up that fails ends that one instance,
//   unless a HOLD came up, the engine ran on it and it can no longer be read, or it was adopted
//   (the keeper cannot be sure it made it); the next rent waits longer after each failure in a row.
// - A box brought up by hand that no live instance of the wallet backs (state/main-box.json with
//   no instance) is the owner's: the keeper rents and follows nothing beside it.
// - It tells the owner (alerts.ts) what it did and what it could not do.

import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { alert } from './alerts.ts';
import type { AlertOptions } from './alerts.ts';
import { CLOCK_SLACK_SECONDS, boostPaths, creditBalance, instanceGone, mainQueue } from './boost/boost.ts';
import { withLock } from './boost/leases.ts';
import { DAY_SECONDS, parseLedger } from './daylog.ts';
import { ENGINE_DIR, forgetHostKey, kernelNote, keptFile, provision, pull, readMainBox, setMainBox, writeAtomic } from './provision.ts';
import { exec, isHeld, redact } from './runner.ts';
import type { Exec } from './runner.ts';
import { TexelError, capRefusal, dailyCap, gpuRate, liveInstance, rentOrAdopt, sshEndpoint, texel, waitForSsh } from './texel.ts';
import type { DailyCap, Instance, Rented, SshEndpoint, Texel } from './texel.ts';

const AGENT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
/** No heartbeat for this long from a box Texel shows live, and the owner hears of it. */
export const SILENT_SECONDS = 30 * 60;
// A tick's worst case (Texel's calls with their retries, the SSH wait, every step's timeout and
// the last read) is about 3 hours: an older lock is taken over even if its pid runs (a restart can
// hand the pid to another process). A lock whose process is gone is taken over at once.
const LOCK_STALE_MS = 4 * 3600_000;
/** The longest wait after bring-ups that failed in a row: 5 minutes, doubling up to 2 hours. */
const BACKOFF_MAX_SECONDS = 2 * 3600;
/** The longest wait while no listed GPU has a free card: 5 minutes, then 10, then every 20. */
const FULL_MAX_SECONDS = 20 * 60;

export interface KeeperConfig {
  puzzle: number;
  seed: string;
  stateDir: string;
  /** Rented in this order; the first is the card the site quotes. */
  gpus: string[];
  /** TEXEL_DAILY_CAP as set: read only when a rent is due. */
  dailyCap: string | null;
  sshKey: string;
  engineDir: string;
}

export function keeperConfigFromEnv(env: NodeJS.ProcessEnv = process.env): KeeperConfig {
  // A pinned host would keep daily.ts, the experiment and the boost on the box that is gone.
  if (env.BOMBE_GPU_HOST) throw new Error('BOMBE_GPU_HOST pins the main box: unset it, so that a replacement is followed through state/main-box.json');
  const gpus = (env.BOMBE_GPUS ?? 'rtx-5090').split(',').map((g) => g.trim()).filter(Boolean);
  if (!gpus.length || !gpus.every((g) => /^[a-z0-9][a-z0-9-]{0,40}$/.test(g))) throw new Error('BOMBE_GPUS is not a list of GPU ids of GET /gpus, such as rtx-5090,rtx-4090,rtx-3090');
  return {
    puzzle: Number(env.BOMBE_PUZZLE ?? 71),
    seed: env.BOMBE_SEED ?? 'bombe-v1',
    stateDir: env.BOMBE_STATE_DIR ?? join(AGENT_DIR, 'state'),
    gpus,
    dailyCap: env.TEXEL_DAILY_CAP ?? null,
    sshKey: env.BOMBE_SSH_KEY ?? join(homedir(), '.ssh', 'bombe_gpu'),
    engineDir: ENGINE_DIR,
  };
}

export interface KeeperDeps {
  now: () => number;
  /** On the main wallet's key, TEXEL_KEY. */
  texel: () => Texel;
  waitForSsh: (t: Texel, id: string) => Promise<SshEndpoint>;
  /** SSH and the uploads of the bring-up. */
  exec: Exec;
  publicKey: () => string;
  alerts?: AlertOptions;
}

export function defaultDeps(cfg: KeeperConfig): KeeperDeps {
  return {
    now: () => Math.floor(Date.now() / 1000),
    texel: () => texel(),
    waitForSsh: (t, id) => waitForSsh(t, id),
    exec,
    publicKey: () => readFileSync(`${cfg.sshKey}.pub`, 'utf8'),
  };
}

export type KeeperResult = 'hold' | 'busy' | 'live' | 'replaced' | 'failed' | 'pinned' | 'error';

interface Ctx {
  cfg: KeeperConfig;
  d: KeeperDeps;
  t: Texel;
  say: (kind: string, text: string) => Promise<void>;
  /** True, with its alert, while HOLD is set here: asked before every rent, bring-up and end. */
  held: () => Promise<boolean>;
}

// Head and tail: a failed step's message ends with the lines that say why.
const why = (e: unknown) => {
  const m = redact(e instanceof Error ? e.message : String(e));
  return m.length > 300 ? `${m.slice(0, 80)} ... ${m.slice(-220)}` : m;
};

/** state/keeper.json: what one tick leaves the next. */
interface KeeperState {
  /** Unix seconds, before a rent whose answer never came and that no list could show: the
   * instance created since then is the keeper's own, still to be brought up. */
  rent_since?: number;
  /** No rent before this (unix seconds), and why: the key's spent cap, or bring-ups that failed. */
  wait_until?: number;
  wait_why?: string;
  /** Bring-ups that failed in a row. */
  failures?: number;
  /** Ticks in a row on which every GPU asked had no free card. */
  full?: number;
}

function readState(stateDir: string): KeeperState {
  try {
    const v = JSON.parse(readFileSync(join(stateDir, 'keeper.json'), 'utf8'));
    return v && typeof v === 'object' ? v : {};
  } catch {
    return {};
  }
}

/** Fields set to undefined are dropped. */
const updateState = (stateDir: string, s: KeeperState) => writeAtomic(join(stateDir, 'keeper.json'), `${JSON.stringify({ ...readState(stateDir), ...s })}\n`);

export async function tick(cfg: KeeperConfig, d: KeeperDeps): Promise<KeeperResult> {
  const lock = join(cfg.stateDir, 'keeper.lock');
  try {
    return await withLock(lock, () => tickLocked(cfg, d), LOCK_STALE_MS);
  } catch (e) {
    // A bring-up takes about a quarter of an hour; the ticks that come meanwhile leave it alone.
    if ((e as Error).message === `${lock} is held by another run`) return 'busy';
    throw e;
  }
}

async function tickLocked(cfg: KeeperConfig, d: KeeperDeps): Promise<KeeperResult> {
  const say = (kind: string, text: string) => alert(cfg.stateDir, kind, text, { ...d.alerts, now: d.now() });
  const held = async () => {
    if (!isHeld(cfg.stateDir)) return false;
    await say('hold', 'HOLD is set (state/HOLD): the keeper rents, ends and brings up nothing until you clear it by hand.');
    return true;
  };
  if (await held()) {
    // Reads only. The find may be on the live box's disk, and Texel deletes it with the box when
    // the credits run out.
    try {
      const t = d.texel();
      const live = await liveInstance(t);
      if (live) await warnCredits(t, live, say, ' Under HOLD the find may be on its disk: top the wallet up now, and keep it funded until the sweep.');
    } catch {}
    return 'hold';
  }
  let t: Texel;
  let live: Instance | undefined;
  try {
    t = d.texel();
    live = await liveInstance(t);
  } catch (e) {
    await say('texel', `Texel's list of instances could not be read, so the keeper decided nothing: ${why(e)}`);
    return 'error';
  }
  const c: Ctx = { cfg, d, t, say, held };
  let at: SshEndpoint | null = null;
  try {
    at = live ? sshEndpoint(live) : null;
  } catch {}
  // A box brought up by hand (`up --host`, `up-main`) that no live instance of this wallet backs is
  // the owner's: nothing is rented beside it and the file stays on it. Once Texel shows an instance
  // at its endpoint, watch() writes that instance in.
  const box = readMainBox(cfg.stateDir);
  if (box && box.instance === null && !(at && at.host === box.host && at.port === box.port && at.user === box.user)) {
    await say('pinned', `state/main-box.json names ${box.user}@${box.host}:${box.port}, a box brought up by hand that is no live instance of the main wallet${live ? ` (Texel shows ${live.id} live elsewhere)` : ''}: the keeper rents and follows nothing while it is the main box. Take the keeper out of cron while the main box is not on this wallet.`);
    return 'pinned';
  }
  // The instance of a rent whose answer never came, and that no list could show then: the
  // keeper's own, and never brought up. The record is read once, and only within the hour.
  const since = readState(cfg.stateDir).rent_since;
  if (since !== undefined) updateState(cfg.stateDir, { rent_since: undefined });
  if (live && since !== undefined && d.now() - since < 3600 && Date.parse(live.createdAt) >= since * 1000) return replace(c, live);
  return live ? watch(c, live, at) : replace(c);
}

/** A live main instance: followed and watched, never touched. */
async function watch({ cfg, d, t, say }: Ctx, live: Instance, e: SshEndpoint | null): Promise<KeeperResult> {
  const now = d.now();
  // A box is up again (the keeper's or one by hand): a later outage starts its "no card free" waits over.
  if (readState(cfg.stateDir).full !== undefined) updateState(cfg.stateDir, { full: undefined });
  // Texel's endpoint is the truth: a box rented or brought up by hand is followed too.
  if (e) setMainBox(cfg.stateDir, { instance: live.id, gpu: live.gpu, ...e }, now);
  // The pull keeps state/heartbeat.json fresh while the runner beats; a box that does not answer,
  // or answers with no runner, leaves it stale. A box Texel started lately gets its 30 minutes.
  const started = Date.parse(live.runningAt ?? live.createdAt) / 1000;
  const seen = Math.max(heartbeatUnix(cfg.stateDir) ?? 0, Number.isFinite(started) ? started : 0);
  if (now - seen >= SILENT_SECONDS) {
    await say(`unreachable ${live.id}`, `Texel shows ${live.id} (${live.gpu}) ${live.status}, but no heartbeat has come from it for ${Math.floor((now - seen) / 60)} minutes. The keeper never ends a live box (it may hold a find): look at it, and if it is broken end it by hand; the keeper then rents a new one.`);
  }
  await warnCredits(t, live, say, '');
  return 'live';
}

/** Texel ends the box, and its disk with it, when the wallet's credits run out. */
async function warnCredits(t: Texel, live: Instance, say: Ctx['say'], more: string): Promise<void> {
  let credits: number | null = null;
  try {
    credits = creditBalance(await t.credits());
  } catch {}
  if (credits !== null && Math.round(credits * 1e6) < 48 * live.rateMicrosPerHour) {
    await say('credits', `${credits} credits left on the main wallet: under two days of ${live.gpu} at ${live.rateMicrosPerHour / 1e6} an hour. Texel ends the box when they run out.${more}`);
  }
}

/** No main instance is live: rent one, in the order of BOMBE_GPUS, and bring it up. `own` is the
 * instance an earlier tick's rent made with no answer: it is brought up, nothing is rented. */
async function replace(c: Ctx, own?: Instance): Promise<KeeperResult> {
  const { cfg, d, t, held } = c;
  // One outage's alerts share a kind (the box that is gone): a rent that keeps failing rings once
  // every 6 hours, and the next outage is told at once.
  const gone = readMainBox(cfg.stateDir)?.instance;
  const fail = async (kind: string, text: string): Promise<KeeperResult> => {
    await c.say(gone ? `${kind} ${gone}` : kind, text);
    return 'failed';
  };
  // The search goes on after the controller's last ledger line: never from step 0, never in
  // another order.
  let top = -1;
  let unread = '';
  try {
    for (const l of parseLedger(readFileSync(join(cfg.stateDir, 'ledger.jsonl'), 'utf8'))) {
      if (l.puzzle === cfg.puzzle && l.seed === cfg.seed) top = Math.max(top, l.step);
    }
  } catch (e) {
    unread = ` (${why(e)})`;
  }
  if (top < 0) {
    return fail('rent', `no main box is live, and none is rented: state/ledger.jsonl holds no block of puzzle #${cfg.puzzle} with seed ${JSON.stringify(cfg.seed)} to go on after${unread}, and the keeper never starts the search from step 0. Bring the first box up by hand.`);
  }
  if (!own) {
    // Only once the box the file names is gone: a list that missed it never rents a second box.
    if (gone && !(await instanceGone(t, gone))) return fail('rent', `Texel lists no main instance live, but ${gone} (state/main-box.json) does not show as ended: nothing is rented beside it.`);
    const k = readState(cfg.stateDir);
    if (k.wait_until !== undefined && d.now() < k.wait_until) {
      return fail('rent', `no main box is live, and none is rented before ${new Date(k.wait_until * 1000).toISOString().slice(0, 16)} UTC: ${k.wait_why}.`);
    }
  }
  let kernel: string;
  let cap: DailyCap | null = null;
  let credits: number | null = null;
  let leaseQueue: string | undefined;
  try {
    // A kept kernel that cannot be laid over would fail every bring-up: refused before a rent.
    kernel = kernelNote(cfg.stateDir, cfg.engineDir);
    if (!own) {
      cap = dailyCap(cfg.dailyCap, 'TEXEL_DAILY_CAP');
      credits = creditBalance(await t.credits());
    }
    // Once leases are on, a box resuming alone could run steps of the boost box's leases: the new
    // box gets the main box's own, the dead box's unfinished ones first. Taken before the rent,
    // so a busy lease book costs no rental.
    if (existsSync(boostPaths(cfg.stateDir).book)) leaseQueue = `${JSON.stringify(await mainQueue(cfg, d.now()))}\n`;
  } catch (e) {
    return fail('rent', `no main box is live, and none is rented: ${why(e)}`);
  }
  if (own) return bringUp(c, own, true, { top, skipped: [], leaseQueue, kernel }, fail);
  if (credits === null) return fail('rent', "no main box is live, and none is rented: the main wallet's credits could not be read");
  // Texel's clock with a minute of slack: only an instance this tick's rents made is adopted (one
  // whose answer was lost), never one that was there before (the first list may have missed it).
  const since = d.now() - CLOCK_SLACK_SECONDS;
  updateState(cfg.stateDir, { rent_since: since });
  const skipped: string[] = [];
  let r: Rented | null = null;
  let failed = '';
  let unsure = false;
  let noCard = 0;
  for (const gpu of cfg.gpus) {
    let rate: number;
    try {
      rate = await gpuRate(t, gpu);
    } catch (e) {
      skipped.push(`${gpu}: ${why(e)}`);
      continue;
    }
    // A day and an hour to spare, in micros like the cap: Texel ends a box when either runs out.
    const no = capRefusal(cap!, rate) ?? (Math.round(credits * 1e6) < 25 * rate ? `${credits} credits are under the ${(25 * rate) / 1e6} that 24 hours and one to spare need` : null);
    if (no) {
      skipped.push(`${gpu}: ${no}`);
      continue;
    }
    if (await held()) return 'hold';
    try {
      r = await rentOrAdopt(t, { gpu, cap: cap!, publicKey: d.publicKey(), since });
      break;
    } catch (e) {
      // No answer, or a 5xx: Texel may have rented anyway.
      unsure ||= e instanceof TexelError && (e.status === 0 || e.status >= 500);
      // 503: no card of this GPU is free now, and nothing was charged; the next GPU may have one.
      if (e instanceof TexelError && e.status === 503) {
        skipped.push(`${gpu}: ${why(e)}`);
        noCard++;
        continue;
      }
      // 429: the key's cap is spent until 00:00 UTC, and Texel asks never to retry it in a loop.
      if (e instanceof TexelError && e.status === 429) {
        updateState(cfg.stateDir, { wait_until: (Math.floor(d.now() / DAY_SECONDS) + 1) * DAY_SECONDS, wait_why: "the key's daily spend cap is spent (Texel's 429); after raising the cap on texel.run, remove state/keeper.json to rent at once" });
      }
      failed = `renting ${gpu} failed: ${why(e)}`;
      break;
    }
  }
  if (!r && unsure) {
    // A rent with no answer may still have made an instance: one more list tells, or the next tick.
    try {
      const i = await liveInstance(t, since);
      if (i) r = { instance: i, adopted: true };
    } catch (e) {
      return fail('rent', `no main box is live, and ${failed || 'no GPU could be rented'}; whether Texel rented anyway could not be read (${why(e)}), so the next tick looks again.`);
    }
  }
  updateState(cfg.stateDir, { rent_since: undefined });
  if (!r && !failed && noCard > 0) {
    // Every GPU asked had no free card. Nothing was charged, but each ask leaves an ended record on
    // the wallet: ask less often while it lasts, never three asks every 5 minutes all day.
    const full = (readState(cfg.stateDir).full ?? 0) + 1;
    const wait = Math.min(300 * 2 ** (full - 1), FULL_MAX_SECONDS);
    // From about when the tick began, less a minute: cron starts the next tick 5 minutes after this one
    // started, and the rents above took some of that, so a wait from now would skip a tick each time.
    updateState(cfg.stateDir, { full, wait_until: d.now() + wait - CLOCK_SLACK_SECONDS, wait_why: `no GPU asked had a free card, ${full} time${full > 1 ? 's' : ''} in a row` });
  }
  if (!r) return fail('rent', `no main box is live, and ${failed || `no GPU could be rented: ${skipped.join('; ')}`}`);
  if (readState(cfg.stateDir).full !== undefined) updateState(cfg.stateDir, { full: undefined, wait_until: undefined, wait_why: undefined });
  const inst = r.instance;
  // The credits rule again, at the rate the instance bills (rentOrAdopt holds that to the cap).
  if (!r.adopted && Math.round(credits * 1e6) < 25 * inst.rateMicrosPerHour) {
    const ended = await t.terminate(inst.id).then(() => 'it was ended', () => 'ending it failed, so end it by hand');
    return fail('rent', `no main box is live: ${inst.id} bills ${inst.rateMicrosPerHour / 1e6} an hour, and ${credits} credits are under the ${(25 * inst.rateMicrosPerHour) / 1e6} that 24 hours and one to spare need; ${ended}.`);
  }
  return bringUp(c, inst, r.adopted, { top, skipped, leaseQueue, kernel }, fail);
}

async function bringUp(
  c: Ctx,
  inst: Instance,
  adopted: boolean,
  { top, skipped, leaseQueue, kernel }: { top: number; skipped: string[]; leaseQueue?: string; kernel: string },
  fail: (kind: string, text: string) => Promise<KeeperResult>,
): Promise<KeeperResult> {
  const { cfg, d, t, held } = c;
  const name = `${inst.id} (${inst.gpu})`;
  const follow = (e: SshEndpoint) => setMainBox(cfg.stateDir, { instance: inst.id, gpu: inst.gpu, ...e }, d.now());
  let e: SshEndpoint | null = null;
  // One it adopted (it cannot be sure it made it) may have run the engine already.
  let engineRan = adopted;
  try {
    e = await d.waitForSsh(t, inst.id);
    if (await held()) {
      await fail('bring-up', `HOLD came up while ${name} started: nothing was put on it, and under HOLD the keeper ends nothing, so it bills until you end it by hand.`);
      return 'hold';
    }
    await forgetHostKey(e, d.exec);
    await provision(
      { target: { ...e, key: cfg.sshKey }, seed: cfg.seed, puzzle: cfg.puzzle, ledger: join(cfg.stateDir, 'ledger.jsonl'), kept: keptFile(cfg.stateDir), leaseQueue, engineDir: cfg.engineDir },
      {
        exec: d.exec,
        stateDir: cfg.stateDir,
        log: (l) => {
          // Before every step: a HOLD that lands meanwhile (the boost's sync, or the owner) stops it.
          if (isHeld(cfg.stateDir)) throw new Error('HOLD came up during the bring-up');
          console.log(`keeper: ${l}`);
          if (l === '== build and gpu-check') engineRan = true;
        },
      },
    );
  } catch (err) {
    const failed = why(err);
    // The whole reason goes to the cron log; the alert keeps its head and tail.
    console.error(`keeper: ${name} did not come up: ${redact(err instanceof Error ? err.message : String(err))}`);
    // From gpu-check on, the engine has run on that box: one more read must show no find on it
    // before it is ended, and a box that cannot be read is left up.
    if (engineRan && e && !isHeld(cfg.stateDir)) {
      try {
        await pull({ ...e, key: cfg.sshKey }, cfg.stateDir, { exec: d.exec });
      } catch (pe) {
        follow(e);
        return fail('bring-up', `${name} failed to come up (${failed})${adopted ? '' : ' after the engine ran on it'}, and it cannot be read now (${why(pe)}). It is left up, since it may hold a find: look at it, then end it by hand.`);
      }
    }
    // A find during gpu-check's bench, or seen by that last read: the key is on that disk, so the
    // box stays, as the main box.
    if (isHeld(cfg.stateDir)) {
      if (e) follow(e);
      await held();
      return 'hold';
    }
    if (adopted) {
      if (e) follow(e);
      return fail('bring-up', `${name} failed to come up (${failed}). It was adopted (a rent whose answer was lost, or one by hand racing the keeper's), so the keeper cannot be sure it never searched and never ends it: look at it, then end it by hand.`);
    }
    const ended = await t.terminate(inst.id).then(() => 'ended it', () => 'could not end it, so end it by hand');
    // Each failure in a row doubles the wait before the next rent, so a bring-up that keeps
    // failing cannot spend the day's cap.
    const failures = (readState(cfg.stateDir).failures ?? 0) + 1;
    const wait = Math.min(300 * 2 ** (failures - 1), BACKOFF_MAX_SECONDS);
    updateState(cfg.stateDir, { failures, wait_until: d.now() + wait, wait_why: `${failures} bring-up${failures > 1 ? 's' : ''} in a row failed` });
    return fail('bring-up', `${name} failed to come up, and the keeper ${ended}: ${failed}. It was to start on ${kernel}; the next rent is in ${wait / 60} minutes.`);
  }
  follow(e!);
  updateState(cfg.stateDir, { failures: undefined, full: undefined, wait_until: undefined, wait_why: undefined });
  const first = cfg.gpus[0];
  const fallback = inst.gpu === first ? '' : `, a fallback (${skipped.join('; ') || `${first} was not rented`}; the site quotes the ${first})`;
  await c.say(`replaced ${inst.id}`, `the main box is back: ${name}${fallback}, at ${e!.host}:${e!.port}, on ${kernel}, ${leaseQueue ? 'on its step leases' : `going on after step ${top}`}.`);
  return 'replaced';
}

function heartbeatUnix(stateDir: string): number | null {
  try {
    const u = JSON.parse(readFileSync(join(stateDir, 'heartbeat.json'), 'utf8'))?.unix;
    return Number.isSafeInteger(u) ? u : null;
  } catch {
    return null;
  }
}

if (import.meta.main) {
  try {
    if (process.argv[2] !== 'tick') throw new Error('usage: keeper.ts tick');
    const cfg = keeperConfigFromEnv();
    console.log(`keeper: ${await tick(cfg, defaultDeps(cfg))}`);
  } catch (e) {
    console.error(`keeper: ${redact(e instanceof Error ? e.message : String(e))}`);
    process.exitCode = 1;
  }
}
