// SPDX-License-Identifier: AGPL-3.0-only
import { open } from "../system";

type RGB = readonly [number, number, number];
const mix = (a: RGB, b: RGB, t: number): RGB => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
const HOT: RGB = [0.92, 1, 0.98];
const CYAN: RGB = [0.21, 0.88, 0.82];
const BLUE: RGB = [0.17, 0.4, 1];
const VIOLET: RGB = [0.42, 0.3, 1];

// The hero tower's light at puzzle n (tower.ts openColour): near-white at the frontier, then cyan, blue, violet at #160.
function light(n: number): string {
  const h = Math.min(1, Math.max(0, (n - 71) / 89));
  const c = h < 0.12 ? mix(HOT, CYAN, h / 0.12) : h < 0.55 ? mix(CYAN, BLUE, (h - 0.12) / 0.43) : mix(BLUE, VIOLET, (h - 0.55) / 0.45);
  const k = (1 - 0.26 * h) * 255;
  return `rgb(${c.map((v) => Math.round(v * k)).join(" ")})`;
}

// The climb, flat: one bar per open puzzle at its own height, n/160 long like its rung in the hero, #71 at the foot.
export function mount(): void {
  const tower = document.querySelector<HTMLElement>("#close .climb-tower");
  if (!tower) return;
  const bars = open.map((p) => `<span class="climb-bar${p.n === 71 ? " hot" : ""}" style="--n: ${p.n}; --c: ${light(p.n)}"></span>`);
  tower.insertAdjacentHTML("afterbegin", bars.join(""));
}
