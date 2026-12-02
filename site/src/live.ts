// SPDX-License-Identifier: AGPL-3.0-only
// Public Bitcoin data from Esplora instances. Every reply is untrusted input and is checked before use.
const APIS = ["https://blockstream.info/api", "https://mempool.space/api"];

// Exported for sections that read other public endpoints (Satoshi Watch's recent blocks): same APIs, same fallback.
export async function fetchText(path: string): Promise<string> {
  let last: unknown = null;
  for (const base of APIS) {
    try {
      const r = await fetch(base + path, { signal: AbortSignal.timeout(6000), cache: "no-store" });
      if (r.ok) return await r.text();
      last = new Error(`${base}${path}: HTTP ${r.status}`);
    } catch (e) {
      last = e;
    }
  }
  throw last instanceof Error ? last : new Error(`${path}: no API answered`);
}

export async function tipHeight(): Promise<number> {
  const n = Number((await fetchText("/blocks/tip/height")).trim());
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error("unexpected block height");
  return n;
}

function sats(v: unknown): number {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) throw new Error("unexpected amount");
  return v;
}

// Confirmed balance only: a sweep shows up once it is in a block.
export async function balanceSats(address: string): Promise<number> {
  const data: unknown = JSON.parse(await fetchText(`/address/${encodeURIComponent(address)}`));
  const chain = (data as { chain_stats?: Record<string, unknown> } | null)?.chain_stats;
  if (!chain) throw new Error("unexpected address reply");
  const balance = sats(chain["funded_txo_sum"]) - sats(chain["spent_txo_sum"]);
  if (balance < 0) throw new Error("unexpected balance");
  return balance;
}

export const PUZZLE_71 = "1PWo3JeB9jrGwfHDNpdGK54CRas7fsVzXU";
const count = new Intl.NumberFormat("en-US");

// Set by wireStatus: fits the status texts again when their room changes after they were fitted.
let refit = (): void => {};

function show(name: string, text: string): void {
  let moved = false;
  for (const el of document.querySelectorAll<HTMLElement>(`[data-live="${name}"]`)) {
    // a block height that replaces its "···" inside a fitted sentence makes that sentence longer
    if (el.textContent !== text && el.closest("[data-live-text]")) moved = true;
    el.textContent = text;
    el.classList.remove("pending");
  }
  if (moved) refit();
}

// Fills every [data-live="height"] and [data-live="p71"] on the page and keeps them current while it is visible.
export function wireLive(): void {
  let height = 0;
  const refreshHeight = async (): Promise<void> => {
    try {
      const h = await tipHeight();
      if (height !== 0 && h !== height && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
        document.querySelector(".pulse")?.animate(
          [{ transform: "scale(1)", opacity: 0.9 }, { transform: "scale(3.2)", opacity: 0 }],
          { duration: 1400, easing: "cubic-bezier(0.16, 1, 0.3, 1)" },
        );
      }
      height = h;
      show("height", count.format(h));
    } catch {
      // Keep the last good value; the next poll retries.
    }
  };
  const refreshTarget = async (): Promise<void> => {
    try {
      show("p71", ((await balanceSats(PUZZLE_71)) / 1e8).toFixed(3));
    } catch {
      // Same as above.
    }
  };
  void refreshHeight();
  void refreshTarget();
  wireStatus();
  setInterval(() => {
    if (document.visibilityState === "visible") void refreshHeight();
  }, 30_000);
  setInterval(() => {
    if (document.visibilityState === "visible") void refreshTarget();
  }, 300_000);
}

// ---------------------------------------------------------------------------------------------
// The run's own data: status.json, written by the controller (agent/src/status/status.ts) from published day logs
// and public chain data. Without VITE_STATUS_URL, or while it cannot be read, every "starts with the launch" stays
// as it is. The file is untrusted: it is checked whole, and a reply that fails any check is dropped.

export interface StatusLog {
  date: string;
  /** Relative to status.json, under the name the controller gives a day log: nothing else is ever fetched. */
  path: string;
  sha256: string;
  /** null when the receipt was found already on chain and its record lost the tx. */
  tx: string | null;
}

export interface Status {
  /** status.json's own URL: day logs resolve against it. */
  base: URL;
  updated: number;
  launch: number | null; // unix seconds of the launch day's 00:00 UTC; null until the controller knows it
  days: number;
  keys: bigint;
  gpuHours: number;
  gpu: { online: number; seen: number | null };
  watch: { alarm: boolean; height: number; checked: number | null; blocks: number; alarms: { txid: string; height: number; btc: string }[] } | null;
  boost: { running: boolean; end: number | null; usd: number | null; source: string; read: number } | null;
  /** The published day logs, oldest first. */
  logs: StatusLog[];
}

const MAX_STATUS = 2_000_000;
type Obj = Record<string, unknown>;
const bad = (what: string): never => {
  throw new Error(`status: bad ${what}`);
};
const obj = (v: unknown, what: string): Obj => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : bad(what));
const int = (v: unknown, what: string, lo = 0, hi = Number.MAX_SAFE_INTEGER): number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= lo && v <= hi ? v : bad(what);
const num = (v: unknown, what: string, hi: number): number => (typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= hi ? v : bad(what));
const big = (v: unknown, what: string): bigint => (typeof v === "string" && /^[0-9]{1,60}$/.test(v) ? BigInt(v) : bad(what));
const txid = (v: unknown): string => (typeof v === "string" && /^[0-9a-f]{64}$/.test(v) ? v : bad("txid"));
const T0 = 1_735_689_600; // 2025-01-01: nothing in the file can be older
const DAY = 86_400; // a boost window is 24 hours, so its end is never further out

export function parseStatus(text: string, nowSec: number, base: URL): Status {
  if (text.length > MAX_STATUS) bad("size");
  const s = obj(JSON.parse(text), "file");
  if (s["format"] !== "bombe/status/v1") bad("format");
  const soon = nowSec + 3600; // a little clock skew, never a time far ahead
  const updated = int(s["updated_unix"], "updated_unix", T0, soon);
  const launchDate = s["launch_date"];
  let launch: number | null = null;
  if (launchDate !== null) {
    if (typeof launchDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(launchDate)) bad("launch_date");
    launch = Date.parse(`${launchDate as string}T00:00:00Z`) / 1000;
    if (!Number.isSafeInteger(launch) || launch < T0) bad("launch_date");
  }
  const t = obj(s["totals"], "totals");
  const g = obj(s["gpu"], "gpu");
  if (!Array.isArray(s["days"])) bad("days");
  const logs = (s["days"] as unknown[]).map((d): StatusLog => {
    const o = obj(d, "day");
    const date = typeof o["date"] === "string" && /^\d{4}-\d{2}-\d{2}$/.test(o["date"]) ? o["date"] : bad("day date");
    const path = `days/day-${date}.json`;
    if (o["url"] !== path) bad("day url");
    const sha256 = typeof o["sha256"] === "string" && /^[0-9a-f]{64}$/.test(o["sha256"]) ? o["sha256"] : bad("day sha256");
    const tx = o["receipt_tx"] === null ? null : typeof o["receipt_tx"] === "string" && /^0x[0-9a-fA-F]{64}$/.test(o["receipt_tx"]) ? o["receipt_tx"] : bad("day receipt_tx");
    return { date, path, sha256, tx };
  });
  const st: Status = {
    base,
    updated,
    launch,
    days: int(t["days"], "totals.days", 0, 100_000),
    keys: big(t["keys"], "totals.keys"),
    gpuHours: num(t["gpu_hours"], "totals.gpu_hours", 1e7),
    gpu: { online: int(g["online"], "gpu.online", 0, 16), seen: g["last_seen_unix"] === null ? null : int(g["last_seen_unix"], "gpu.last_seen_unix", T0, soon) },
    watch: null,
    boost: null,
    logs,
  };
  if (s["watch"] !== null) {
    const w = obj(s["watch"], "watch");
    if (w["status"] !== "OK" && w["status"] !== "ALARM") bad("watch.status");
    if (!Array.isArray(w["alarms"]) || w["alarms"].length > 1000) bad("watch.alarms");
    st.watch = {
      alarm: w["status"] === "ALARM",
      height: int(w["last_height"], "watch.last_height", 1, 10_000_000),
      checked: w["checked_unix"] === null ? null : int(w["checked_unix"], "watch.checked_unix", T0, soon),
      blocks: int(w["blocks_checked"], "watch.blocks_checked", 0, 10_000_000),
      alarms: (w["alarms"] as unknown[]).map((a) => {
        const o = obj(a, "watch alarm");
        const btc = typeof o["btc"] === "string" && /^[0-9]{1,8}\.[0-9]{8}$/.test(o["btc"]) ? o["btc"] : bad("watch alarm btc");
        return { txid: txid(o["txid"]), height: int(o["height"], "watch alarm height", 1, 10_000_000), btc };
      }),
    };
  }
  if (s["boost"] !== null) {
    const b = obj(s["boost"], "boost");
    if (typeof b["running"] !== "boolean") bad("boost.running");
    const w = b["window"] === null ? null : obj(b["window"], "boost.window");
    const v = b["volume"] === null ? null : obj(b["volume"], "boost.volume");
    const source = v?.["source"];
    if (v && source !== "dexscreener" && source !== "geckoterminal") bad("boost.volume.source");
    st.boost = {
      running: b["running"] as boolean,
      end: w ? int(w["end_unix"], "boost.window.end_unix", T0, soon + DAY) : null,
      usd: v ? num(v["usd"], "boost.volume.usd", 1e12) : null,
      source: source === "geckoterminal" ? "GeckoTerminal" : "DexScreener",
      read: v ? int(v["unix"], "boost.volume.unix", T0, soon) : 0,
    };
  }
  return st;
}

const compact = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });
const usd0 = (v: number): string => `$${count.format(Math.round(v))}`;
// The what-if tops out at $50,000; a real day can be far past it, and the readout must stay as wide as it was.
const usdShort = (v: number): string => (v >= 100_000 ? `$${compact.format(v)}` : usd0(v));
const btc = new Intl.NumberFormat("en-US", { maximumFractionDigits: 8 });
const hhmm = (unix: number): string => `${new Date(unix * 1000).toISOString().slice(11, 16)} UTC`;

// The same words as the controller's post draft (agent/src/daily.ts humanCount).
export function keysWord(n: bigint): string {
  for (const [v, name] of [[10n ** 15n, "quadrillion"], [10n ** 12n, "trillion"], [10n ** 9n, "billion"], [10n ** 6n, "million"]] as const) {
    if (n >= v) return `${(Number((n * 10n) / v) / 10).toFixed(1).replace(/\.0$/, "")}\u00a0${name}`;
  }
  return count.format(Number(n));
}

function ago(sec: number): string {
  if (sec < 90) return "just now";
  if (sec < 3600) return `${Math.round(sec / 60)} min ago`;
  return `${Math.round(sec / 3600)} h ago`;
}

// Writes the first of `texts` that fits the space the pre-launch words take (the last one if none does), so a fill
// never adds a line: the texts go from fullest to shortest.
function put(key: string, ...texts: string[]): void {
  const el = document.querySelector<HTMLElement>(`[data-status="${key}"]`);
  if (!el) return;
  // An inline field shares its lines with the words around it: the box measured is the whole sentence it sits in.
  const box = getComputedStyle(el).display === "inline" ? (el.closest<HTMLElement>("[data-live-text]")?.parentElement ?? el.parentElement) : el;
  if (!box) return;
  let live = box.querySelector<HTMLElement>(":scope > [data-live-text]");
  if (!live) {
    // The box keeps its pre-launch words as an invisible sizer in the same grid cell, so a shorter live text never
    // pulls up what sits below it.
    const sizer = document.createElement("span");
    sizer.append(...[...box.childNodes].map((n) => n.cloneNode(true)));
    for (const n of sizer.querySelectorAll("[data-status]")) n.removeAttribute("data-status");
    sizer.setAttribute("aria-hidden", "true");
    sizer.style.cssText = "grid-area: 1 / 1; align-self: start; visibility: hidden";
    live = document.createElement("span");
    live.dataset["liveText"] = "";
    live.style.cssText = "grid-area: 1 / 1; align-self: start"; // unstretched, so its height can be compared
    live.append(...box.childNodes);
    box.replaceChildren(sizer, live);
    box.style.display = "grid";
  }
  const sizer = live.previousElementSibling as HTMLElement;
  const target = box === el ? live : el;
  for (const text of texts) {
    target.textContent = text;
    if (live.offsetHeight <= sizer.offsetHeight) break;
  }
}

function render(s: Status, now: number): void {
  if (s.launch !== null && now >= s.launch) {
    const day = Math.floor((now - s.launch) / DAY) + 1;
    // A heartbeat older than 20 minutes, or a status that old, says nothing about now.
    const fresh = s.gpu.seen !== null && now - s.gpu.seen <= 1200;
    const n = fresh ? s.gpu.online : 0;
    put("rail-run", `day ${day} · ${n === 0 ? "GPU offline" : n === 1 ? "GPU online" : `${n} GPUs online`}`);
    put("run-since", `on day ${day}`);
    const logs = `${count.format(s.days)}\u00a0log${s.days === 1 ? "" : "s"}`;
    const hours = Math.round(s.gpuHours);
    put(
      "run-tally",
      ...(s.days === 0
        ? ["no logs yet, the first comes after 00:00\u00a0UTC", "no logs yet"]
        : [
            `${logs}, ${keysWord(s.keys)}\u00a0keys\u00a0tried, ${count.format(hours)}\u00a0GPU\u00a0hour${hours === 1 ? "" : "s"}`,
            `${logs}, ${keysWord(s.keys)}\u00a0keys\u00a0tried`,
            logs,
          ]),
    );
  }

  const w = s.watch;
  if (w) {
    // A watcher that has not reported for 30 minutes is not watching: the lamp must not say armed.
    const stale = !w.alarm && (w.checked === null || now - w.checked > 1800);
    document.querySelector("#watch .armed")?.classList.toggle("lit", !w.alarm && !stale);
    document.querySelector("#watch .armed")?.classList.toggle("moved", w.alarm);
    if (w.alarm) put("watch-head", "Alarm: coins moved.");
    else if (stale) put("watch-head", "Alarm: paused.");
    else put("watch-head", "Alarm: armed. No movement.", "Alarm: armed.");
    put("rail-watch", `~1.1M BTC \u00b7 ${w.alarm ? "coins moved" : "still unmoved"}`);
    const a = w.alarms[w.alarms.length - 1];
    const n = w.alarms.length;
    if (w.alarm && a) {
      const amount = `${btc.format(Number(a.btc))} BTC`;
      put(
        "watch-say",
        `${n === 1 ? "A watched coin moved" : `${count.format(n)} movements, the last`}: ${amount} in block ${count.format(a.height)}, tx ${a.txid.slice(0, 6)}…${a.txid.slice(-4)}. Nothing was attacked.`,
        `${amount} moved in block ${count.format(a.height)}. Nothing was attacked.`,
      );
    } else if (w.alarm) {
      // An ALARM whose details did not come through still reads as an alarm.
      put("watch-say", "A watched coin moved. Nothing was attacked.");
    } else {
      put("watch-say", `Satoshi Watch reads every new block and checks it. Last checked: block ${count.format(w.height)}${w.checked === null ? "" : `, ${ago(Math.max(0, now - w.checked))}`}.`);
    }
    put("watch-checked", count.format(w.blocks));
    // The row names the watched set (every coin still unspent at launch); on an alarm it says what has moved since.
    if (w.alarm) {
      put("watch-moved-label", "Moved since launch", "Moved");
      put("watch-moved", n ? `${count.format(n)} tx${n === 1 ? "" : "s"}` : "yes");
    } else if (document.querySelector('[data-status="watch-moved"] [data-live-text]')) {
      // an alarm cleared while the page was open: the row goes back to the page's own words
      put("watch-moved-label", "Watched");
      put("watch-moved", "every coin still unspent at launch");
    }
  }

  const b = s.boost;
  const input = document.querySelector<HTMLInputElement>("#token-vol");
  if (b && input) {
    // The real reading replaces the what-if: the control shows it and no longer moves.
    const v = b.usd ?? 0;
    const on = b.running && b.end !== null && now < b.end;
    input.disabled = true;
    input.value = String(Math.min(50_000, v));
    input.parentElement?.style.setProperty("--v", String(Math.min(1, v / 50_000)));
    input.setAttribute("aria-valuetext", `${b.usd === null ? "no reading" : usd0(v)}, ${on ? "two GPUs" : "one GPU"}`);
    const o = (k: string): HTMLElement | null => document.querySelector<HTMLElement>(`#token [data-o="${k}"]`);
    const vol = o("vol");
    if (vol) vol.textContent = b.usd === null ? "···" : usdShort(v);
    o("lamp2")?.classList.toggle("on", on);
    const state2 = o("state2");
    if (state2) state2.textContent = on && b.end !== null ? `on to ${hhmm(b.end)}` : "off";
    const rule = o("rule");
    if (rule) {
      rule.textContent = on && b.end !== null
        ? `Past $10,000: a second GPU runs until ${hhmm(b.end)}.`
        : b.usd === null
          ? "No volume reading yet. One GPU runs around the clock."
          : v > 10_000
          ? "Past $10,000. One GPU runs right now."
          : `${usd0(10_000 - v)} short of a boost. One GPU runs around the clock.`;
    }
    put("boost-title", "The last 24 hours");
    put("boost-foot", b.usd === null ? "No volume reading yet." : `Live: the 24-hour volume on ${b.source}, read ${hhmm(b.read)}.`);
  }
}

/** A reply's body, read only up to `max` bytes: a larger one is refused before it is all in memory (a length header
 * can be missing, or give the size before gzip). */
export async function readCapped(r: Response, max: number): Promise<Uint8Array> {
  const reader = r.body?.getReader();
  if (!reader) throw new Error("the reply has no body");
  const parts: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.length;
    if (n > max) {
      await reader.cancel().catch(() => undefined);
      throw new Error("the reply is far larger than expected");
    }
    parts.push(value);
  }
  const out = new Uint8Array(n);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

// Sections that read the run's data (the log checker) subscribe here: called with each good status, and at once with
// the last one if it came before them.
const listeners: ((s: Status) => void)[] = [];
let latest: Status | null = null;
export function onStatus(f: (s: Status) => void): void {
  listeners.push(f);
  if (latest) f(latest);
}

// Fetches status.json now and every two minutes while the page is visible; a failed or bad reply keeps what is shown.
export function wireStatus(): void {
  const q = import.meta.env.DEV ? new URLSearchParams(location.search) : null;
  // Dev only: ?status=<url> points a running dev server at a fixture, ?now=<unix> holds its clock.
  const src = q?.get("status") || (import.meta.env["VITE_STATUS_URL"] as string | undefined);
  if (!src) return;
  let url: URL;
  try {
    url = new URL(src, location.href);
    if (url.protocol !== "https:" && !(import.meta.env.DEV && url.protocol === "http:")) return;
  } catch {
    return;
  }
  const held = Number(q?.get("now") ?? Number.NaN);
  const now = (): number => (Number.isFinite(held) ? held : Math.floor(Date.now() / 1000));
  let last: Status | null = null;
  let shownAt = 0; // the clock the shown texts were judged at: a refit only re-fits them, it does not re-judge
  const refresh = async (): Promise<void> => {
    try {
      // no redirects: the file is read from where the build says, and nothing else is fetched
      const r = await fetch(url, { signal: AbortSignal.timeout(8000), cache: "no-store", credentials: "omit", redirect: "error" });
      if (r.ok) {
        last = latest = parseStatus(new TextDecoder().decode(await readCapped(r, MAX_STATUS)), now(), url);
        for (const f of listeners) f(last);
      }
    } catch {
      // Keep the last good status; the next turn retries.
    }
    if (last) render(last, (shownAt = now()));
  };
  void refresh();
  setInterval(() => {
    if (document.visibilityState === "visible") void refresh();
  }, 120_000);
  // back from a background tab: read the file again at once rather than up to two minutes later
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") void refresh();
  });
  // Fit the texts again when their room changes: another width, the web fonts arriving after the fallback font was
  // measured (fonts.ready may already be settled when a face starts loading, so the event), a block height filled in.
  refit = () => {
    if (last) render(last, shownAt);
  };
  addEventListener("resize", refit, { passive: true });
  document.fonts.addEventListener("loadingdone", refit);
}
