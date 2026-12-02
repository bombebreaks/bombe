// SPDX-License-Identifier: AGPL-3.0-only
// The #code section's log check, off the main thread. It is the agent's own checker (agent/src/check.ts, the code
// `node src/verify.ts` runs), here run on the bytes the page downloaded and on what it read from Robinhood Chain.
import { verifyDayLog } from "../../../agent/src/check.ts";
import type { Burn, Menu } from "../../../agent/src/picks/tally.ts";
import menuFile from "../../../agent/src/picks/menu.json";

export interface VerifyIn {
  id: number;
  /** The UTC day the page read the receipt and the burns for: the log must be that day's. */
  day: number;
  bytes: ArrayBuffer;
  /** undefined: no receipt to compare (a test run); null: the chain has none for that day. */
  receipt: { logHash: `0x${string}`; keysChecked: string; shares: number } | null | undefined;
  /** The day's Picked events read from chain, or null when burns are not checked. */
  burns: Burn[] | null;
}

export interface VerifySummary {
  day: number;
  date: string;
  puzzle: number;
  shareBits: number;
  blocks: number;
  keys: number;
  shares: number;
  seconds: number;
  burns: number;
  pick: number | null;
}

export type VerifyOut =
  | { t: "progress"; id: number; done: number; total: number }
  | { t: "done"; id: number; hash: string; issues: { part: string; message: string }[]; checked: string[]; summary: VerifySummary | null };

const post = (m: VerifyOut): void => self.postMessage(m);

self.onmessage = (e: MessageEvent<VerifyIn>): void => {
  const { id, day, bytes, receipt, burns } = e.data;
  let last = 0;
  const r = verifyDayLog(
    new Uint8Array(bytes),
    receipt === undefined ? undefined : receipt && { logHash: receipt.logHash, keysChecked: BigInt(receipt.keysChecked), shares: receipt.shares },
    {
      day,
      burns,
      // the menu this site was built with: a pick of its version must hold its exact wording
      menu: menuFile as Menu,
      progress: (done, total) => {
        const now = performance.now();
        if (done === total || now - last > 60) {
          last = now;
          post({ t: "progress", id, done, total });
        }
      },
    },
  );
  const log = r.log;
  let summary: VerifySummary | null = null;
  if (log && Array.isArray(log.blocks)) {
    // only read when the checks could walk it; a malformed file has failed already
    try {
      summary = {
        day: log.day,
        date: log.date,
        puzzle: log.puzzle,
        shareBits: log.share_bits,
        blocks: log.blocks.length,
        keys: log.totals.keys,
        shares: log.totals.shares,
        seconds: log.blocks.reduce((s, b) => s + b.seconds, 0),
        burns: Array.isArray(log.burns) ? log.burns.length : 0,
        pick: Array.isArray(log.picks) && log.picks.length ? Number((log.picks[0] as { option?: unknown }).option) : null,
      };
    } catch {
      summary = null;
    }
  }
  post({ t: "done", id, hash: r.hash, issues: r.issues, checked: r.checked, summary });
};
