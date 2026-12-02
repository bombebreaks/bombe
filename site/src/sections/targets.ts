// SPDX-License-Identifier: AGPL-3.0-only
import { btc, count, exposed, open, openBtc, snapshotBlock, type Puzzle } from "../system";

type RGB = readonly [number, number, number];
const mix = (a: RGB, b: RGB, k: number): RGB => [
  a[0] + (b[0] - a[0]) * k,
  a[1] + (b[1] - a[1]) * k,
  a[2] + (b[2] - a[2]) * k,
];
const MINT: RGB = [223, 252, 246];
const CYAN: RGB = [53, 224, 208];
const BLUE: RGB = [63, 109, 255];
const VIOLET: RGB = [123, 92, 255];

// The hero tower's light at puzzle n: near-white mint at #71, then cyan, blue, and violet at #160.
function light(n: number): string {
  const t = (n - 71) / 89;
  const c = t < 0.2 ? mix(MINT, CYAN, t / 0.2) : t < 0.6 ? mix(CYAN, BLUE, (t - 0.2) / 0.4) : mix(BLUE, VIOLET, (t - 0.6) / 0.4);
  return `rgb(${c.map(Math.round).join(" ")})`;
}

// #71 is drawn near-white, like its rung in the hero; the exposed keys are marked by their number.
function row(p: Puzzle): string {
  const target = p.n === 71;
  const pub = exposed(p.n);
  const held = target ? `<span class="tg-hot" data-live="p71">${btc(p.sats)}</span>` : btc(p.sats);
  const note = target ? ", the target" : pub ? ", public key on chain" : "";
  return (
    `<tr data-kind="${pub ? "pub" : "brute"}"${target ? ` class="is-target"` : ""} style="--n: ${p.n}; --c: ${target ? "#f4fffd" : light(p.n)}">` +
    `<th scope="row">#${p.n}${note && `<span class="vh">${note}</span>`}</th>` +
    `<td class="tg-btc">${held}</td>` +
    `<td class="tg-keys">2<sup><span class="vh">to the power of </span>${p.n - 1}</sup></td>` +
    `<td><span class="tg-track"><span class="rung"${target ? " data-fill" : ""}></span>` +
    `${target ? `<span class="tg-tag" aria-hidden="true">target</span>` : ""}</span></td>` +
    `</tr>`
  );
}

function table(rows: readonly Puzzle[]): string {
  return (
    `<table class="tg-table"><caption class="vh">Open puzzles #${rows[0]?.n} to #${rows.at(-1)?.n}</caption>` +
    `<thead><tr><th scope="col"><span>Puzzle</span></th><th scope="col"><span>BTC</span></th>` +
    `<th scope="col"><span>Keys</span></th><td></td></tr></thead>` +
    `<tbody>${rows.map(row).join("")}</tbody></table>`
  );
}

export function mount(): void {
  const root = document.getElementById("targets");
  const board = root?.querySelector<HTMLElement>(".tg-board");
  if (!root || !board) return;

  const pubCount = open.filter((p) => exposed(p.n)).length;
  const fill = (key: string, text: string): void => {
    for (const el of root.querySelectorAll(`[data-tg="${key}"]`)) el.textContent = text;
  };
  fill("count", String(open.length));
  fill("btc", String(Math.floor(openBtc)));
  fill("all", String(open.length));
  fill("brute", String(open.length - pubCount));
  fill("pub", String(pubCount));
  fill("block", count(snapshotBlock));

  // Two halves side by side on wide screens, stacked on a phone. Every rung is lit from the start; only #71 draws.
  const half = Math.ceil(open.length / 2);
  board.insertAdjacentHTML("beforeend", table(open.slice(0, half)) + table(open.slice(half)));

  // On a phone the board shows its first rows until asked for all; a filter always shows its whole set.
  const more = root.querySelector<HTMLButtonElement>(".tg-more");
  const expand = (on: boolean): void => {
    board.classList.toggle("all", on);
    more?.setAttribute("aria-expanded", String(on));
    if (more) more.textContent = on ? "Show fewer" : `Show all ${open.length}`;
  };
  expand(false);
  if (more) {
    more.addEventListener("click", () => {
      const on = !board.classList.contains("all");
      expand(on);
      if (!on) {
        more.scrollIntoView({ block: "nearest" }); // the rows above it just left: keep the button in view
        return;
      }
      // the rows it shows come before the button: focus goes to the first of them, so keys and screen readers go on there
      const th = board.querySelectorAll("tbody tr")[12]?.querySelector<HTMLElement>("th");
      if (th) {
        th.tabIndex = -1;
        th.focus();
      }
    });
  }

  const rows = Array.from(board.querySelectorAll<HTMLTableRowElement>("tbody tr"));
  const buttons = Array.from(root.querySelectorAll<HTMLButtonElement>(".tg-filters button"));
  for (const b of buttons) {
    b.addEventListener("click", () => {
      const f = b.dataset["f"];
      for (const x of buttons) x.setAttribute("aria-pressed", String(x === b));
      for (const tr of rows) {
        if (f === "all" || tr.dataset["kind"] === f) tr.removeAttribute("aria-hidden");
        else tr.setAttribute("aria-hidden", "true");
      }
      if (f !== "all") expand(true);
      if (more) more.hidden = f !== "all";
    });
  }
}
