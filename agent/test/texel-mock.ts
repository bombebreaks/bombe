// SPDX-License-Identifier: AGPL-3.0-only
// One Texel wallet behind a local port. It answers in Texel's real shapes (the sanitized answers
// in fixtures/texel/) and by its rules: one instance per wallet and a 409 for a second, a new
// instance "starting" until it is first read, lists as {"data": [...]}, refusals as
// {"error": {"message"}}. An answer of status 0 is no answer at all: the server drops the socket.

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';

export const fixture = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/texel/${name}`, import.meta.url), 'utf8'));

/** A public key made of the bytes 0..31, so no private key exists for it. Its fingerprint, as
 * `ssh-keygen -l` printed it, is the one in fixtures/texel/ssh-key.json. */
export const TEST_PUB = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAABAgMEBQYHCAkKCwwNDg8QERITFBUWFxgZGhscHR4f bombe-test';

export const insId = (n: number) => `ins_00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

export interface Wallet {
  credits: unknown;
  instances: Map<string, Record<string, any>>;
  keys: Record<string, unknown>[];
  /** The body of every POST /instances and POST /ssh-keys. */
  created: unknown[];
  added: unknown[];
  terminated: string[];
  calls: string[];
  auth: string[];
  /** The Jupyter token a running instance carries. */
  token: string;
  /** A status that POST /instances answers instead of renting. */
  failCreate?: number;
  failTerminate?: boolean;
  /** Another rent lands just before the next POST /instances, which then answers 409. */
  race?: boolean;
  /** Texel's clock in unix seconds, for the createdAt of instances that POSTs make (by default
   * the fixture's). */
  clock?: () => number;
  /** The next POST /instances rents, but its answer never comes. */
  dropCreate?: boolean;
  /** A terminate is taken, but the instance still shows as it was. */
  lagTerminate?: boolean;
  /** What POST /instances bills an hour, in micros, instead of the catalog's rate. */
  rentRate?: number;
  /** GPUs with no card free: POST /instances answers 503 and leaves an ended "notStarted" record
   * that cost nothing, as Texel did on 30 Nov 2026. */
  full?: string[];
}

export const wallet = (w: Partial<Wallet> = {}): Wallet => ({
  credits: fixture('credits.json'), instances: new Map(), keys: [], created: [], added: [], terminated: [], calls: [], auth: [], token: '[redacted]', ...w,
});

const gpus = fixture('gpus.json');
const rateOf = (gpu: string) => Math.round(gpus.data.find((g: { id: string }) => g.id === gpu).rateCreditsPerHour * 1e6);

function run(w: Wallet, i: Record<string, any>) {
  const r = fixture('instance-running.json');
  Object.assign(i, { status: 'running', runningAt: r.runningAt, ssh: r.ssh, jupyter: { ...r.jupyter, token: w.token } });
}

/** Puts instance n on the wallet, the way Texel shows it in that status; `created` (unix seconds)
 * replaces the fixture's createdAt. */
export function put(w: Wallet, n: number, status: 'starting' | 'running' | 'ended', gpu = 'rtx-3090', created?: number): Record<string, any> {
  const i = { ...fixture('instance-starting.json'), id: insId(n), gpu, rateMicrosPerHour: rateOf(gpu) };
  if (created !== undefined) i.createdAt = new Date(created * 1000).toISOString();
  if (status !== 'starting') run(w, i);
  if (status === 'ended') Object.assign(i, { status: 'ended', endedAt: '2026-01-01T01:00:00.000Z', endReason: 'credits', ssh: null, jupyter: null });
  w.instances.set(i.id, i);
  return i;
}

export function answer(w: Wallet, method: string, path: string, body: string, auth: string): [number, unknown] {
  w.calls.push(`${method} ${path}`);
  w.auth.push(auth);
  const no = (status: number, message: string): [number, unknown] => [status, { error: { message } }];
  if (method === 'GET' && path === '/gpus') return [200, gpus];
  if (method === 'GET' && path === '/credits') return [200, w.credits];
  if (method === 'GET' && path === '/ssh-keys') return [200, { data: w.keys }];
  if (method === 'POST' && path === '/ssh-keys') {
    const b = JSON.parse(body);
    w.added.push(b);
    if (typeof b.name !== 'string' || typeof b.publicKey !== 'string') return no(400, 'A key needs a name and a publicKey.');
    const blob = Buffer.from(b.publicKey.split(' ')[1], 'base64');
    const k = {
      ...fixture('ssh-key.json'), id: `key_00000000-0000-4000-8000-${String(w.keys.length + 1).padStart(12, '0')}`, name: b.name,
      type: b.publicKey.split(' ')[0], fingerprint: `SHA256:${createHash('sha256').update(blob).digest('base64').replace(/=+$/, '')}`,
    };
    w.keys.push(k);
    return [201, k];
  }
  const key = method === 'DELETE' && path.match(/^\/ssh-keys\/([^/]+)$/);
  if (key) {
    const n = w.keys.length;
    w.keys = w.keys.filter((k) => k.id !== decodeURIComponent(key[1]));
    return w.keys.length < n ? [200, { deleted: true }] : no(404, 'No SSH key of this wallet has that id.');
  }
  if (method === 'GET' && path === '/instances') return [200, { data: [...w.instances.values()] }];
  if (method === 'POST' && path === '/instances') {
    const b = JSON.parse(body);
    w.created.push(b);
    if (w.failCreate) return no(w.failCreate, 'No GPU of that type is free now.');
    if (w.race) {
      w.race = false;
      put(w, w.instances.size + 1, 'starting', 'rtx-3090', w.clock?.());
    }
    if ([...w.instances.values()].some((i) => i.status !== 'ended')) return no(409, 'An instance runs already.');
    if (w.full?.includes(b.gpu)) {
      const e = put(w, w.instances.size + 1, 'ended', b.gpu, w.clock?.());
      Object.assign(e, { runningAt: null, endReason: 'notStarted', creditsMicros: 0, paidSeconds: 0 });
      return no(503, `No ${gpus.data.find((g: { id: string }) => g.id === b.gpu).name} is free right now. Nothing was charged`);
    }
    const i = put(w, w.instances.size + 1, 'starting', b.gpu, w.clock?.());
    if (w.rentRate) i.rateMicrosPerHour = w.rentRate;
    if (w.dropCreate) {
      w.dropCreate = false;
      return [0, null];
    }
    return [201, i];
  }
  const m = path.match(/^\/instances\/([^/]+)(\/terminate)?$/);
  const i = m ? w.instances.get(decodeURIComponent(m[1])) : undefined;
  if (!m || !i) return no(404, 'No output or instance of this wallet has that id.');
  if (m[2] && method === 'POST') {
    if (w.failTerminate) return no(503, 'Texel cannot do this right now; try again later.');
    w.terminated.push(i.id);
    if (!w.lagTerminate) Object.assign(i, { status: 'ended', endedAt: '2026-01-01T02:00:00.000Z', endReason: 'terminated', ssh: null, jupyter: null });
    return [200, { id: i.id, creditsSoFar: 0.5 }];
  }
  // Texel ran an instance 9 s after its POST: by the first read it runs.
  if (i.status === 'starting') run(w, i);
  return [200, i];
}

/** The wallet on a local port; `prefix` is what the client's base adds before Texel's paths. */
export async function serve(w: Wallet, prefix = '/api/v1') {
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const [status, v] = answer(w, req.method!, req.url!.slice(prefix.length), body, String(req.headers.authorization));
      if (status === 0) return req.socket.destroy();
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(v));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  return { base: `http://127.0.0.1:${port}${prefix}`, close: () => new Promise((r) => server.close(r)) };
}
