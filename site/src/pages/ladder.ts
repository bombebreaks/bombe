// SPDX-License-Identifier: AGPL-3.0-only
import "../style.css";
import "../system.css";
import "./ladder.css";
import snapshot from "../data/puzzles.json";
import { add, project, ray, scale, type Vec3 } from "../gl/math";
import { Stage } from "../gl/stage";
import { wireLive } from "../live";
import { wireCa } from "../ca";
import { watchReveals } from "../system";
import { smoothScroll } from "../smooth";
import { climbRail } from "../rail";
import { GEO, RUNGS, TARGET_RUNG, Tower, rungLen, rungY, type TowerState } from "../scenes/tower";
import { sections } from "./sections";

interface Puzzle {
  n: number;
  address: string;
  sats: number;
  solved: boolean;
}

const root = document.documentElement;
const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
const running = root.dataset["run"] === "live";
const puzzles: Puzzle[] = snapshot.puzzles;
const values = puzzles.map((p) => (p.solved ? 0 : p.sats / 1e8));
const openCount = puzzles.filter((p) => !p.solved).length;
const openBtc = values.reduce((a, b) => a + b, 0);

function fill(selector: string, text: string): void {
  for (const el of document.querySelectorAll<HTMLElement>(selector)) el.textContent = text;
}
fill("[data-open-btc]", Math.floor(openBtc).toString());
fill("[data-open-count]", openCount.toString());
fill("[data-solved-count]", (RUNGS - openCount).toString());
for (const el of document.querySelectorAll<HTMLElement>(".glow-num")) el.dataset["glow"] = el.textContent ?? "";
for (const el of document.querySelectorAll<HTMLElement>("[data-btc]")) {
  const p = puzzles[Number(el.dataset["btc"]) - 1];
  if (p) el.textContent = (p.sats / 1e8).toFixed(3);
}

const clamp01 = (x: number): number => Math.min(1, Math.max(0, x));
const cubicOut = (x: number): number => 1 - Math.pow(1 - clamp01(x), 3);
const sineInOut = (x: number): number => 0.5 - 0.5 * Math.cos(Math.PI * clamp01(x));
// CSS's cubic-bezier(x1, y1, x2, y2), for the beats that run in script.
function bezier(x1: number, y1: number, x2: number, y2: number): (x: number) => number {
  const at = (a: number, b: number, t: number): number => 3 * a * t * (1 - t) ** 2 + 3 * b * t * t * (1 - t) + t ** 3;
  return (x) => {
    const v = clamp01(x);
    let lo = 0, hi = 1, t = v;
    for (let i = 0; i < 24; i++) {
      t = (lo + hi) / 2;
      if (at(x1, x2, t) < v) lo = t;
      else hi = t;
    }
    return at(y1, y2, t);
  };
}
// The pull-back: it holds on the >_ for a beat, then spends most of its time arriving.
const pullBack = bezier(0.62, 0, 0.16, 1);

const hero = document.querySelector<HTMLElement>(".hero");
const canvas = document.querySelector<HTMLCanvasElement>("canvas.stage");
const tip = document.querySelector<HTMLElement>(".tip");
const labels = Array.from(document.querySelectorAll<HTMLElement>("[data-rung]"));
const state: TowerState = { wave: 0, intro: 0, agent: 0, lift: 0, hover: 0, scan: -1, cursor: 0 };
const tower = new Tower(state, values);
let pointer: [number, number] | null = null;

// Where each label hangs in the world: just past a rung's right end, or above the 256-bit line.
function anchor(n: number): Vec3 {
  if (n > RUNGS) return [0, GEO.y256 + 0.07, 0];
  if (n < TARGET_RUNG) return [-0.12, -0.2, 0]; // the buried, solved rungs: named once, under the floor by the rail
  return [rungLen(n) + 0.05, rungY(n), 0];
}

function place(w: number, h: number): void {
  const cam = tower.camera;
  if (!cam) return;
  for (const el of labels) {
    const at = project(cam, anchor(Number(el.dataset["rung"])), w, h);
    if (at) el.style.transform = `translate3d(${at[0].toFixed(1)}px, ${at[1].toFixed(1)}px, 0) translateY(-50%)`;
  }
}

function pick(w: number, h: number): void {
  const cam = tower.camera;
  if (!cam || !tip || !pointer) return;
  const r = ray(cam, pointer[0], pointer[1], w, h);
  const t = -r.o[2] / r.d[2];
  const p = add(r.o, scale(r.d, t));
  const n = Math.round((p[1] - GEO.base) / GEO.pitch) + 1;
  const hit = puzzles[n - 1];
  if (!hit || t <= 0 || p[0] < -0.3 || p[0] > rungLen(n) + 0.1) {
    state.hover = 0;
    tip.classList.remove("on");
    return;
  }
  if (state.hover !== n) {
    state.hover = n;
    const btc = hit.solved ? "solved" : `${(hit.sats / 1e8).toFixed(3)} BTC`;
    tip.innerHTML = `<b>#${n}</b> <span class="${hit.solved ? "" : "hot"}">${btc}</span><br>2<sup>${n - 1}</sup> keys &middot; ${hit.address.slice(0, 6)}&hellip;${hit.address.slice(-5)}`;
  }
  const at = project(cam, anchor(n), w, h);
  if (at) tip.style.transform = `translate3d(${at[0].toFixed(1)}px, ${at[1].toFixed(1)}px, 0) translateY(-50%)`;
  tip.classList.add("on");
}

function run(): void {
  if (!canvas || !hero) return;
  try {
    const stage = new Stage(canvas, still, tower, {
      tilt: [6, 2.5],
      bloom: [0.011, 0.05],
      mix: [0.38, 0.5],
      threshold: 0.06,
      ground: [0, 0, 0],
      filmic: true,
    });
    hero.addEventListener("pointermove", (e) => {
      const r = canvas.getBoundingClientRect();
      pointer = [e.clientX - r.left, e.clientY - r.top];
    });
    hero.addEventListener("pointerleave", () => {
      pointer = null;
      state.hover = 0;
      tip?.classList.remove("on");
    });

    // The opening runs on one clock, in ms from the first frame after shader warm-up. The tower's beats are set here;
    // the words' beats are CSS animations that start on the same frame (html.go), each with its own --at.
    //   0     the agent's >_ lights up out of the dark, close, over its reflection
    //   380   the solved rungs light under the glass
    //   620   the cursor blinks and the camera starts to pull back
    //   760   #71 lights, and the light climbs to #160 (2060), then the 256-bit line (2500)
    //   1350  the headline rises line by line; the lede, buttons, nav and rail follow
    //   2000  labels fade in as the camera lands (2760); 3400 everything is settled
    const OPEN_END = 3400;
    // Labels come in once the camera has nearly landed, so none slides across the window on its way.
    const lag = matchMedia("(max-width: 960px), (orientation: portrait)").matches ? 300 : 0;
    const LABEL_AT: Record<string, number> = { "71": 2000 + lag, "36": 2100 + lag, "160": 2250 + lag, "257": 2550 };
    const opening = (a: Animation): boolean => a instanceof CSSAnimation && a.animationName.startsWith("open-");
    const frozen = import.meta.env.DEV ? Number(new URLSearchParams(location.search).get("open") ?? Number.NaN) : Number.NaN;
    let clock = -1;
    let last = 0;
    let rate = 1;
    let done = still;
    const finish = (): void => {
      done = true;
      rate = 1;
      state.wave = 200;
      state.intro = 1;
      state.agent = 1;
      for (const el of labels) el.style.opacity = "";
      root.classList.add("go", "settled");
    };
    // Any input plays the rest of the opening five times as fast: it lands in a moment, it never cuts.
    const hurry = (): void => {
      if (done || rate !== 1 || Number.isFinite(frozen)) return;
      if (clock < 0) return finish(); // input before the first frame: the reader is already busy, skip the opening
      rate = 5;
      for (const a of document.getAnimations()) if (opening(a)) a.updatePlaybackRate(5);
    };
    // A page opened partway down (a restored scroll, a link to a section) has no opening: the hero is not in view.
    if (still || scrollY > innerHeight * 0.3) finish();
    else {
      for (const type of ["keydown", "wheel", "touchstart", "pointerdown"]) addEventListener(type, hurry, { passive: true });
      // a reload that restores the scroll, or a link straight to a section: the hero is not in view, skip the opening
      addEventListener("scroll", () => { if (!done && rate === 1 && scrollY > innerHeight * 0.3) finish(); }, { passive: true });
    }
    let size: [number, number] = [canvas.clientWidth, canvas.clientHeight];
    let heroH = hero.offsetHeight;
    new ResizeObserver(() => {
      size = [canvas.clientWidth, canvas.clientHeight];
      heroH = hero.offsetHeight;
    }).observe(hero);
    let warm = 0;
    stage.onFrame = (now) => {
      if (clock < 0) {
        if (++warm < 3) return;
        clock = 0;
        last = now;
        // the hero's first frames came late (it was out of view, or the GPU stalled) and the words are already in by
        // their failsafe: never replay an opening over them
        if (now > 3200 && !done) finish();
        root.classList.add("go");
        // dev only, ?open=<ms>: hold the whole opening at that moment, words and all, to check it frame by frame
        if (Number.isFinite(frozen)) for (const a of document.getAnimations()) if (opening(a)) { a.pause(); a.currentTime = frozen; }
      }
      clock += Math.min(100, now - last) * rate;
      last = now;
      const t = Number.isFinite(frozen) ? frozen : clock;
      if (!done) {
        state.agent = cubicOut(t / 520);
        state.wave =
          t < 760 ? 70 * clamp01((t - 380) / 380)
          : t < 2060 ? 70 + 90 * sineInOut((t - 760) / 1300)
          : 160 + 40 * cubicOut((t - 2060) / 440);
        state.intro = pullBack((t - 620) / 2140);
        for (const el of labels) el.style.opacity = cubicOut((t - (LABEL_AT[el.dataset["rung"] ?? ""] ?? 0)) / 520).toFixed(3);
        if (t >= OPEN_END && !Number.isFinite(frozen)) finish();
      }
      state.cursor = running || still ? 1 : t % 1100 < 600 ? 1 : 0; // reduced motion: a steady cursor
      state.scan = running ? (still ? 0.5 : (t / 2600) % 1) : -1; // reduced motion: the scan head holds mid-rung
      state.lift = still || heroH === 0 ? 0 : clamp01(scrollY / heroH);
      place(size[0], size[1]);
      if (pointer) pick(size[0], size[1]);
    };
    stage.start();
  } catch (err) {
    root.classList.add("no-gl", "go", "settled");
    console.warn("ladder falls back to the still image:", err);
  }
}

run();
wireLive();
wireCa();
smoothScroll();

// The nav floats over the hero at the top of the page. Once the page moves, it stands on the ground, so no text
// (the hero's own buttons on a phone, then every section) ever runs beneath the links.
const nav = document.querySelector<HTMLElement>(".nav");
if (nav) {
  const ground = (): void => void nav.classList.toggle("solid", scrollY > 8);
  addEventListener("scroll", ground, { passive: true });
  ground();
}

// The compact menu (1100px and below): choosing a section closes it and the link's own jump takes the page there. The
// link lets go of focus first, so closing does not hand focus back to the menu button and Tab carries on from there.
const menu = document.querySelector<HTMLElement>("#menu");
if (menu && "hidePopover" in menu) {
  const close = (): void => {
    if (menu.matches(":popover-open")) menu.hidePopover();
  };
  menu.addEventListener("click", (e) => {
    const link = e.target instanceof Element ? e.target.closest("a") : null;
    if (!link) return;
    link.blur();
    close();
  });
  // Tabbing out of the panel closes it, so it never hangs over the page while focus is somewhere else.
  menu.addEventListener("focusout", (e) => {
    const to = e.relatedTarget;
    if (to instanceof Element && (menu.contains(to) || to.closest(".menu-btn"))) return;
    close();
  });
  // Past 1100px the links are inline again and the button is gone: an open panel must not stay behind.
  matchMedia("(min-width: 1101px)").addEventListener("change", (e) => {
    if (e.matches) close();
  });
}

for (const [path, section] of Object.entries(sections)) {
  try {
    section.mount?.();
  } catch (err) {
    console.error(`section ${path} failed to mount:`, err); // one broken section must not take the page down
  }
}
watchReveals();
climbRail();
document.querySelector<HTMLElement>(`[data-rung="${TARGET_RUNG}"]`)?.classList.add("target");
