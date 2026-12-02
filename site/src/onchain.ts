// SPDX-License-Identifier: AGPL-3.0-only
// Robinhood Chain, where $BOMBE, BombePicks and BombeReceipts live. Their addresses come from the repo's own
// agent/src/deployed.json (null until each is deployed), the file `node agent/src/verify.ts` reads too, and are
// never fetched: a page that took the contract it asks a wallet to approve from a server file could be pointed at a
// thief. Reads go to the chain's public RPC; only signing goes through the visitor's own wallet.
import { keccak_256 } from "@noble/hashes/sha3.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import type { Burn } from "../../agent/src/picks/tally.ts";
import deployed from "../../agent/src/deployed.json";

export type Address = `0x${string}`;
export type Hex = `0x${string}`;

export const CHAIN = { id: deployed.chain_id, name: "Robinhood Chain", explorer: deployed.explorer } as const;

interface Deployed {
  rpc: string;
  /** $BOMBE. */
  token: Address | null;
  picks: Address | null;
  /** The block BombePicks was deployed in: no Picked event is older. */
  picksFrom: bigint;
  receipts: Address | null;
}

export const isAddress = (a: unknown): a is Address => typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a);
// lowercase throughout, so an address read back from the chain compares equal
const orNull = (a: unknown): Address | null => (isAddress(a) ? (a.toLowerCase() as Address) : null);

const LIVE: Deployed = {
  rpc: deployed.rpc,
  token: orNull(deployed.token),
  picks: orNull(deployed.picks),
  picksFrom: BigInt(deployed.picks_from_block ?? 0),
  receipts: orNull(deployed.receipts),
};

// Dev only: VITE_DEV_CHAIN (JSON) points a dev server at a local chain for the end-to-end checks.
function devChain(): Deployed | null {
  const raw = import.meta.env.DEV ? (import.meta.env["VITE_DEV_CHAIN"] as string | undefined) : undefined;
  if (!raw) return null;
  const j = JSON.parse(raw) as Record<string, unknown>;
  return { rpc: String(j["rpc"]), token: orNull(j["token"]), picks: orNull(j["picks"]), picksFrom: BigInt(String(j["picksFrom"] ?? 0)), receipts: orNull(j["receipts"]) };
}

export const DEPLOYED: Deployed = devChain() ?? LIVE;

export const txUrl = (h: string): string => `${CHAIN.explorer}/tx/${h}`;
export const addressUrl = (a: string): string => `${CHAIN.explorer}/address/${a}`;
export const short = (a: string): string => `${a.slice(0, 6)}…${a.slice(-4)}`;

// ---------------------------------------------------------------------------------------------
// The public RPC. Its replies are untrusted: every value is checked before use.

export class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
let rid = 0;

/** One call to the public node. Its rate limit answers with a broken CORS header, so it shows up as a network error:
 * those and HTTP 429 are retried three times, backing off. An error the node returns is not retried. */
export async function rpc<T>(method: string, params: unknown[]): Promise<T> {
  for (let i = 0; ; i++) {
    let r: Response;
    try {
      r = await fetch(DEPLOYED.rpc, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++rid, method, params }),
        signal: AbortSignal.timeout(12_000),
        cache: "no-store",
        credentials: "omit",
      });
    } catch (e) {
      if (i < 3) {
        await sleep(700 * 2 ** i);
        continue;
      }
      throw e;
    }
    if (r.status === 429 && i < 3) {
      await sleep(700 * 2 ** i);
      continue;
    }
    if (!r.ok) throw new Error(`${method}: HTTP ${r.status}`);
    const j = (await r.json()) as { result?: T; error?: { code?: unknown; message?: unknown } } | null;
    if (j?.error) throw new RpcError(Number(j.error.code ?? 0), String(j.error.message ?? "error"));
    if (!j || !("result" in j)) throw new Error(`${method}: no result`);
    return j.result as T;
  }
}

const quantity = (v: unknown, what: string): bigint => {
  if (typeof v !== "string" || !/^0x[0-9a-fA-F]{1,64}$/.test(v)) throw new Error(`unexpected ${what}`);
  return BigInt(v);
};

export const headBlock = async (): Promise<bigint> => quantity(await rpc("eth_blockNumber", []), "block number");

// ---------------------------------------------------------------------------------------------
// ABI: only fixed-size arguments are ever sent, so a call is its selector and 32-byte words.

/** Computed from the signature, never typed by hand: one wrong byte calls another function. */
export const selector = (sig: string): string => bytesToHex(keccak_256(utf8ToBytes(sig)).subarray(0, 4));
export const topic = (sig: string): Hex => `0x${bytesToHex(keccak_256(utf8ToBytes(sig)))}`;

const word = (v: bigint | Address): string => {
  if (typeof v === "string") {
    if (!isAddress(v)) throw new Error("not an address");
    return v.slice(2).toLowerCase().padStart(64, "0");
  }
  if (v < 0n || v >= 1n << 256n) throw new Error("value out of range");
  return v.toString(16).padStart(64, "0");
};

export const encode = (sig: string, ...args: (bigint | Address)[]): Hex => `0x${selector(sig)}${args.map(word).join("")}`;

function words(ret: unknown, n: number): bigint[] {
  if (typeof ret !== "string" || !/^0x(?:[0-9a-fA-F]{64})*$/.test(ret) || (ret.length - 2) / 64 < n) throw new Error("unexpected return data");
  return Array.from({ length: n }, (_, i) => BigInt(`0x${ret.slice(2 + 64 * i, 66 + 64 * i)}`));
}

const toAddress = (w: bigint): Address => {
  if (w >= 1n << 160n) throw new Error("not an address word");
  return `0x${w.toString(16).padStart(40, "0")}`;
};

async function read(to: Address, sig: string, args: (bigint | Address)[] = [], n = 1): Promise<bigint[]> {
  return words(await rpc("eth_call", [{ to, data: encode(sig, ...args) }, "latest"]), n);
}

export const at = <T>(a: T[], i: number): T => {
  const v = a[i];
  if (v === undefined) throw new Error("missing word");
  return v;
};

export async function tokenDecimals(token: Address): Promise<number> {
  const d = Number(at(await read(token, "decimals()"), 0));
  if (!Number.isInteger(d) || d > 36) throw new Error("unexpected decimals");
  return d;
}

export const balanceOf = async (token: Address, who: Address): Promise<bigint> => at(await read(token, "balanceOf(address)", [who]), 0);
export const allowance = async (token: Address, owner: Address, spender: Address): Promise<bigint> =>
  at(await read(token, "allowance(address,address)", [owner, spender]), 0);
export const ethBalance = async (who: Address): Promise<bigint> => quantity(await rpc("eth_getBalance", [who, "latest"]), "balance");

/** The token BombePicks burns, as the contract itself says: checked against DEPLOYED.token before any approval. */
export const picksToken = async (picks: Address): Promise<Address> => toAddress(at(await read(picks, "token()"), 0));

/** A menu id the contract takes a plain pick for: open, and not a ladder option that needs a ref. */
export async function optionOpen(picks: Address, id: number): Promise<boolean> {
  const w = await read(picks, "options(uint32)", [BigInt(id)], 2);
  return at(w, 0) === 1n && at(w, 1) === 0n;
}

export interface OnChainReceipt {
  logHash: Hex;
  keysChecked: bigint;
  shares: number;
  postedAt: number;
}

/** BombeReceipts' receipt for UTC day `day`; null when that day has none. */
export async function readReceipt(receipts: Address, day: number): Promise<OnChainReceipt | null> {
  const w = await read(receipts, "receipt(uint32)", [BigInt(day)], 4);
  if (at(w, 0) === 0n) return null;
  // the contract's own types (uint64 keys, uint32 shares, a uint64 block time): anything past them is a broken answer
  if (at(w, 1) >= 1n << 64n || at(w, 2) >= 1n << 32n || at(w, 3) === 0n || at(w, 3) >= 1n << 40n) throw new Error("unexpected receipt");
  return { logHash: `0x${at(w, 0).toString(16).padStart(64, "0")}`, keysChecked: at(w, 1), shares: Number(at(w, 2)), postedAt: Number(at(w, 3)) };
}

// ---------------------------------------------------------------------------------------------
// Picked events: the same events, filtered and checked the same way, as the agent's indexer reads them.

export const PICKED = topic("Picked(address,uint32,uint256,bytes32,uint32)");
const WINDOW = 10_000_000n; // the public RPC answers at most this many blocks a query
// ...and at most 10,000 matching logs ("logs matched by query exceeds limit of 10000"); the agent's indexer has the
// same rule
const TOO_MANY_LOGS = /exceeds limit of \d+|more than \d+ results|response size exceed/i;

export interface RawLog {
  address?: unknown;
  topics?: unknown;
  data?: unknown;
  blockNumber?: unknown;
  logIndex?: unknown;
  transactionHash?: unknown;
  removed?: unknown;
}

const isHex = (v: unknown, bytes: number): v is Hex => typeof v === "string" && new RegExp(`^0x[0-9a-fA-F]{${bytes * 2}}$`).test(v);

/** One Picked log as a Burn, or null when it is not BombePicks' event for `day` (the RPC is not trusted to filter).
 * A log that is BombePicks' Picked event but cannot be read whole throws: dropping it would be a burn gone missing,
 * and the log checker would then blame the day log for it. */
export function parseBurn(l: RawLog, picks: Address, day: number | null): Burn | null {
  const t = l.topics;
  if (l.removed === true || typeof l.address !== "string" || l.address.toLowerCase() !== picks.toLowerCase()) return null;
  if (!Array.isArray(t) || !isHex(t[0], 32) || t[0].toLowerCase() !== PICKED) return null;
  const broken = (): never => {
    throw new Error("a Picked event from the RPC could not be read whole");
  };
  if (t.length !== 4 || !t.every((x) => isHex(x, 32))) broken();
  const d = BigInt(t[3] as string);
  if (d > 0xffffffffn) broken();
  if (day !== null && d !== BigInt(day)) return null;
  if (typeof l.data !== "string" || !/^0x[0-9a-fA-F]{128}$/.test(l.data) || !isHex(l.transactionHash, 32)) broken();
  const data = l.data as string;
  const burner = BigInt(t[1] as string);
  const option = BigInt(t[2] as string);
  if (burner >= 1n << 160n || option > 0xffffffffn) broken();
  const block = Number(quantity(l.blockNumber, "log block"));
  const index = Number(quantity(l.logIndex, "log index"));
  const amount = BigInt(`0x${data.slice(2, 66)}`);
  // BombePicks refuses a zero burn, so a zero here is a broken answer
  if (amount === 0n) broken();
  return {
    burner: toAddress(burner),
    option: Number(option),
    amount: String(amount),
    ref: `0x${data.slice(66, 130).toLowerCase()}`,
    block,
    log_index: index,
    tx: (l.transactionHash as string).toLowerCase() as Hex,
  };
}

/** Every Picked event of UTC day `day`, in chain order. */
export async function burnsOf(day: number): Promise<Burn[]> {
  const picks = DEPLOYED.picks;
  if (!picks) return [];
  const head = await headBlock();
  // A head that far past the deploy block is no real chain's (a thousand windows is decades of blocks).
  if (head - DEPLOYED.picksFrom > 1000n * WINDOW) throw new Error("unexpected block number");
  // A range whose logs pass the RPC's cap is split in half until each part fits (a pick can burn 1 base unit, so a
  // day can hold more than 10,000); one block holds far fewer.
  const logsIn = async (from: bigint, to: bigint): Promise<unknown[]> => {
    try {
      const logs = await rpc<unknown>("eth_getLogs", [
        { address: picks, topics: [PICKED, null, null, `0x${word(BigInt(day))}`], fromBlock: `0x${from.toString(16)}`, toBlock: `0x${to.toString(16)}` },
      ]);
      if (!Array.isArray(logs)) throw new Error("unexpected logs");
      return logs;
    } catch (e) {
      if (from === to || !(e instanceof RpcError) || !TOO_MANY_LOGS.test(e.message)) throw e;
      const mid = from + (to - from) / 2n;
      return [...(await logsIn(from, mid)), ...(await logsIn(mid + 1n, to))];
    }
  };
  const out = new Map<string, Burn>();
  for (let from = DEPLOYED.picksFrom; from <= head; from += WINDOW) {
    const to = from + WINDOW - 1n < head ? from + WINDOW - 1n : head;
    const logs = await logsIn(from, to);
    for (const l of logs as RawLog[]) {
      const b = parseBurn(l, picks, day);
      // keyed by position, so a log served twice counts once
      if (b) out.set(`${b.block}:${b.log_index}`, b);
    }
  }
  return [...out.values()].sort((a, b) => a.block - b.block || a.log_index - b.log_index);
}

// ---------------------------------------------------------------------------------------------
// The visitor's wallet: EIP-1193 providers, found through EIP-6963 announcements, window.ethereum the one fallback.

export interface Eip1193 {
  request(args: { method: string; params?: unknown[] }): Promise<unknown>;
  on?(event: string, fn: (arg: unknown) => void): void;
}

export interface Wallet {
  id: string;
  name: string;
  /** A data: image the wallet supplied, or null. */
  icon: string | null;
  rdns: string;
  provider: Eip1193;
}

const isProvider = (p: unknown): p is Eip1193 => !!p && typeof (p as Eip1193).request === "function";

/** Calls `onChange` with the wallets found so far, now and whenever another one announces itself. */
export function findWallets(onChange: (list: Wallet[]) => void): void {
  const found = new Map<string, Wallet>();
  const list = (): Wallet[] => {
    const l = [...found.values()];
    const eth = (window as { ethereum?: unknown }).ethereum;
    if (!l.length && isProvider(eth)) l.push({ id: "injected", name: "Browser wallet", icon: null, rdns: "", provider: eth });
    return l;
  };
  addEventListener("eip6963:announceProvider", (e) => {
    const d = (e as CustomEvent<{ info?: Record<string, unknown>; provider?: unknown } | null>).detail;
    const info = d?.info;
    if (!info || !isProvider(d.provider)) return;
    const id = typeof info["uuid"] === "string" ? info["uuid"] : "";
    const name = typeof info["name"] === "string" ? info["name"].trim().slice(0, 40) : "";
    if (!id || !name) return;
    const icon = info["icon"];
    // only an inline image: a remote URL would let a wallet's icon track the visitor
    const ok = typeof icon === "string" && icon.length < 300_000 && /^data:image\/(?:svg\+xml|png|webp|jpeg|gif)[;,]/i.test(icon);
    found.set(id, { id, name, icon: ok ? icon : null, rdns: typeof info["rdns"] === "string" ? info["rdns"] : "", provider: d.provider });
    onChange(list());
  });
  dispatchEvent(new Event("eip6963:requestProvider"));
  onChange(list());
}

const errCode = (e: unknown): number | null => {
  const x = e as { code?: unknown; data?: { originalError?: { code?: unknown } } } | null;
  const c = x?.data?.originalError?.code ?? x?.code;
  return typeof c === "number" ? c : null;
};

export const errText = (e: unknown): string => {
  const m = (e as { shortMessage?: unknown; message?: unknown } | null)?.message;
  return (typeof m === "string" ? m : String(e)).replace(/\s+/g, " ").slice(0, 160);
};

/** The visitor said no in the wallet. */
export const declined = (e: unknown): boolean => errCode(e) === 4001 || /user (?:rejected|denied|cancel)/i.test(errText(e));

/** Asks for the account (`ask`), or reads one the wallet already gave this page, without a prompt. */
export async function account(p: Eip1193, ask: boolean): Promise<Address | null> {
  const a = await p.request({ method: ask ? "eth_requestAccounts" : "eth_accounts" });
  return Array.isArray(a) ? orNull(a[0]) : null;
}

// Some wallets answer the chain id as a number, not hex.
export const walletChain = async (p: Eip1193): Promise<number> => Number(await p.request({ method: "eth_chainId" }));

/** Moves the wallet to Robinhood Chain, adding the chain first if the wallet does not know it. */
export async function useChain(p: Eip1193): Promise<void> {
  const chainId = `0x${CHAIN.id.toString(16)}`;
  try {
    await p.request({ method: "wallet_switchEthereumChain", params: [{ chainId }] });
  } catch (e) {
    if (errCode(e) !== 4902 && !/unrecognized|unknown chain|not been added|not added/i.test(errText(e))) throw e;
    await p.request({
      method: "wallet_addEthereumChain",
      params: [{ chainId, chainName: CHAIN.name, nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: [LIVE.rpc], blockExplorerUrls: [CHAIN.explorer] }],
    });
  }
  if ((await walletChain(p)) !== CHAIN.id) throw new Error(`the wallet is not on ${CHAIN.name}`);
}

export async function sendTx(p: Eip1193, from: Address, to: Address, data: Hex): Promise<Hex> {
  // the chain id rides along, so a wallet that moved to another network since the last check refuses to sign
  const h = await p.request({ method: "eth_sendTransaction", params: [{ from, to, data, value: "0x0", chainId: `0x${CHAIN.id.toString(16)}` }] });
  if (!isHex(h, 32)) throw new Error("the wallet returned no transaction hash");
  return h.toLowerCase() as Hex;
}

const RECEIPT_EVENT = topic("Receipt(uint32,bytes32,uint64,uint32)");

/** Whether `tx` is the transaction that posted `day`'s receipt on BombeReceipts. status.json names it, and a link the
 * page offers beside a pass is checked against the chain first. */
export async function isReceiptTx(tx: string, day: number): Promise<boolean> {
  const receipts = DEPLOYED.receipts;
  if (!receipts || !isHex(tx, 32)) return false;
  const r = await rpc<{ status?: unknown; to?: unknown; logs?: unknown } | null>("eth_getTransactionReceipt", [tx]);
  if (!r || r.status !== "0x1" || typeof r.to !== "string" || r.to.toLowerCase() !== receipts || !Array.isArray(r.logs)) return false;
  const dayTopic = `0x${word(BigInt(day))}`;
  return (r.logs as RawLog[]).some(
    (l) =>
      typeof l.address === "string" &&
      l.address.toLowerCase() === receipts &&
      Array.isArray(l.topics) &&
      String(l.topics[0]).toLowerCase() === RECEIPT_EVENT &&
      String(l.topics[1]).toLowerCase() === dayTopic,
  );
}

/** Where a transaction stands on the public RPC: landed or failed (it has a receipt), waiting (known, not yet in a
 * block) or unknown (the node has never seen it, or it was dropped). */
export async function txState(hash: Hex): Promise<"landed" | "failed" | "waiting" | "unknown"> {
  const r = await rpc<{ status?: unknown } | null>("eth_getTransactionReceipt", [hash]);
  if (r && typeof r.status === "string") return r.status === "0x1" ? "landed" : "failed";
  return (await rpc<unknown>("eth_getTransactionByHash", [hash])) ? "waiting" : "unknown";
}

/** Waits for `hash` to land, reading the public RPC (blocks come about every 0.1 s). */
export async function mined(hash: Hex, timeoutMs = 300_000): Promise<{ ok: boolean; logs: RawLog[] }> {
  const end = performance.now() + timeoutMs;
  for (;;) {
    const r = await rpc<{ status?: unknown; logs?: unknown } | null>("eth_getTransactionReceipt", [hash]).catch(() => null);
    if (r && typeof r.status === "string") return { ok: r.status === "0x1", logs: Array.isArray(r.logs) ? (r.logs as RawLog[]) : [] };
    if (performance.now() > end) throw new Error("the transaction has not landed yet");
    await sleep(1200);
  }
}
