// SPDX-License-Identifier: AGPL-3.0-only
// $BOMBE's 24-hour trading volume in USD, from DexScreener (every pair of the token on Robinhood
// Chain) and GeckoTerminal (network `robinhood`). Both are untrusted: shapes, ranges and the
// token address are checked, and the boost only starts when what answered agrees (fail closed).

import { redact } from '../runner.ts';

export const DEXSCREENER = 'https://api.dexscreener.com';
export const GECKOTERMINAL = 'https://api.geckoterminal.com/api/v2';
export const THRESHOLD_USD = 10_000;
/** Two sources that differ by more than this share of the larger one disagree. They count
 * volume differently (pairs vs pools); on a live Robinhood Chain token they agreed within 1%. */
export const AGREE = 0.2;
// No token on Robinhood Chain trades anywhere near this in a day; a reading above it is a bug or a lie.
const MAX_USD = 1e11;
const MAX_BYTES = 2 * 1024 * 1024;

export type Source = 'dexscreener' | 'geckoterminal';
export interface Reading {
  source: Source;
  unix: number;
  usd: number | null;
  error?: string;
}

export interface VolumeOptions {
  fetch?: typeof fetch;
  dexscreener?: string;
  geckoterminal?: string;
  now?: () => number;
}

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

async function getJson(f: typeof fetch, url: string): Promise<unknown> {
  const res = await f(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(15_000) });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  if (text.length > MAX_BYTES) throw new Error('reply too large');
  return JSON.parse(text);
}

const usdOf = (v: unknown): number => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^[0-9]+(\.[0-9]+)?$/.test(v) ? Number(v) : NaN;
  if (!Number.isFinite(n) || n < 0 || n > MAX_USD) throw new Error(`volume ${JSON.stringify(v)} is not a USD amount`);
  return n;
};

/** Sum of h24 over every pair on Robinhood Chain with the token on either side. */
export async function dexScreener(token: string, o: VolumeOptions = {}): Promise<number> {
  const body = (await getJson(o.fetch ?? fetch, `${o.dexscreener ?? DEXSCREENER}/latest/dex/tokens/${token}`)) as { pairs?: unknown };
  if (!body || typeof body !== 'object' || !('pairs' in body)) throw new Error('no pairs field');
  if (body.pairs !== null && !Array.isArray(body.pairs)) throw new Error('pairs is not a list');
  const t = token.toLowerCase();
  const mine = ((body.pairs ?? []) as Record<string, any>[]).filter(
    (p) => p?.chainId === 'robinhood' && [p.baseToken?.address, p.quoteToken?.address].some((a) => typeof a === 'string' && a.toLowerCase() === t),
  );
  if (!mine.length) throw new Error('no pair of the token on robinhood');
  return usdOf(mine.reduce((s, p) => s + usdOf(p.volume?.h24), 0));
}

/** The token's own h24 volume across its pools. */
export async function geckoTerminal(token: string, o: VolumeOptions = {}): Promise<number> {
  const body = (await getJson(o.fetch ?? fetch, `${o.geckoterminal ?? GECKOTERMINAL}/networks/robinhood/tokens/${token}`)) as Record<string, any>;
  const d = body?.data;
  const t = token.toLowerCase();
  if (d?.type !== 'token' || d.id !== `robinhood_${t}` || String(d.attributes?.address).toLowerCase() !== t) throw new Error('not this token on robinhood');
  return usdOf(d.attributes?.volume_usd?.h24);
}

/** Both sources, every time: each answer (or its failure) is a reading for the day log. */
export async function readVolume(token: string, o: VolumeOptions = {}): Promise<Reading[]> {
  if (!ADDRESS.test(token)) throw new Error('the token address is not an address');
  const now = o.now ?? (() => Math.floor(Date.now() / 1000));
  const one = async (source: Source, f: () => Promise<number>): Promise<Reading> => {
    try {
      return { source, unix: now(), usd: await f() };
    } catch (e) {
      return { source, unix: now(), usd: null, error: redact(String((e as Error).message)).slice(0, 200) };
    }
  };
  return Promise.all([one('dexscreener', () => dexScreener(token, o)), one('geckoterminal', () => geckoTerminal(token, o))]);
}

export interface Verdict {
  boost: boolean;
  /** The reading the verdict rests on: the lower of two that agree. */
  reading: Reading | null;
  /** Why no boost, when it is not simply the volume. */
  refusal: string | null;
}

/** Strictly above the line, on every source that answered; one source is the other's fallback. */
export function decide(readings: Reading[], threshold = THRESHOLD_USD, agree = AGREE): Verdict {
  const ok = readings.filter((r) => r.usd !== null);
  if (!ok.length) return { boost: false, reading: null, refusal: 'no volume source answered' };
  const lo = ok.reduce((a, b) => (b.usd! < a.usd! ? b : a));
  const hi = Math.max(...ok.map((r) => r.usd!));
  if (hi - lo.usd! > agree * hi) {
    // Both below the line is no boost either way, so only a disagreement that matters is one.
    const refusal = hi > threshold ? `the sources disagree (${ok.map((r) => `${r.source} $${Math.round(r.usd!)}`).join(', ')})` : null;
    return { boost: false, reading: null, refusal };
  }
  return { boost: lo.usd! > threshold, reading: lo, refusal: null };
}
