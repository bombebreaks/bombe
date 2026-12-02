// SPDX-License-Identifier: AGPL-3.0-only
import { fetchText } from "../live";
import { count } from "../system";

// Satoshi Watch's feed: the latest blocks, read from Esplora's /blocks. The reply is untrusted: every field is
// checked, and everything is written with textContent.
interface Block {
  id: string;
  height: number;
  time: number; // unix seconds
  txs: number;
  size: number; // bytes
}

const ROWS = 6;
const REFRESH = 60_000;
const MAX_BYTES = 4_000_000; // a block's serialized size can never pass its 4M weight limit

const int = (v: unknown, lo: number, hi: number): number | null =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= lo && v <= hi ? v : null;

function parseBlocks(text: string, nowSec: number): Block[] {
  const data: unknown = JSON.parse(text);
  if (!Array.isArray(data) || data.length > 50) throw new Error("unexpected blocks reply");
  // All or nothing: one bad entry rejects the whole reply, so the table never mixes a new list with an old one.
  const out = (data as unknown[]).map((b): Block => {
    const r = (b && typeof b === "object" ? b : {}) as Record<string, unknown>;
    const id = typeof r.id === "string" && /^[0-9a-f]{64}$/.test(r.id) ? r.id : null;
    const height = int(r.height, 1, 10_000_000);
    const time = int(r.timestamp, 1_231_006_505, nowSec + 7200); // genesis .. two hours ahead (consensus allows)
    const txs = int(r.tx_count, 1, 1_000_000);
    const size = int(r.size, 81, MAX_BYTES);
    if (!id || height === null || time === null || txs === null || size === null) throw new Error("bad block");
    return { id, height, time, txs, size };
  });
  if (out.length < ROWS || new Set(out.map((b) => b.id)).size !== out.length) throw new Error("unexpected blocks reply");
  return out.sort((a, b) => b.height - a.height).slice(0, ROWS);
}

function ago(sec: number): string {
  if (sec < 5) return "just now";
  if (sec < 60) return `${sec} s ago`;
  const m = Math.floor(sec / 60);
  if (m < 60) return `${m} min ago`;
  return `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, "0")} min ago`;
}

const cell = (tag: "th" | "td", cls = ""): HTMLTableCellElement => {
  const c = document.createElement(tag);
  if (cls) c.className = cls;
  return c;
};

export function mount(): void {
  const section = document.getElementById("watch");
  const body = section?.querySelector<HTMLTableSectionElement>(".blocks tbody");
  const updated = section?.querySelector<HTMLElement>(".updated .pending");
  if (!section || !body || !updated) return;

  // Six rows from the start, pending, so the table has its shape before the chain answers.
  const rows = Array.from({ length: ROWS }, () => {
    const tr = document.createElement("tr");
    const head = cell("th");
    head.scope = "row";
    const link = document.createElement("a");
    link.target = "_blank";
    link.rel = "noopener";
    head.append(link);
    const age = cell("td", "age");
    const txs = cell("td");
    const size = cell("td");
    const barCell = cell("td", "bar-col");
    barCell.setAttribute("aria-hidden", "true");
    const bar = document.createElement("div");
    bar.className = "rung size-bar";
    bar.style.setProperty("--p", "0");
    barCell.append(bar);
    tr.append(head, age, txs, size, barCell);
    tr.classList.add("pending");
    for (const c of [link, age, txs, size]) c.textContent = "···";
    body.append(tr);
    return { tr, link, age, txs, size, bar };
  });

  let shown: Block[] = [];
  let fetchedAt = 0; // ms, last good reply
  let lastTry = 0;
  let inView = false; // on screen (refreshes run only then)
  let busy = false;
  const still = matchMedia("(prefers-reduced-motion: reduce)");

  const tickAges = (): void => {
    const now = Math.floor(Date.now() / 1000);
    rows.forEach((r, i) => {
      const b = shown[i];
      if (b) r.age.textContent = ago(Math.max(0, now - b.time));
    });
    if (fetchedAt) updated.textContent = `updated ${ago(Math.round((Date.now() - fetchedAt) / 1000))}`;
  };

  const render = (blocks: Block[]): void => {
    const before = new Set(shown.map((b) => b.id));
    const first = shown.length === 0;
    rows.forEach((r, i) => {
      const b = blocks[i];
      if (!b) return;
      r.tr.classList.remove("pending");
      r.link.textContent = count(b.height);
      r.link.href = `https://mempool.space/block/${b.id}`;
      r.link.setAttribute("aria-label", `Block ${count(b.height)} on mempool.space`);
      r.txs.textContent = count(b.txs);
      r.size.textContent = `${(b.size / 1e6).toFixed(2)} MB`;
      r.bar.style.setProperty("--p", (b.size / MAX_BYTES).toFixed(3));
      // A block that was not on the list before enters once: a short drop into its row.
      if (!first && !before.has(b.id) && !still.matches) {
        for (const c of r.tr.cells) {
          c.animate([{ opacity: 0, transform: "translateY(-14px)" }, { opacity: 1, transform: "none" }], {
            duration: 900,
            easing: "cubic-bezier(0.16, 1, 0.3, 1)",
          });
        }
      }
    });
    shown = blocks;
    updated.classList.remove("pending");
  };

  const refresh = async (): Promise<void> => {
    if (busy) return;
    busy = true;
    lastTry = Date.now();
    try {
      render(parseBlocks(await fetchText("/blocks"), Math.floor(Date.now() / 1000)));
      fetchedAt = Date.now();
    } catch {
      // Keep the last good list; the next tick retries.
    } finally {
      busy = false;
      tickAges();
    }
  };

  // Load once as the section nears the view, then every minute while it is on screen and the tab is visible.
  const near = new IntersectionObserver(
    (entries) => {
      if (!entries.some((e) => e.isIntersecting) || lastTry) return;
      near.disconnect();
      void refresh();
    },
    { rootMargin: "600px 0px" },
  );
  near.observe(section);
  new IntersectionObserver((entries) => {
    for (const e of entries) inView = e.isIntersecting;
    if (inView && document.visibilityState === "visible" && Date.now() - lastTry >= REFRESH) void refresh();
  }).observe(section);

  setInterval(() => {
    if (!inView || document.visibilityState !== "visible") return;
    if (Date.now() - lastTry >= REFRESH) void refresh();
    else tickAges();
  }, 5000);
}
