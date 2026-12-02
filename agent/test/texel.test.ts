// SPDX-License-Identifier: AGPL-3.0-only
// The Texel client against Texel's real shapes: the sanitized answers in fixtures/texel/, served by
// one mock wallet (texel-mock.ts), or by a scripted server for refusals and retries.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { inspect } from 'node:util';
import { TexelError, capRefusal, dailyCap, ensureSshKey, fingerprint, rentOrAdopt, sshEndpoint, texel, waitForSsh } from '../src/texel.ts';
import { TEST_PUB, fixture, insId, put, serve, wallet } from './texel-mock.ts';

const KEY = 'txk_test_key_not_real_0123';
const TOKEN = 'jupyter-token-sentinel-not-real';
const cap = (credits: number | null) => ({ credits, env: 'TEXEL_DAILY_CAP' });

// A scripted stand-in for Texel's API on a local port.
async function mockTexel(handler: (req: IncomingMessage, body: string, res: ServerResponse) => void) {
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => handler(req, body, res));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  return { base: `http://127.0.0.1:${port}/api/v1`, close: () => new Promise((r) => server.close(r)) };
}

const json = (res: ServerResponse, status: number, v: unknown) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(v));
};

test('every route: method, path, auth header, and the bodies Texel takes', async () => {
  const w = wallet();
  const m = await serve(w);
  try {
    const t = texel({ key: KEY, base: m.base });
    assert.equal((await t.credits()).balanceMicros, 10_000_000);
    assert.equal((await t.gpus()).data.find((g) => g.id === 'rtx-3090')!.rateCreditsPerHour, 0.5);
    assert.deepEqual(await t.sshKeys(), []);
    assert.deepEqual(await t.addSshKey({ name: 'bombe-gpu', publicKey: TEST_PUB }), fixture('ssh-key.json'));
    // A field Texel does not take is never sent, whatever a caller passes.
    const i = await t.createInstance({ gpu: 'rtx-3090', ssh_public_key: TEST_PUB } as never);
    assert.deepEqual(i, fixture('instance-starting.json'));
    await assert.rejects(t.createInstance({ minVramGb: 48 }), (e: TexelError) => e.status === 409);
    assert.equal((await t.instance(i.id)).status, 'running');
    assert.deepEqual((await t.instances()).map((x) => [x.id, x.status]), [[i.id, 'running']]);
    await t.terminate(i.id);
    await t.deleteSshKey('key_00000000-0000-4000-8000-000000000001');
    await assert.rejects(t.instance('i/1'), (e: TexelError) => e.status === 404);
    assert.deepEqual(w.calls, [
      'GET /credits', 'GET /gpus', 'GET /ssh-keys', 'POST /ssh-keys', 'POST /instances', 'POST /instances',
      `GET /instances/${i.id}`, 'GET /instances', `POST /instances/${i.id}/terminate`,
      'DELETE /ssh-keys/key_00000000-0000-4000-8000-000000000001', 'GET /instances/i%2F1',
    ]);
    assert.ok(w.auth.every((a) => a === `Bearer ${KEY}`));
    assert.deepEqual(w.created, [{ gpu: 'rtx-3090' }, { minVramGb: 48 }]);
    assert.deepEqual(w.added, [{ name: 'bombe-gpu', publicKey: TEST_PUB }]);
  } finally {
    await m.close();
  }
});

test('a refusal reads {"error": {"message"}}, says what 402 and 429 mean, and never carries the key', async () => {
  let status = 401;
  let calls = 0;
  const m = await mockTexel((req, _b, res) => {
    calls++;
    if (status === 502) {
      res.writeHead(502, { 'content-type': 'text/html' });
      return res.end(`<html>${req.headers.authorization}</html>`);
    }
    json(res, status, { error: { message: `refused for ${req.headers.authorization}` } });
  });
  try {
    const t = texel({ key: KEY, base: m.base, retryBaseMs: 1 });
    const e = await t.credits().catch((e) => e);
    assert.ok(e instanceof TexelError);
    assert.equal(e.status, 401);
    assert.equal(e.message, 'texel GET /credits: 401 (Texel: refused for Bearer [redacted])');
    assert.doesNotMatch(e.message + e.stack, /txk_test/);
    // 429: the cap, spent until 00:00 UTC. Asked once, never again.
    status = 429;
    calls = 0;
    const spent = await t.gpus().catch((e) => e);
    assert.equal(calls, 1);
    assert.match(spent.message, /^texel GET \/gpus: 429 this key's daily spend cap is spent until 00:00 UTC; retrying before then is useless/);
    status = 402;
    assert.match((await t.createInstance({ gpu: 'rtx-3090' }).catch((e) => e)).message, /402 too few credits: a rental needs credits for at least 10 minutes/);
    // A body that is not Texel's refusal is not quoted at all.
    status = 502;
    assert.equal((await t.instances().catch((e) => e)).message, 'texel GET /instances: 502 (no message)');
  } finally {
    await m.close();
  }
  // A 200 whose body is not JSON (a proxy page echoing the header, or an instance cut off with
  // its token) is not quoted either.
  const h = await mockTexel((req, _b, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(`<html>${req.headers.authorization} {"jupyter": {"token": "${TOKEN}"</html>`);
  });
  try {
    const e = await texel({ key: KEY, base: h.base }).gpus().catch((e) => e);
    assert.ok(e instanceof TexelError);
    assert.equal(e.message, 'texel GET /gpus: 200, not JSON');
  } finally {
    await h.close();
  }
});

test('only a GET is retried, on 502, 503, 504 or no answer: a 429, a 500 and any write never are', async () => {
  let calls = 0;
  let script: number[] = [];
  // 0 in the script: the socket closes with no answer.
  const m = await mockTexel((req, _b, res) => {
    calls++;
    const s = script.shift() ?? 200;
    if (s === 0) return req.socket.destroy();
    json(res, s, s === 200 ? fixture('credits.json') : { error: { message: 'no' } });
  });
  try {
    const t = texel({ key: KEY, base: m.base, retryBaseMs: 1 });
    script = [502, 503, 504];
    assert.equal((await t.credits()).balanceMicros, 10_000_000);
    assert.equal(calls, 4);
    script = [0, 0, 0, 0];
    calls = 0;
    await assert.rejects(t.credits(), (e: TexelError) => e.status === 0);
    assert.equal(calls, 4); // the first try and 3 retries
    for (const s of [429, 500]) {
      script = [s];
      calls = 0;
      await assert.rejects(t.credits(), (e: TexelError) => e.status === s);
      assert.equal(calls, 1);
    }
    for (const write of [() => t.createInstance({ gpu: 'rtx-3090' }), () => t.terminate(insId(1)), () => t.addSshKey({ name: 'k', publicKey: TEST_PUB })]) {
      for (const s of [503, 0]) {
        script = [s];
        calls = 0;
        await assert.rejects(write(), (e: TexelError) => e.status === s);
        assert.equal(calls, 1);
      }
    }
  } finally {
    await m.close();
  }
});

test('no key, no client', () => {
  const prev = process.env.TEXEL_KEY;
  delete process.env.TEXEL_KEY;
  try {
    assert.throws(() => texel(), /TEXEL_KEY/);
  } finally {
    if (prev !== undefined) process.env.TEXEL_KEY = prev;
  }
});

test('the Jupyter token is in an instance, but JSON, console.log and spreads never show it', async () => {
  const w = wallet({ token: TOKEN });
  put(w, 1, 'running');
  const m = await serve(w);
  try {
    const t = texel({ key: KEY, base: m.base });
    for (const i of [await t.instance(insId(1)), (await t.instances())[0]]) {
      assert.equal(i.jupyter!.token, TOKEN);
      assert.equal(i.jupyter!.port, 18888);
      for (const s of [JSON.stringify(i), inspect(i, { depth: 9 }), JSON.stringify({ ...i, jupyter: { ...i.jupyter } }), JSON.stringify(structuredClone(i))]) {
        assert.ok(!s.includes(TOKEN), s);
      }
    }
  } finally {
    await m.close();
  }
});

test('ssh endpoint: none while starting, the real one once running, nothing that is not plain', () => {
  assert.equal(sshEndpoint(fixture('instance-starting.json')), null);
  assert.deepEqual(sshEndpoint(fixture('instance-running.json')), { host: '192.0.2.10', port: 40022, user: 'root' });
  const r = fixture('instance-running.json');
  for (const ssh of [
    { ...r.ssh, user: '-oProxyCommand=touch x' }, { ...r.ssh, host: '-oProxyCommand=x' }, { ...r.ssh, host: 'a b' },
    { ...r.ssh, port: '40022' }, { ...r.ssh, port: 0 }, { ...r.ssh, user: undefined },
  ]) {
    assert.throws(() => sshEndpoint({ ...r, ssh }), /not a plain user, host and port/);
  }
});

test('waitForSsh: "starting" keeps polling, "running" returns, "ended" fails at once with its reason', async () => {
  let states: string[] = [];
  let polls = 0;
  const m = await mockTexel((_r, _b, res) => {
    polls++;
    const s = states.shift() ?? 'running';
    const ended = { ...fixture('instance-running.json'), status: 'ended', endedAt: '2026-01-01T01:00:00.000Z', endReason: 'credits', ssh: null, jupyter: null };
    json(res, 200, s === 'starting' ? fixture('instance-starting.json') : s === 'ended' ? ended : fixture('instance-running.json'));
  });
  try {
    const t = texel({ key: KEY, base: m.base });
    states = ['starting', 'starting'];
    assert.deepEqual(await waitForSsh(t, insId(1), { pollMs: 1 }), { host: '192.0.2.10', port: 40022, user: 'root' });
    assert.equal(polls, 3);
    // A minute between polls: a second poll would hold the test up.
    states = ['ended'];
    polls = 0;
    await assert.rejects(waitForSsh(t, insId(1), { pollMs: 60_000 }), new RegExp(`instance ${insId(1)} ended: credits`));
    assert.equal(polls, 1);
  } finally {
    await m.close();
  }
});

test('fingerprint: what ssh-keygen -l prints; anything but one public key line is refused', () => {
  assert.equal(fingerprint(TEST_PUB), fixture('ssh-key.json').fingerprint);
  assert.equal(fingerprint(`${TEST_PUB}\n`), fixture('ssh-key.json').fingerprint);
  for (const bad of ['-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjE=\n-----END OPENSSH PRIVATE KEY-----', '', 'ssh-ed25519', `${TEST_PUB}\n${TEST_PUB}`]) {
    assert.throws(() => fingerprint(bad), /not one OpenSSH public key line/);
  }
});

test('the box key goes onto the wallet once, without its comment', async () => {
  const w = wallet();
  const m = await serve(w);
  try {
    const t = texel({ key: KEY, base: m.base });
    await ensureSshKey(t, `${TEST_PUB}\n`);
    await ensureSshKey(t, TEST_PUB.replace('bombe-test', 'someone@laptop'));
    assert.deepEqual(w.added, [{ name: 'bombe-gpu', publicKey: TEST_PUB.split(' ').slice(0, 2).join(' ') }]);
    await assert.rejects(ensureSshKey(t, '-----BEGIN OPENSSH PRIVATE KEY-----'), /not one OpenSSH public key line/);
    assert.equal(w.added.length, 1);
  } finally {
    await m.close();
  }
});

test('rentOrAdopt: rents when the wallet runs nothing, and otherwise adopts what it runs', async () => {
  const o = { gpu: 'rtx-3090', cap: cap(15), publicKey: TEST_PUB };
  const withWallet = async (w: ReturnType<typeof wallet>, fn: (t: ReturnType<typeof texel>) => Promise<void>) => {
    const m = await serve(w);
    try {
      await fn(texel({ key: KEY, base: m.base }));
    } finally {
      await m.close();
    }
  };
  // Nothing runs: the key goes on first, then one rent of exactly {gpu}. Asked again while it
  // starts, the same instance comes back, adopted.
  const fresh = wallet();
  await withWallet(fresh, async (t) => {
    const r = await rentOrAdopt(t, o);
    assert.deepEqual([r.adopted, r.instance.id, r.instance.status], [false, insId(1), 'starting']);
    assert.deepEqual(fresh.calls, ['GET /instances', 'GET /gpus', 'GET /ssh-keys', 'POST /ssh-keys', 'POST /instances']);
    const again = await rentOrAdopt(t, o);
    assert.deepEqual([again.adopted, again.instance.id, again.instance.status], [true, insId(1), 'starting']);
    assert.deepEqual(fresh.created, [{ gpu: 'rtx-3090' }]);
  });
  // One ended yesterday and one runs: the running one, and no rent.
  const busy = wallet();
  put(busy, 1, 'ended');
  put(busy, 2, 'running');
  await withWallet(busy, async (t) => {
    const r = await rentOrAdopt(t, o);
    assert.deepEqual([r.adopted, r.instance.id], [true, insId(2)]);
    assert.deepEqual([busy.created, busy.added], [[], []]);
  });
  // Another rent lands between the list and the POST: the 409 is answered by adopting it.
  const race = wallet({ race: true });
  await withWallet(race, async (t) => {
    const r = await rentOrAdopt(t, o);
    assert.deepEqual([r.adopted, r.instance.id], [true, insId(1)]);
    assert.equal(race.created.length, 1);
  });
  // A 409 with nothing to adopt stays a refusal.
  await withWallet(wallet({ failCreate: 409 }), async (t) => {
    await assert.rejects(rentOrAdopt(t, o), (e: TexelError) => e.status === 409);
  });
});

test('the daily cap: a day of the GPU and an hour to spare must fit in it, and no cap means no rent', async () => {
  assert.deepEqual(dailyCap(undefined, 'TEXEL_DAILY_CAP'), cap(null));
  assert.deepEqual(dailyCap(' ', 'TEXEL_DAILY_CAP'), cap(null));
  assert.deepEqual(dailyCap(' 15 ', 'TEXEL_DAILY_CAP'), cap(15));
  for (const v of ['abc', '-1', '0', '1e3', '15 credits']) assert.throws(() => dailyCap(v, 'TEXEL_DAILY_CAP'), /^Error: TEXEL_DAILY_CAP is not a number of credits$/);
  // In micros, so the edges are exact: a 3090 needs 12.5 credits a day, a 4090 22.25. A cap of
  // exactly 24 hours of the GPU leaves no room for a prepaid minute across 00:00 UTC.
  assert.equal(capRefusal(cap(12.5), 500_000), null);
  const tight = capRefusal(cap(12), 500_000);
  assert.equal(tight, 'a day at 0.5 credits an hour needs a daily spend cap of 12.5 (24 hours and one to spare), above the 12 of TEXEL_DAILY_CAP: Texel would end the rental early');
  assert.match(capRefusal(cap(12.49), 500_000)!, /needs a daily spend cap of 12.5 /);
  assert.equal(capRefusal(cap(22.25), 890_000), null);
  assert.match(capRefusal(cap(22.24), 890_000)!, /^a day at 0.89 credits an hour needs a daily spend cap of 22.25 /);
  assert.match(capRefusal(cap(21.36), 890_000)!, /above the 21.36 of/);
  assert.match(capRefusal(cap(null), 500_000)!, /^no daily spend cap is configured for this key: set TEXEL_DAILY_CAP to /);
  assert.equal(capRefusal(cap(15), Number.NaN), "the GPU's rate is not known");
  // Short enough for the public day log whole, with the boost's variable in it.
  assert.ok(capRefusal({ credits: 15, env: 'TEXEL_DAILY_CAP_BOOST' }, 3_990_000)!.length < 200);
  // Refused before anything is written to the wallet.
  const refusals: [ReturnType<typeof cap>, string, RegExp][] = [
    [cap(null), 'rtx-3090', /set TEXEL_DAILY_CAP/],
    [cap(15), 'rtx-4090', /needs a daily spend cap of 22.25 \(24 hours and one to spare\), above the 15 of TEXEL_DAILY_CAP:/],
    [cap(15), 'no-such-gpu', /no-such-gpu is not a GPU of GET \/gpus/],
  ];
  for (const [c, gpu, why] of refusals) {
    const w = wallet();
    const m = await serve(w);
    try {
      await assert.rejects(rentOrAdopt(texel({ key: KEY, base: m.base }), { gpu, cap: c, publicKey: TEST_PUB }), why);
      assert.deepEqual([w.created, w.added], [[], []]);
    } finally {
      await m.close();
    }
  }
  // An instance the wallet runs already is held to its own rate.
  const w = wallet();
  put(w, 1, 'running', 'rtx-4090');
  const m = await serve(w);
  try {
    const t = texel({ key: KEY, base: m.base });
    await assert.rejects(rentOrAdopt(t, { gpu: 'rtx-3090', cap: cap(15), publicKey: TEST_PUB }), new RegExp(`the wallet already runs ${insId(1)}: a day at 0.89 credits an hour`));
    assert.equal((await rentOrAdopt(t, { gpu: 'rtx-3090', cap: cap(22.25), publicKey: TEST_PUB })).adopted, true);
    assert.deepEqual(w.created, []);
  } finally {
    await m.close();
  }
});

test('rentOrAdopt with since: only what this rent made is adopted, and a fresh box above the cap is ended', async () => {
  const T = 1_800_000_000;
  const o = { gpu: 'rtx-3090', cap: cap(15), publicKey: TEST_PUB, since: T };
  const withWallet = async (w: ReturnType<typeof wallet>, fn: (t: ReturnType<typeof texel>) => Promise<void>) => {
    const m = await serve(w);
    try {
      await fn(texel({ key: KEY, base: m.base, retryBaseMs: 1 }));
    } finally {
      await m.close();
    }
  };
  // Someone else's instance, from before: never adopted, and the rent meets Texel's 409.
  const other = wallet({ clock: () => T + 5 });
  put(other, 1, 'running', 'rtx-3090', T - 3600);
  await withWallet(other, async (t) => {
    await assert.rejects(rentOrAdopt(t, o), (e: TexelError) => e.status === 409);
    assert.equal(other.created.length, 1);
    // Without since, the same instance is the caller's to adopt.
    assert.equal((await rentOrAdopt(t, { ...o, since: undefined })).instance.id, insId(1));
  });
  // The rent went through but its answer never came: the list finds what it made.
  const lost = wallet({ clock: () => T + 5, dropCreate: true });
  await withWallet(lost, async (t) => {
    const r = await rentOrAdopt(t, o);
    assert.deepEqual([r.adopted, r.instance.id, lost.created.length], [true, insId(1), 1]);
  });
  // A box billed above the listed rate is ended at once.
  const dear = wallet({ clock: () => T + 5, rentRate: 1_000_000 });
  await withWallet(dear, async (t) => {
    await assert.rejects(rentOrAdopt(t, o), new RegExp(`^Error: rented ${insId(1)}, but a day at 1 credits an hour needs a daily spend cap of 25 .*; it was ended$`));
    assert.deepEqual(dear.terminated, [insId(1)]);
  });
});
