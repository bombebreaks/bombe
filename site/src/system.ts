// SPDX-License-Identifier: AGPL-3.0-only
import snapshot from "./data/puzzles.json";

export interface Puzzle {
  n: number; // puzzle number: its key lies in [2^(n-1), 2^n)
  address: string;
  sats: number; // confirmed balance at the snapshot
  solved: boolean;
}

// The 160 puzzles as read from chain by scripts/puzzles.py; `block` is the height the balances were read at.
export const puzzles: readonly Puzzle[] = snapshot.puzzles;
export const snapshotBlock: number = snapshot.block;
export const open = puzzles.filter((p) => !p.solved);
export const openBtc = open.reduce((a, p) => a + p.sats, 0) / 1e8;
// Puzzles above #70 whose public key the creator exposed in 2019 (every fifth one): kangaroo targets.
export const exposed = (n: number): boolean => n > 70 && n % 5 === 0;

// Keys a second for one GPU: Bombe's engine on one RTX 5090 in the live search, the median of the 145 full 2^40
// blocks in day 1's log (2026-12-03) after that day's kept kernel change: 184.7 s a block, 5,951 Mkeys/s (the
// 30 Nov release bench was 4,063).
// The static numbers in odds.html, crack.html and faq.html are this rate's; change them with it.
export const GPU_RATE = 5.951e9;

export const btc = (sats: number, digits = 3): string => (sats / 1e8).toFixed(digits);
export const count = (n: number): string => new Intl.NumberFormat("en-US").format(n);

// Blocks marked data-reveal rise once as they enter, headings marked data-rise come up out of their own floor, and
// rungs marked data-fill draw their light at the same moment.
export function watchReveals(scope: ParentNode = document): void {
  const io = new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        if (!e.isIntersecting) continue;
        e.target.classList.add("in");
        io.unobserve(e.target);
      }
    },
    { rootMargin: "0px 0px -4% 0px", threshold: 0 },
  );
  for (const el of scope.querySelectorAll("[data-reveal], [data-rise], .rung[data-fill]")) io.observe(el);
}
