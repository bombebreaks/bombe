// SPDX-License-Identifier: AGPL-3.0-only
//
// Client for Texel's API (https://texel.run/api/v1): the GPU host Bombe rents from. The shapes
// are the ones Texel answered on 29 Nov 2026; test/fixtures/texel/ holds sanitized copies. A
// wallet runs one instance at a time. An instance ends when it is terminated, when the wallet's
// credits run out (Texel warns 10 minutes ahead) or when the key that rented it reaches its daily
// spend cap, and its 50 GB disk goes with it, which is why the controller pulls the ledger every
// few minutes.
//
// The key comes from TEXEL_KEY and goes only into the Authorization header: never into an error,
// a log line or a file. An instance's Jupyter token opens a shell on the box, so it is kept out
// of all three as well.

import { createHash } from 'node:crypto';
import { redact } from './runner.ts';

export const TEXEL_API = 'https://texel.run/api/v1';

export class TexelError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'TexelError';
    this.status = status;
  }
}

/** What POST /instances rents: a GPU id of GET /gpus, or the cheapest GPU free now with at least
 * that much memory. */
export type RentSpec = { gpu: string } | { minVramGb: number };

/** Amounts in micros are millionths of a credit. */
export interface Instance {
  id: string;
  gpu: string;
  status: 'starting' | 'running' | 'ended';
  createdAt: string;
  runningAt: string | null;
  endedAt: string | null;
  endReason: string | null;
  rateMicrosPerHour: number;
  creditsMicros: number;
  paidSeconds: number;
  diskGb: number;
  ssh: { user: string; host: string; port: number } | null;
  /** The client makes `token` non-enumerable, so JSON.stringify, console.log and spreads leave
   * it out. Nothing here reads it: the box is reached over SSH only. */
  jupyter: { port: number; token: string } | null;
}

export interface SshKey {
  id: string;
  name: string;
  type: string;
  fingerprint: string;
  createdAt: string;
}

/** GET /gpus: the ids open to rent now, and every GPU's rate. */
export interface Gpus {
  open: string[];
  data: { id: string; name: string; vramGb: number; rateCreditsPerHour: number }[];
}

/** GET /credits. Only the balance is read here. */
export interface Credits {
  balanceMicros: number;
  [field: string]: unknown;
}

export interface SshEndpoint {
  host: string;
  port: number;
  user: string;
}

export interface TexelOptions {
  key?: string;
  base?: string;
  fetch?: typeof fetch;
  /** Retries for a GET that met a 502, 503, 504 or no answer. Nothing else is retried: a 429 is
   * the key's daily spend cap, spent until 00:00 UTC, and a retried write could rent twice. */
  retries?: number;
  retryBaseMs?: number;
}

// What a status means for a rental, put before Texel's own words.
const MEANING: Record<number, string> = {
  402: 'too few credits: a rental needs credits for at least 10 minutes',
  429: "this key's daily spend cap is spent until 00:00 UTC; retrying before then is useless",
};

// Hidden rather than dropped, so an instance keeps the shape Texel sent.
const hideToken = <T>(v: T): T => {
  const j = (v as { jupyter?: unknown } | null)?.jupyter;
  if (j && typeof j === 'object') Object.defineProperty(j, 'token', { enumerable: false });
  return v;
};

/** Texel's refusal is {"error": {"message"}}. Only that message is quoted: any other part of a
 * body could carry an instance and its token. */
function refusal(status: number, text: string): string {
  let said = '';
  try {
    const m = JSON.parse(text)?.error?.message;
    if (typeof m === 'string') said = m.slice(0, 300);
  } catch {}
  return [MEANING[status], said && `(Texel: ${said})`].filter(Boolean).join(' ') || '(no message)';
}

export function texel(o: TexelOptions = {}) {
  const key = o.key ?? process.env.TEXEL_KEY;
  if (!key) throw new Error('TEXEL_KEY is not set');
  const base = (o.base ?? TEXEL_API).replace(/\/$/, '');
  const doFetch = o.fetch ?? fetch;
  const retries = o.retries ?? 3;
  const retryBaseMs = o.retryBaseMs ?? 500;
  const id = (v: string) => encodeURIComponent(v);
  const scrub = (s: string) => redact(s.split(key).join('[redacted]'));
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  async function call<T>(method: 'GET' | 'POST' | 'DELETE', path: string, body?: unknown): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await doFetch(base + path, {
          method,
          headers: {
            authorization: `Bearer ${key}`,
            accept: 'application/json',
            ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(30_000),
        });
      } catch (e) {
        if (method === 'GET' && attempt < retries) {
          await sleep(retryBaseMs * 2 ** attempt);
          continue;
        }
        throw new TexelError(scrub(`texel ${method} ${path}: ${(e as Error).message}`), 0);
      }
      const text = await res.text();
      if (res.ok) {
        try {
          return (text ? JSON.parse(text) : null) as T;
        } catch {
          // Not quoted: a body cut off mid-instance would carry its Jupyter token.
          throw new TexelError(`texel ${method} ${path}: ${res.status}, not JSON`, res.status);
        }
      }
      // 502 and 504 come from a proxy in front of Texel and say nothing about the request itself.
      if (method === 'GET' && [502, 503, 504].includes(res.status) && attempt < retries) {
        const after = Number(res.headers.get('retry-after'));
        await sleep(Number.isFinite(after) && after > 0 ? Math.min(after, 30) * 1000 : retryBaseMs * 2 ** attempt);
        continue;
      }
      throw new TexelError(scrub(`texel ${method} ${path}: ${res.status} ${refusal(res.status, text)}`), res.status);
    }
  }

  // Lists come as {"data": [...]}.
  async function list<T>(path: string): Promise<T[]> {
    const r = await call<{ data?: unknown } | null>('GET', path);
    if (!Array.isArray(r?.data)) throw new TexelError(`texel GET ${path}: no data list`, 200);
    return r.data as T[];
  }

  return {
    credits: () => call<Credits>('GET', '/credits'),
    gpus: () => call<Gpus>('GET', '/gpus'),
    instances: async () => (await list<Instance>('/instances')).map(hideToken),
    instance: async (instanceId: string) => hideToken(await call<Instance>('GET', `/instances/${id(instanceId)}`)),
    // Built field by field, so nothing but Texel's two fields is ever sent.
    createInstance: async (spec: RentSpec) =>
      hideToken(await call<Instance>('POST', '/instances', 'gpu' in spec ? { gpu: spec.gpu } : { minVramGb: spec.minVramGb })),
    terminate: async (instanceId: string) => hideToken(await call<unknown>('POST', `/instances/${id(instanceId)}/terminate`)),
    sshKeys: () => list<SshKey>('/ssh-keys'),
    addSshKey: (k: { name: string; publicKey: string }) => call<SshKey>('POST', '/ssh-keys', { name: k.name, publicKey: k.publicKey }),
    deleteSshKey: (keyId: string) => call<unknown>('DELETE', `/ssh-keys/${id(keyId)}`),
  };
}

export type Texel = ReturnType<typeof texel>;

/** Where to SSH into an instance, or null while it has no endpoint yet. These values go onto an
 * ssh command line, where a user such as "-oProxyCommand=..." would run a command on this
 * machine, so anything but a plain user, host and port is refused. */
export function sshEndpoint(i: Instance): SshEndpoint | null {
  if (!i.ssh) return null;
  const { user, host, port } = i.ssh;
  const plain = typeof user === 'string' && /^[a-z_][a-z0-9_.-]{0,31}$/i.test(user)
    && typeof host === 'string' && /^[a-z0-9][a-z0-9.:-]{0,252}$/i.test(host)
    && Number.isInteger(port) && port > 0 && port < 65536;
  if (!plain) throw new Error(`instance ${i.id}: its ssh endpoint is not a plain user, host and port`);
  return { host, port, user };
}

/** Polls an instance until it runs with an SSH endpoint. "ended" is final, so it fails at once
 * with Texel's endReason; "starting" keeps polling. */
export async function waitForSsh(t: Texel, instanceId: string, o: { timeoutMs?: number; pollMs?: number } = {}): Promise<SshEndpoint> {
  const timeoutMs = o.timeoutMs ?? 15 * 60_000;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const i = await t.instance(instanceId);
    if (i.status === 'ended') throw new Error(`instance ${instanceId} ended: ${redact(String(i.endReason ?? 'no reason given')).slice(0, 200)}`);
    const e = i.status === 'running' ? sshEndpoint(i) : null;
    if (e) return e;
    if (Date.now() > deadline) throw new Error(`instance ${instanceId} has no SSH endpoint after ${timeoutMs / 1000} s (status ${String(i.status).slice(0, 20)})`);
    await new Promise((r) => setTimeout(r, o.pollMs ?? 10_000));
  }
}

// One line of an OpenSSH .pub file. Anything else, a private key above all, never leaves.
const PUBLIC_KEY = /^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(256|384|521)) [A-Za-z0-9+/]+={0,2}( [^\r\n]*)?$/;

/** OpenSSH's SHA256 fingerprint of a public key line, as `ssh-keygen -l` and Texel print it. */
export function fingerprint(publicKey: string): string {
  const line = publicKey.trim();
  if (!PUBLIC_KEY.test(line)) throw new Error('not one OpenSSH public key line');
  const blob = Buffer.from(line.split(' ')[1], 'base64');
  return `SHA256:${createHash('sha256').update(blob).digest('base64').replace(/=+$/, '')}`;
}

/** An instance takes every SSH key its wallet has when it is rented, so the box key goes onto the
 * wallet first, once: a key already there (same fingerprint) is not added again. The key's
 * comment stays here, since ssh-keygen fills it with this machine's user and host name. */
export async function ensureSshKey(t: Texel, publicKey: string, name = 'bombe-gpu'): Promise<void> {
  const fp = fingerprint(publicKey);
  if ((await t.sshKeys()).some((k) => k.fingerprint === fp)) return;
  await t.addSshKey({ name, publicKey: publicKey.trim().split(' ').slice(0, 2).join(' ') });
}

/** A key's daily spend cap in credits, as the controller's config carries it. */
export interface DailyCap {
  /** Null when none is configured. */
  credits: number | null;
  /** The variable that sets it (TEXEL_DAILY_CAP, TEXEL_DAILY_CAP_BOOST), named in refusals. */
  env: string;
}

/** `value` is the variable `name` as set (unset or blank: no cap). */
export function dailyCap(value: string | null | undefined, name: string): DailyCap {
  const v = value?.trim();
  if (!v) return { credits: null, env: name };
  if (!/^[0-9]+(\.[0-9]+)?$/.test(v) || Number(v) <= 0) throw new Error(`${name} is not a number of credits`);
  return { credits: Number(v), env: name };
}

/** Why a rental meant to run around the clock must not start at this rate on this key, or null.
 * Texel ends a rental once its key's daily spend cap is spent, so a day of the GPU must fit in the
 * cap with an hour to spare: Texel prepays by the minute, so a chunk crosses 00:00 UTC and a
 * fresh box pays its first minute on the day the box before it ended. */
export function capRefusal(cap: DailyCap, rateMicrosPerHour: number): string | null {
  if (cap.credits === null) {
    return `no daily spend cap is configured for this key: set ${cap.env} to its cap in credits a day (Texel ends a rental once the cap is spent)`;
  }
  if (!Number.isSafeInteger(rateMicrosPerHour) || rateMicrosPerHour <= 0) return "the GPU's rate is not known";
  // In micros, so that 25 x 0.89 compares exactly.
  const need = 25 * rateMicrosPerHour;
  if (need <= Math.round(cap.credits * 1e6)) return null;
  return `a day at ${rateMicrosPerHour / 1e6} credits an hour needs a daily spend cap of ${need / 1e6} (24 hours and one to spare), above the ${cap.credits} of ${cap.env}: Texel would end the rental early`;
}

/** A GPU's rate from GET /gpus, in micros an hour. */
export async function gpuRate(t: Texel, gpu: string): Promise<number> {
  const g = (await t.gpus())?.data?.find((x) => x.id === gpu);
  if (!g) throw new Error(`${gpu} is not a GPU of GET /gpus`);
  return Math.round(g.rateCreditsPerHour * 1e6);
}

export interface Rented {
  instance: Instance;
  adopted: boolean;
}

/** The wallet's instance that runs or is starting, if any. With `since` (unix seconds), only one
 * created at or after it, by Texel's clock. */
export async function liveInstance(t: Texel, since?: number): Promise<Instance | undefined> {
  return (await t.instances()).find((i) => (i.status === 'running' || i.status === 'starting')
    && (since === undefined || Date.parse(i.createdAt) >= since * 1000));
}

/** The instance for a rental meant to run around the clock. A wallet runs one instance at a time,
 * so one that is already running or starting is adopted instead of renting again: the list shows
 * it first, a 409 reveals one that landed in between, or a rent whose answer never came (no
 * answer, or a 5xx a proxy may send after Texel rented) made it. With `since`, only an instance
 * created at or after it is adopted, so one that someone else rented on the wallet is never taken.
 * Whatever comes back is held to the cap at its own rate; a fresh one that fails it is ended. */
export async function rentOrAdopt(t: Texel, o: { gpu: string; cap: DailyCap; publicKey: string; since?: number }): Promise<Rented> {
  const adopt = (i: Instance): Rented => {
    const why = capRefusal(o.cap, i.rateMicrosPerHour);
    if (why) throw new Error(`the wallet already runs ${i.id}: ${why}`);
    return { instance: i, adopted: true };
  };
  const running = await liveInstance(t, o.since);
  if (running) return adopt(running);
  const why = capRefusal(o.cap, await gpuRate(t, o.gpu));
  if (why) throw new Error(why);
  await ensureSshKey(t, o.publicKey);
  let i: Instance;
  try {
    i = await t.createInstance({ gpu: o.gpu });
  } catch (e) {
    const unsure = e instanceof TexelError && (e.status === 409 || e.status === 0 || e.status >= 500);
    const now = unsure ? await liveInstance(t, o.since).catch(() => undefined) : undefined;
    if (!now) throw e;
    return adopt(now);
  }
  const over = capRefusal(o.cap, i.rateMicrosPerHour);
  if (over) {
    const ended = await t.terminate(i.id).then(() => 'it was ended', () => 'ending it failed, so end it by hand');
    throw new Error(`rented ${i.id}, but ${over}; ${ended}`);
  }
  return { instance: i, adopted: false };
}
