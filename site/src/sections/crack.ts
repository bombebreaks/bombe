// SPDX-License-Identifier: AGPL-3.0-only
// #crack: the visitor's browser brute-forces a puzzle that was solved long ago and is empty now, live, in a Web
// Worker created on the first run. Only these puzzles, never an address or key typed in.
import { count, GPU_RATE as GPU, puzzles, type Puzzle } from "../system";
import type { CrackIn, CrackOut, CrackTick } from "../workers/crack";

const CHOICES = [16, 18, 19, 20];
const DEFAULT = 18;
const YEAR = 31_557_600;
const KEYS71 = 2 ** 70;

type State = "idle" | "run" | "pause" | "found" | "fail";

const hex = (k: bigint): string => "0x" + k.toString(16).toUpperCase();

const seconds = (ms: number): string => {
  const s = ms / 1000;
  return s < 60 ? `${s.toFixed(1)} s` : `${Math.floor(s / 60)} min ${String(Math.floor(s % 60)).padStart(2, "0")} s`;
};

function years(y: number): string {
  const unit = ([[1e12, "trillion"], [1e9, "billion"], [1e6, "million"]] as const).find(([d]) => y >= d);
  const v = unit ? `${count(Number((y / unit[0]).toPrecision(2)))}\u00a0${unit[1]}` : count(Number(y.toPrecision(2)));
  return `about ${v}\u00a0years${y > 13.8e9 ? ", longer than the universe has existed" : ""}`;
}

const gpuTime = (keys: number): string => {
  const t = keys / GPU;
  return t < 1e-3 ? `${Math.max(1, Math.round(t * 1e6))}\u00a0microseconds` : `${(t * 1e3).toFixed(1)}\u00a0milliseconds`;
};

// the bar light across the bit strip: cold blue, cyan, white tip
const STOPS = [
  [0, [42, 91, 255]],
  [0.62, [53, 224, 208]],
  [1, [230, 255, 251]],
] as const;
function lightAt(t: number): string {
  const i = t <= STOPS[1][0] ? 0 : 1;
  const [a, ca] = STOPS[i];
  const [b, cb] = STOPS[i + 1]!;
  const f = (t - a) / (b - a);
  return `rgb(${ca.map((c, j) => Math.round(c + (cb[j]! - c) * f)).join(" ")})`;
}

export function mount(): void {
  const root = document.querySelector<HTMLElement>("#crack");
  if (!root) return;
  const rigEl = root.querySelector<HTMLElement>(".cr-rig");
  if (!rigEl) return;
  const rig: HTMLElement = rigEl;
  const el = (k: string): HTMLElement => root.querySelector<HTMLElement>(`[data-cr="${k}"]`)!;
  const pick = root.querySelector<HTMLElement>(".cr-pick")!;
  const bitsEl = root.querySelector<HTMLOListElement>(".cr-bits")!;
  const go = el("go") as HTMLButtonElement;
  const reset = el("reset") as HTMLButtonElement;
  const say = el("say");

  // solved and empty, read from the chain snapshot; anything else is dropped
  const list = CHOICES.map((n) => puzzles.find((p) => p.n === n)).filter(
    (p): p is Puzzle => !!p && p.solved && p.sats === 0,
  );
  let cur = list.find((p) => p.n === DEFAULT) ?? list[0];
  if (!cur) {
    rig.hidden = true;
    return;
  }

  let state: State = "idle";
  let worker: Worker | null = null;
  let id = 0;
  let autoPaused = false;
  let bits: HTMLLIElement[] = [];
  let lastSay = 0;
  let quiet = true; // nothing to announce until the visitor presses a control: the auto-run stays silent
  let sayTimer = 0;

  // at most one announcement a second; the latest one wins
  const announce = (s: string): void => {
    if (quiet) return;
    clearTimeout(sayTimer);
    sayTimer = window.setTimeout(
      () => {
        say.textContent = s;
        lastSay = performance.now();
      },
      Math.max(0, lastSay + 1000 - performance.now()),
    );
  };

  const total = (p: Puzzle): number => 2 ** (p.n - 1);
  const from = (p: Puzzle): bigint => 1n << BigInt(p.n - 1);

  const buttons = list.map((p) => {
    const b = document.createElement("button");
    b.type = "button";
    b.setAttribute("aria-pressed", String(p === cur));
    b.append(`#${p.n} `);
    const c = document.createElement("span");
    c.textContent = `${count(total(p))} keys`;
    b.append(c);
    b.addEventListener("click", () => {
      select(p);
      start();
    });
    pick.append(b);
    return b;
  });

  function showKey(k: bigint): void {
    el("key").textContent = hex(k);
    const s = k.toString(2);
    bits.forEach((li, i) => li.classList.toggle("on", s[i] === "1"));
  }

  function paintStart(): void {
    const p = cur!;
    rig.style.setProperty("--p", "0");
    showKey(from(p));
    el("tried").textContent = "0";
    el("rate").textContent = "waiting";
    el("time").textContent = "0.0 s";
    el("k").textContent = hex(from(p));
    // placeholders as long as the values they stand for (the font is monospaced), so nothing re-wraps when they land
    el("pub").textContent = "\u00b7".repeat(66);
    el("hash").textContent = "\u00b7".repeat(40);
    el("pub").classList.add("pending");
    el("hash").classList.add("pending");
    el("verdict").textContent = "The two hashes must match exactly. One key in the range does.";
    el("more").textContent = "It was solved long ago; its address is empty.";
  }

  function select(p: Puzzle): void {
    if (p !== cur) {
      cur = p;
      el("target").textContent = "\u00b7".repeat(40);
      el("target").classList.add("pending");
    }
    halt();
    buttons.forEach((b, i) => b.setAttribute("aria-pressed", String(list[i] === p)));
    for (const s of root!.querySelectorAll('[data-cr="n"]')) s.textContent = `#${p.n}`;
    el("bits").textContent = String(p.n);
    el("total").textContent = count(total(p));
    el("from").textContent = hex(from(p));
    el("to").textContent = hex((from(p) << 1n) - 1n);
    const a = el("addr") as HTMLAnchorElement;
    a.textContent = p.address;
    a.href = `https://blockstream.info/address/${p.address}`;
    bits = Array.from({ length: p.n }, (_, i) => {
      const li = document.createElement("li");
      li.style.setProperty("--c", lightAt(p.n === 1 ? 1 : i / (p.n - 1)));
      return li;
    });
    bitsEl.replaceChildren(...bits);
    paintStart();
    setState("idle");
  }

  function setState(s: State): void {
    state = s;
    rig.dataset["state"] = s;
    go.textContent = { idle: "Start", run: "Pause", pause: "Resume", found: "Run again", fail: "Try again" }[s];
    reset.disabled = s === "idle";
    const n = `#${cur!.n}`;
    const head = el("head");
    if (s === "idle") head.textContent = `Press Start to search puzzle ${n}.`;
    if (s === "run") head.textContent = `Searching puzzle ${n} from ${hex(from(cur!))} up.`;
    if (s === "pause") head.textContent = `Paused at key ${el("key").textContent}.`;
    if (s === "fail") {
      head.textContent = "This browser could not run the search.";
      el("more").textContent = "Reload the page to try again.";
    }
    if (s !== "found") announce(head.textContent ?? "");
  }

  function tick(t: CrackTick): void {
    const p = cur!;
    rig.style.setProperty("--p", String(Math.min(1, t.tried / total(p))));
    const k = BigInt("0x" + t.key);
    showKey(k);
    el("k").textContent = hex(k);
    el("pub").textContent = t.pub;
    el("hash").textContent = t.hash;
    el("pub").classList.remove("pending");
    el("hash").classList.remove("pending");
    el("tried").textContent = count(t.tried);
    el("time").textContent = seconds(t.ms);
    if (t.ms > 300) {
      const rate = (t.tried / t.ms) * 1000;
      el("rate").textContent = `${count(Math.round(rate))} keys/s`;
      el("slow").textContent = years(KEYS71 / rate / YEAR);
    }
  }

  function found(t: CrackTick): void {
    tick(t);
    setState("found");
    const key = hex(BigInt("0x" + t.key));
    const head = `Found: key ${key}, after ${count(t.tried)} keys in ${seconds(t.ms)}.`;
    el("head").textContent = head;
    el("verdict").textContent = `They match. ${key} is puzzle #${cur!.n}'s key.`;
    const sup = document.createElement("sup");
    const vh = document.createElement("span");
    vh.className = "vh";
    vh.textContent = "to the power of ";
    sup.append(vh, "70");
    el("more").replaceChildren(
      `It was solved long ago; its address is empty. One RTX\u00a05090 would try those ${count(t.tried)}\u00a0keys in ${gpuTime(t.tried)}. #71 has 2`,
      sup,
      `\u00a0keys: ${years(KEYS71 / GPU / YEAR)} for that GPU.`,
    );
    announce(`${head} One RTX 5090 would take ${gpuTime(t.tried)}.`);
  }

  function onMessage(e: MessageEvent<CrackOut>): void {
    const m = e.data;
    if (m.id !== id) return; // from a run that was reset or replaced
    if (m.t === "ready") {
      el("target").textContent = m.target;
      el("target").classList.remove("pending");
    }
    else if (m.t === "tick") {
      if (state === "run") tick(m); // a tick already on its way when the visitor paused stays out
    }
    else if (m.t === "found") found(m);
    else setState("fail");
  }

  const send = (m: CrackIn): void => worker?.postMessage(m);

  function start(): void {
    try {
      worker ??= new Worker(new URL("../workers/crack.ts", import.meta.url), { type: "module" });
    } catch {
      setState("fail");
      return;
    }
    worker.onmessage = onMessage;
    worker.onerror = () => setState("fail");
    id++; // one search at a time: the worker drops any run before this one
    autoPaused = false;
    paintStart();
    send({ t: "start", id, n: cur!.n, address: cur!.address });
    setState("run");
  }

  // stop whatever runs, back to the start of the range
  function halt(): void {
    id++;
    autoPaused = false;
    send({ t: "reset" });
  }

  go.addEventListener("click", () => {
    if (state === "run") {
      send({ t: "pause" });
      autoPaused = false;
      setState("pause");
    } else if (state === "pause") {
      send({ t: "resume" });
      setState("run");
    } else start();
  });

  reset.addEventListener("click", () => select(cur!));

  // a hidden tab pauses the search, and showing it again resumes what the tab paused
  document.addEventListener("visibilitychange", () => {
    if (document.hidden && state === "run") {
      send({ t: "pause" });
      setState("pause");
      autoPaused = true;
    } else if (!document.hidden && autoPaused && state === "pause") {
      autoPaused = false;
      send({ t: "resume" });
      setState("run");
    }
  });

  select(cur);
  // capture runs before the buttons' own handlers, so the visitor's first press is already announced
  rig.addEventListener("click", (e) => {
    if ((e.target as Element).closest("button")) quiet = false;
  }, true);

  // runs once by itself when its rung is fully in view, unless motion is reduced (the rung, not the whole rig: the
  // stacked rig is taller than a sideways phone, so a share of it may never be visible)
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const io = new IntersectionObserver(
    (entries) => {
      if (!entries.some((e) => e.isIntersecting)) return;
      io.disconnect();
      if (state === "idle" && !document.hidden) start();
    },
    { threshold: 1 },
  );
  io.observe(root.querySelector(".cr-range")!);
}
