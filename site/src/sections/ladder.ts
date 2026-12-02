// SPDX-License-Identifier: AGPL-3.0-only
// #ladder: Distance to Satoshi. A key-size control moves a what-if pin along the 0-256 meter and reads out, live, what
// one GPU running kangaroo would need for a key that size, from the project's own figure (100 bits in about a week).
import { count } from "../system";

const WEEK = 604_800;
const RATE = 2 ** 51 / WEEK; // kangaroo steps a second, one GPU: about 3.7 billion
const YEAR = 365.25 * 86400;
const UNIVERSE = 13.8e9; // years
const MIN = 40;
const MAX = 256;

const steps = (n: number): number => 2 ** (n / 2 + 1);
const seconds = (n: number): number => steps(n) / RATE;

const sig = (x: number): number => Number(x.toPrecision(2));
const unit = (v: number, u: string): string => `about ${count(v)} ${u}${v === 1 ? "" : "s"}`;

type Part = string | { sup: string };

const WORDS: [number, string][] = [
  [1e18, "quintillion"],
  [1e15, "quadrillion"],
  [1e12, "trillion"],
  [1e9, "billion"],
  [1e6, "million"],
];

// 2.3 million, 43 quintillion, then 2.3 × 10^30; the word is picked by the rounded value, so 999.6 quadrillion reads
// as 1 quintillion
function big(x: number): Part[] {
  const r = sig(x);
  if (r >= 1e21) {
    const e = Math.floor(Math.log10(x));
    let m = sig(x / 10 ** e);
    let k = e;
    if (m >= 10) {
      m /= 10;
      k += 1;
    }
    return [`${m} × 10`, { sup: String(k) }];
  }
  for (const [v, w] of WORDS) if (r >= v) return [`${sig(x / v)} ${w}`];
  return [count(r)];
}

// time units: milliseconds up to years with separators, then words, then powers of ten. Each unit is judged by its
// rounded value, so 59.7 seconds reads as 1 minute, never 60 seconds, and nothing is rounded twice.
function fmtTime(s: number): Part[] {
  const ms = sig(s * 1000);
  if (ms < 1000) return [unit(ms, "millisecond")];
  const sec = sig(s);
  if (sec < 60) return [unit(sec, "second")];
  const min = sig(s / 60);
  if (min < 60) return [unit(min, "minute")];
  const h = sig(s / 3600);
  if (h < 24) return [unit(h, "hour")];
  const d = sig(s / 86400);
  if (d < 365) return [unit(d, "day")];
  const y = sig(s / YEAR);
  if (y < 1e6) return [unit(y, "year")];
  return ["about ", ...big(s / YEAR), " years"];
}

// where a key of n bits lands among the meter's marks
function verdict(n: number): string {
  const beyond = seconds(n) / YEAR > UNIVERSE ? " Longer than the universe has existed: about 13.8 billion years." : "";
  if (n < 90) return "Below one GPU's estimate band, which starts at 90 bits.";
  if (n <= 100) return "Inside one GPU's estimate band: hours to about a week.";
  if (n < 135) return "Past one GPU's estimate band, below #135.";
  if (n === 135) return "The size of #135's key, which someone else found in July 2026.";
  if (n < 140) return "Between #135, solved in July 2026, and #140.";
  if (n === 140) return "The size of #140's key: the lowest open puzzle with a public key.";
  if (n < 160) return "Between #140 and #160, the biggest puzzle.";
  if (n === 160) return "The size of #160's key: the biggest puzzle, 16 BTC.";
  if (n < 256) return `Past #160, the biggest puzzle.${beyond}`;
  return `The size of Satoshi's keys.${beyond}`;
}

function put(el: Element, parts: Part[]): void {
  el.replaceChildren(
    ...parts.map((p) => {
      if (typeof p === "string") return p;
      const s = document.createElement("sup");
      const v = document.createElement("span");
      v.className = "vh";
      v.textContent = " to the power of ";
      s.append(v, p.sup);
      return s;
    }),
  );
}

const flat = (parts: Part[]): string => parts.map((p) => (typeof p === "string" ? p : ` to the power of ${p.sup}`)).join("");

export function mount(): void {
  const root = document.getElementById("ladder");
  const input = root?.querySelector<HTMLInputElement>("#ld-bits");
  if (!root || !input) return;

  const one = (k: string): HTMLElement | null => root.querySelector<HTMLElement>(`[data-o="${k}"]`);
  const pin = root.querySelector<HTMLElement>(".ld-pin");
  const stops = [...root.querySelectorAll<HTMLButtonElement>(".ld-stops button")];

  // the longest thing the verdict ever says, held invisibly in the same cell so the panel never changes height
  let longest = "";
  for (let n = MIN; n <= MAX; n++) if (verdict(n).length > longest.length) longest = verdict(n);
  const sizer = one("sizer");
  if (sizer) sizer.textContent = longest;

  let sayTimer = 0;
  let lastSay = 0;
  const say = (text: string): void => {
    // at most one announcement a second, and only the latest
    window.clearTimeout(sayTimer);
    const wait = Math.max(0, 1000 - (performance.now() - lastSay));
    sayTimer = window.setTimeout(() => {
      lastSay = performance.now();
      const el = one("say");
      if (el) el.textContent = text;
    }, Math.max(wait, 400));
  };

  function render(announce: boolean): void {
    const n = Math.min(MAX, Math.max(MIN, Math.round(Number(input!.value))));
    const exp = n / 2 + 1;
    const time = fmtTime(seconds(n));
    const work = big(steps(n));

    input!.parentElement!.style.setProperty("--v", ((n - MIN) / (MAX - MIN)).toFixed(4));
    input!.setAttribute("aria-valuetext", `${n} bits`);
    for (const b of stops) b.setAttribute("aria-pressed", String(Number(b.dataset.b) === n));
    pin?.style.setProperty("--n", String(n));

    one("bits")!.textContent = `${n} bits`;
    one("tag")!.textContent = `${n}-bit key`;
    put(one("pow")!, ["2", { sup: String(exp) }]);
    put(one("steps")!, ["about ", ...work]);
    put(one("time")!, time);
    one("verdict")!.textContent = verdict(n);

    if (announce) say(`${n}-bit key: about 2 to the power of ${exp} kangaroo steps, ${flat(time)} on one GPU, estimated.`);
  }

  input.addEventListener("input", () => render(true));
  for (const b of stops)
    b.addEventListener("click", () => {
      input.value = b.dataset.b ?? "100";
      render(true);
    });

  render(false);
}
