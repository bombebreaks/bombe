// SPDX-License-Identifier: AGPL-3.0-only
// The #crack section's search, off the main thread: from k = 2^(n-1) upward, P = k·G, hash160 of P compressed,
// compared with the puzzle address's hash160, then P += G. The same per-key check Bombe runs on #71, but in plain key
// order on one thread.
import { Point } from "@noble/secp256k1";
import { sha256 } from "@noble/hashes/sha2.js";
import { ripemd160 } from "@noble/hashes/legacy.js";

export type CrackIn =
  | { t: "start"; id: number; n: number; address: string }
  | { t: "pause" }
  | { t: "resume" }
  | { t: "reset" };

export interface CrackTick {
  id: number;
  key: string; // the last key checked, hex without 0x
  pub: string; // its public key, compressed, hex
  hash: string; // its hash160, hex
  tried: number;
  ms: number; // searching time, pauses left out
}

export type CrackOut =
  | { t: "ready"; id: number; target: string }
  | ({ t: "tick" } & CrackTick)
  | ({ t: "found" } & CrackTick)
  | { t: "fail"; id: number };

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const G = Point.BASE;
const hex = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const hash160 = (b: Uint8Array): Uint8Array => ripemd160(sha256(b));

// base58check-decode a P2PKH address to its 20-byte hash160; throws on a bad character, length or checksum
function addressHash(address: string): Uint8Array {
  let x = 0n;
  for (const c of address) {
    const d = B58.indexOf(c);
    if (d < 0) throw new Error("base58");
    x = x * 58n + BigInt(d);
  }
  const b = new Uint8Array(25);
  for (let i = 24; i >= 0; i--) {
    b[i] = Number(x & 255n);
    x >>= 8n;
  }
  const sum = sha256(sha256(b.subarray(0, 21)));
  if (x !== 0n || b[0] !== 0 || sum.some((v, i) => i < 4 && v !== b[21 + i])) throw new Error("checksum");
  return b.slice(1, 21);
}

const same = (a: Uint8Array, b: Uint8Array): boolean => a.every((v, i) => v === b[i]);

// self-test once: puzzle #1's key is 1
const healthy = (() => {
  try {
    return same(hash160(G.toBytes(true)), addressHash("1BgGZ9tcN4rm9KBzDn7KprQz87SZ26SAMH"));
  } catch {
    return false;
  }
})();

interface Run {
  id: number;
  target: Uint8Array;
  k: bigint;
  end: bigint;
  P: Point;
  tried: number;
  acc: number; // ms searched before the current stretch
  since: number; // start of the current stretch, or -1 while paused
}

let run: Run | null = null;
const post = (m: CrackOut): void => self.postMessage(m);
const ms = (r: Run): number => r.acc + (r.since < 0 ? 0 : performance.now() - r.since);

function step(r: Run): void {
  if (run !== r || r.since < 0) return; // reset, replaced or paused since this was queued
  const t0 = performance.now();
  let pub = r.P.toBytes(true);
  let h = hash160(pub);
  let key = r.k;
  do {
    for (let i = 0; i < 128; i++) {
      key = r.k;
      pub = r.P.toBytes(true);
      h = hash160(pub);
      r.tried++;
      if (same(h, r.target)) {
        run = null;
        post({ t: "found", id: r.id, key: key.toString(16), pub: hex(pub), hash: hex(h), tried: r.tried, ms: ms(r) });
        return;
      }
      if (r.k + 1n >= r.end) {
        run = null;
        post({ t: "fail", id: r.id });
        return;
      }
      r.P = r.P.add(G);
      r.k++;
    }
  } while (performance.now() - t0 < 100);
  post({ t: "tick", id: r.id, key: key.toString(16), pub: hex(pub), hash: hex(h), tried: r.tried, ms: ms(r) });
  setTimeout(step, 0, r);
}

self.addEventListener("message", (e: MessageEvent<CrackIn>) => {
  const m = e.data;
  if (m.t === "start") {
    run = null;
    let target: Uint8Array;
    try {
      if (!healthy || !Number.isInteger(m.n) || m.n < 2 || m.n > 32) throw new Error("input");
      target = addressHash(m.address);
    } catch {
      post({ t: "fail", id: m.id });
      return;
    }
    const k = 1n << BigInt(m.n - 1);
    run = { id: m.id, target, k, end: k << 1n, P: G.multiply(k), tried: 0, acc: 0, since: performance.now() };
    post({ t: "ready", id: m.id, target: hex(target) });
    step(run);
  } else if (m.t === "pause" && run && run.since >= 0) {
    run.acc = ms(run);
    run.since = -1;
  } else if (m.t === "resume" && run && run.since < 0) {
    run.since = performance.now();
    step(run);
  } else if (m.t === "reset") {
    run = null;
  }
});
