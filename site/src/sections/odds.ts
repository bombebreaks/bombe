// SPDX-License-Identifier: AGPL-3.0-only
// #odds: an interactive chart. GPU count and puzzle in, times and odds out, and the visitor's setup drawn as a live
// bar on the same log axis as the two fixed references.
import { btc, count, exposed, GPU_RATE as RATE, puzzles } from "../system";

const YEAR = 365.25 * 86400;
const UNIVERSE = 13.8e9; // years

// open puzzles with no public key on chain: brute force only
const list = puzzles.filter((p) => !p.solved && p.n >= 71 && !exposed(p.n));

const keys = (n: number): number => 2 ** (n - 1);
const years = (n: number, gpus: number): number => keys(n) / (gpus * RATE) / YEAR;
const sig = (x: number): number => Number(x.toPrecision(2));

type Part = string | { sup: string };

function put(el: Element, parts: Part[]): void {
  el.replaceChildren(
    ...parts.map((p) => {
      if (typeof p === "string") return p;
      // read aloud as "10 to the power of 30", seen as a superscript
      const s = document.createElement("sup");
      const v = document.createElement("span");
      v.className = "vh";
      v.textContent = "to the power of ";
      s.append(v, p.sup);
      return s;
    }),
  );
}

// 2.3 × 10^30, for numbers past the point where separators stop being readable
function sci(x: number): Part[] {
  const e = Math.floor(Math.log10(x));
  let m = sig(x / 10 ** e);
  let k = e;
  if (m >= 10) {
    m /= 10;
    k += 1;
  }
  return [`${m} × 10`, { sup: String(k) }];
}

function fmtYears(y: number): Part[] {
  if (y < 1) return [`about ${count(sig(y * 365.25))} days`];
  if (y < 1e9) return [`about ${count(sig(y))} years`];
  return ["about ", ...big(y), " years"];
}

const WORDS: [number, string][] = [
  [1e18, "quintillion"],
  [1e15, "quadrillion"],
  [1e12, "trillion"],
  [1e9, "billion"],
  [1e6, "million"],
];

function fmtOdds(r: number): Part[] {
  if (r <= 1) return ["certain within a day"];
  return ["1 in ", ...big(r)];
}

// millions to quintillions in words, then powers of ten
function big(x: number): Part[] {
  if (x >= 1e21) return sci(x);
  for (const [v, w] of WORDS) if (x >= v) return [`${sig(x / v)} ${w}`];
  return [count(sig(x))];
}

// the hero tower's light by height: near-white at the foot, then cyan, blue, violet at the top
const HUES: [number, number[]][] = [
  [0, [244, 255, 253]],
  [0.3, [53, 224, 208]],
  [0.7, [42, 91, 255]],
  [1, [106, 75, 255]],
];

function hue(t: number): string {
  let i = 1;
  while (i < HUES.length - 1 && t > HUES[i]![0]) i++;
  const [t0, a] = HUES[i - 1]!;
  const [t1, b] = HUES[i]!;
  const f = (t - t0) / (t1 - t0);
  return `rgb(${a.map((v, j) => Math.round(v + (b[j]! - v) * f)).join(" ")})`;
}

const flat = (parts: Part[]): string => parts.map((p) => (typeof p === "string" ? p : ` to the power of ${p.sup}`)).join("");
const gpuWord = (g: number): string => `${count(g)} GPU${g === 1 ? "" : "s"}`;
// whole GPUs only: 1 to 9 one by one, then two significant figures (10, 13, 16 ... 100,000)
const gpusFrom = (v: number): number => {
  const x = 10 ** (v / 100);
  return x < 10 ? Math.round(x) : sig(x);
};

export function mount(): void {
  const root = document.getElementById("odds");
  const gIn = root?.querySelector<HTMLInputElement>("#odds-gpus");
  const pIn = root?.querySelector<HTMLInputElement>("#odds-puzzle");
  if (!root || !gIn || !pIn || list.length === 0) return;

  const o = (k: string): HTMLElement[] => [...root.querySelectorAll<HTMLElement>(`[data-o="${k}"]`)];
  const one = (k: string): HTMLElement | undefined => o(k)[0];
  const live = root.querySelector<HTMLElement>(".bars .live");
  const refs = [...root.querySelectorAll<HTMLElement>(".bars [data-ref]")];
  const axis = root.querySelector<HTMLElement>(".axis");
  const universe = root.querySelector<HTMLElement>(".universe");
  const stops = [...root.querySelectorAll<HTMLButtonElement>(".stops button")];

  const first = list[0]!.n;
  pIn.max = String(list.length - 1);
  one("lo")!.textContent = `#${first}`;
  one("hi")!.textContent = `#${list[list.length - 1]!.n}`;

  // the open brute-force puzzles as a strip of small rungs over the puzzle slider, the chosen one lit
  const strip = root.querySelector<HTMLElement>(".strip");
  const last = list[list.length - 1]!.n;
  const rungs = list.map((p) => {
    const s = document.createElement("span");
    const t = (p.n - first) / (last - first);
    s.style.setProperty("--c", hue(t));
    s.style.setProperty("--y", (0.3 + 0.7 * t).toFixed(3));
    return s;
  });
  strip?.replaceChildren(...rungs);

  let sayTimer = 0;
  let lastSay = 0;
  const say = (text: string): void => {
    // at most one announcement a second, and only the latest
    window.clearTimeout(sayTimer);
    const wait = Math.max(0, 1000 - (performance.now() - lastSay));
    sayTimer = window.setTimeout(() => {
      lastSay = performance.now();
      one("say")!.textContent = text;
    }, Math.max(wait, 400));
  };

  function render(announce: boolean): void {
    const g = gpusFrom(Number(gIn!.value));
    const pz = list[Number(pIn!.value)] ?? list[0]!;
    const n = pz.n;
    const y = years(n, g);

    for (const [inp, max] of [
      [gIn!, 500],
      [pIn!, list.length - 1],
    ] as const)
      inp.parentElement!.style.setProperty("--v", String(Number(inp.value) / max));
    gIn!.setAttribute("aria-valuetext", gpuWord(g));
    pIn!.setAttribute("aria-valuetext", `Puzzle #${n}`);
    for (const b of stops) b.setAttribute("aria-pressed", String(Number(b.dataset.g) === g));

    one("gpus")!.textContent = gpuWord(g);
    put(one("ps")!, big(g * RATE));
    put(one("pd")!, big(g * RATE * 86400));
    rungs.forEach((r, i) => r.classList.toggle("on", i === Number(pIn!.value)));
    for (const el of o("pz")) el.textContent = `#${n}`;
    one("bal")!.textContent = `${btc(pz.sats, 2)} BTC`;
    const a = one("addr") as HTMLAnchorElement | undefined;
    if (a) {
      a.href = `https://mempool.space/address/${pz.address}`;
      a.textContent = `${pz.address.slice(0, 6)}…${pz.address.slice(-6)}`;
      a.setAttribute("aria-label", `Puzzle #${n} address on mempool.space`);
    }
    const k = n - first;
    const base = `#${first}`;
    put(
      one("twice")!,
      k === 0
        ? ["The lowest open puzzle."]
        : k <= 40
          ? [`${count(2 ** k)} times the keys of ${base}.`]
          : ["2", { sup: String(k) }, ` times the keys of ${base}.`],
    );

    const all = fmtYears(y);
    put(one("all")!, all);
    // half of the figure shown above it, so "half that" reads true (e.g. 13,000 over 6,500, not 6,600)
    put(one("half")!, fmtYears((y < 1 ? sig(y * 365.25) / 365.25 : sig(y)) / 2));
    const odds = fmtOdds(keys(n) / (g * RATE * 86400));
    put(one("day")!, odds);
    put(one("pow")!, ["2", { sup: String(n - 1) }]);
    // the long number may wrap, but only after a comma
    one("keys")!.replaceChildren(
      ...(1n << BigInt(n - 1))
        .toLocaleString("en-US")
        .split(",")
        .flatMap((g, i) => (i ? [",", document.createElement("wbr"), g] : [g])),
    );
    one("beyond")!.hidden = y <= UNIVERSE;
    one("setup")!.textContent = `${gpuWord(g)} on #${n}`;
    put(one("bar")!, all);

    // the axis spans every bar, never less than 1 to 100,000 years
    const vals = [y, years(71, 1), years(71, 1000)];
    let lo = Math.min(0, Math.floor(Math.log10(Math.min(...vals))));
    let hi = Math.max(5, Math.ceil(Math.log10(Math.max(...vals))));
    const step = Math.ceil((hi - lo) / 6);
    hi = lo + step * Math.ceil((hi - lo) / step);
    const at = (v: number): number => (Math.log10(v) - lo) / (hi - lo);

    live?.style.setProperty("--p", at(y).toFixed(4));
    for (const r of refs) r.style.setProperty("--p", at(years(71, Number(r.dataset.ref))).toFixed(4));

    if (axis) {
      const ticks: HTMLElement[] = [];
      for (let e = lo; e <= hi; e += step) {
        const s = document.createElement("span");
        s.style.setProperty("--t", String((e - lo) / (hi - lo)));
        put(s, e <= 5 ? [count(10 ** e)] : ["10", { sup: String(e) }]);
        ticks.push(s);
      }
      axis.replaceChildren(...ticks);
      root!.style.setProperty("--ticks", String(ticks.length));
    }

    if (universe) {
      const t = at(UNIVERSE);
      universe.hidden = t > 1;
      universe.style.setProperty("--t", t.toFixed(4));
      universe.classList.toggle("flip", t > 0.62);
    }

    if (announce) say(`${gpuWord(g)} on puzzle #${n}: every key in ${flat(all)}; chance of a find per day ${flat(odds)}.`);
  }

  gIn.addEventListener("input", () => render(true));
  // arrow keys step to the next whole GPU count, not the next of 500 slider steps
  gIn.addEventListener("keydown", (e) => {
    const d = { ArrowRight: 1, ArrowUp: 1, ArrowLeft: -1, ArrowDown: -1 }[e.key];
    if (!d) return;
    e.preventDefault();
    let v = Number(gIn.value);
    const g = gpusFrom(v);
    while (v + d >= 0 && v + d <= 500 && gpusFrom(v) === g) v += d;
    gIn.value = String(v);
    render(true);
  });
  pIn.addEventListener("input", () => render(true));
  for (const b of stops)
    b.addEventListener("click", () => {
      gIn.value = String(Math.round(Math.log10(Number(b.dataset.g)) * 100));
      render(true);
    });

  render(false);
}
