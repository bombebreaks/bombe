// SPDX-License-Identifier: AGPL-3.0-only
// Reads from public Esplora APIs, the first that answers. Every reply is untrusted: callers check
// the shape of what comes back, and raw blocks are checked against their own hash and proof of work.

export const PROVIDERS = ['https://blockstream.info/api', 'https://mempool.space/api'];

export interface EsploraOptions {
  bases?: string[];
  timeoutMs?: number;
  /** Rounds over all providers before giving up; the wait doubles between rounds. */
  rounds?: number;
  waitMs?: number;
  maxBytes?: number;
  fetch?: typeof globalThis.fetch;
  sleep?: (ms: number) => Promise<void>;
}

export interface Esplora {
  bytes(path: string): Promise<Buffer>;
  text(path: string): Promise<string>;
  json(path: string): Promise<unknown>;
  hash(path: string): Promise<string>;
  /** Requests made so far, for rate accounting. */
  calls: number;
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export function esplora(o: EsploraOptions = {}): Esplora {
  const bases = o.bases ?? PROVIDERS;
  const doFetch = o.fetch ?? globalThis.fetch;
  const wait = o.sleep ?? sleep;
  // A block is at most 4 MB of weight; 8 MB leaves room and stops a hostile endless reply.
  const maxBytes = o.maxBytes ?? 8 << 20;
  const api: Esplora = {
    calls: 0,
    async bytes(path: string): Promise<Buffer> {
      const errors: string[] = [];
      const rounds = o.rounds ?? 3;
      for (let round = 0; round < rounds; round++) {
        if (round) await wait((o.waitMs ?? 2000) * 2 ** (round - 1));
        let notFound = 0;
        for (const base of bases) {
          api.calls++;
          try {
            const res = await doFetch(`${base}${path}`, { signal: AbortSignal.timeout(o.timeoutMs ?? 30_000), redirect: 'error' });
            if (res.status === 404) notFound++;
            if (!res.ok) {
              errors.push(`${base}: HTTP ${res.status}`);
              await res.body?.cancel();
              continue;
            }
            // Counted while it streams: reading it whole first would let an endless reply fill memory.
            if (Number(res.headers.get('content-length') ?? 0) > maxBytes) throw new Error(`reply larger than ${maxBytes} bytes`);
            const chunks: Uint8Array[] = [];
            let n = 0;
            for await (const c of res.body ?? []) {
              n += c.length;
              // Leaving the loop by a throw cancels the stream.
              if (n > maxBytes) throw new Error(`reply larger than ${maxBytes} bytes`);
              chunks.push(c);
            }
            return Buffer.concat(chunks);
          } catch (e) {
            errors.push(`${base}: ${(e as Error).message}`);
          }
        }
        // Every provider says it does not exist: asking again will not change that soon.
        if (notFound === bases.length) throw new Error(`not found: ${path}`);
      }
      throw new Error(`no provider answered ${path}: ${errors.slice(-bases.length).join('; ')}`);
    },
    async text(path: string) {
      return (await api.bytes(path)).toString('utf8').trim();
    },
    async json(path: string) {
      return JSON.parse(await api.text(path));
    },
    async hash(path: string) {
      const h = await api.text(path);
      if (!/^[0-9a-f]{64}$/.test(h)) throw new Error(`${path}: not a block hash`);
      return h;
    },
  };
  return api;
}

export async function tipHeight(api: Esplora): Promise<number> {
  const t = await api.text('/blocks/tip/height');
  if (!/^\d{1,9}$/.test(t)) throw new Error('tip height is not a number');
  return Number(t);
}
