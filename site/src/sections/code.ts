// SPDX-License-Identifier: AGPL-3.0-only
// #code. The Copy button puts the exact command on the clipboard. Where the clipboard is refused (an insecure origin,
// a denied permission) it selects the command instead, so it can still be copied by hand, and says so.
// "Check a day's log" runs the agent's own checker (agent/src/check.ts, the code `node agent/src/verify.ts` runs) in
// a worker, on the published log, its receipt on Robinhood Chain and the day's burns. Before the first log it checks
// the RTX 5090 test block, which was never anchored.
import { count } from "../system";
import { keysWord, onStatus, readCapped } from "../live";
import { addressUrl, burnsOf, DEPLOYED, isReceiptTx, readReceipt, txUrl } from "../onchain";
import type { VerifyIn, VerifyOut, VerifySummary } from "../workers/verify";
import menuFile from "../../../agent/src/picks/menu.json";
import type { Menu } from "../../../agent/src/picks/tally.ts";

export function mount(): void {
  mountCopy();
  mountVerify();
}

function mountCopy(): void {
  const button = document.querySelector<HTMLButtonElement>("#code .code-copy");
  const command = document.querySelector<HTMLElement>("#code .code-cmd code");
  const label = button?.querySelector("span");
  const status = document.querySelector<HTMLElement>("#code .code-status");
  if (!button || !command || !label || !status) return;

  let reset = 0;
  button.addEventListener("click", async () => {
    let copied = true;
    try {
      await navigator.clipboard.writeText((command.textContent ?? "").trim());
    } catch {
      copied = false;
      getSelection()?.selectAllChildren(command);
    }
    button.dataset["state"] = copied ? "copied" : "failed";
    label.textContent = copied ? "Copied" : "Copy failed";
    status.textContent = copied ? "Command copied." : "Copy failed. The command is selected; copy it by hand.";
    clearTimeout(reset);
    reset = window.setTimeout(
      () => {
        delete button.dataset["state"];
        label.textContent = "Copy";
        status.textContent = "";
      },
      copied ? 1800 : 3600,
    );
  });
}

// ---------------------------------------------------------------------------------------------
// Check a day's log

interface Source {
  key: string;
  label: string;
  url: string;
  date: string;
  file: string;
  /** The test run: no receipt, no burns. */
  test: boolean;
}

const TEST: Source = {
  key: "test",
  label: "RTX 5090 test · 30 Nov 2026",
  url: `${import.meta.env.BASE_URL}logs/test-rtx5090-2026-11-30.json`,
  date: "2026-11-30",
  file: "test-rtx5090-2026-11-30.json",
  test: true,
};

const MAX_BYTES = 16_000_000; // a day of two GPUs is about 1 MB
const PARTS = ["file", "receipt", "blocks", "shares", "burns"] as const;
type Row = (typeof PARTS)[number];
type State = "wait" | "pass" | "fail" | "skip";
const menu = menuFile as Menu;
const PART_NAME: Record<string, string> = { file: "the file", receipt: "the receipt", blocks: "the blocks", shares: "the shares", picks: "the burns", burns: "the burns" };

const dayOf = (date: string): number => Math.floor(Date.parse(`${date}T00:00:00Z`) / 86_400_000);
const longDate = (date: string): string =>
  new Date(`${date}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
const posted = (unix: number): string => {
  const d = new Date(unix * 1000);
  const date = d.toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" }).replace(" ", "\u00a0");
  return `${date} ${d.toISOString().slice(11, 16)}\u00a0UTC`;
};
// A message quotes what the file holds: cut short, so one huge field cannot make a huge panel.
const clip = (t: string | undefined): string | undefined => (t && t.length > 240 ? `${t.slice(0, 240)}…` : t);
const kb = (n: number): string => (n < 1_000_000 ? `${count(Math.max(1, Math.round(n / 1000)))}\u00a0KB` : `${(n / 1_000_000).toFixed(1)}\u00a0MB`);

function mountVerify(): void {
  const panel = document.getElementById("verify");
  if (!panel) return;
  // the panel's own markup (code.html)
  const sel = panel.querySelector<HTMLSelectElement>("#verify-day")!;
  const go = panel.querySelector<HTMLButtonElement>('[data-v="go"]')!;
  const sayEl = panel.querySelector<HTMLElement>('[data-v="say"]')!;
  const cli = panel.querySelector<HTMLElement>('[data-v="cli"]')!;
  const bar = panel.querySelector<HTMLElement>(".verify-bar")!;
  const rows = Object.fromEntries(
    PARTS.map((p) => {
      const div = panel.querySelector<HTMLElement>(`[data-row="${p}"]`)!;
      return [p, { div, dd: div.querySelector("dd")! }];
    }),
  ) as Record<Row, { div: HTMLElement; dd: HTMLElement }>;

  let sources: Source[] = [TEST];
  const receiptTx = new Map<string, string>();
  let runId = 0;
  let ran = false;
  let worker: Worker | null = null;
  const wanted = new URLSearchParams(location.search).get("log");

  const word: Record<State, string> = { wait: "", pass: "passed", fail: "failed", skip: "not checked" };
  function row(p: Row, state: State, ...parts: (string | Node)[]): void {
    const r = rows[p];
    r.div.dataset["state"] = state;
    if (state === "wait" && !parts.length) {
      const s = document.createElement("span");
      s.className = "pending";
      s.textContent = "···";
      r.dd.replaceChildren(s);
      return;
    }
    r.dd.replaceChildren(...parts);
    if (word[state]) {
      const v = document.createElement("span");
      v.className = "vh";
      v.textContent = ` (${word[state]})`;
      r.dd.append(v);
    }
  }
  const strong = (text: string): HTMLElement => Object.assign(document.createElement("b"), { textContent: text });
  const link = (text: string, href: string): HTMLAnchorElement => Object.assign(document.createElement("a"), { textContent: text, href, target: "_blank", rel: "noopener" });

  function reset(src: Source): void {
    for (const p of PARTS) row(p, "wait");
    bar.style.setProperty("--p", "0");
    sayEl.textContent = "";
    // a published day is downloaded first: the checker reads a file
    cli.textContent = src.test
      ? `npm ci --prefix agent && node agent/src/verify.ts --offline site/public/logs/${src.file}`
      : `curl -fsSO ${src.url} && npm ci --prefix agent && node agent/src/verify.ts ${src.file}`;
    go.disabled = false;
    go.textContent = "Check it";
  }

  function fill(): void {
    const keep = sel.value;
    sel.replaceChildren(...sources.map((s) => Object.assign(document.createElement("option"), { value: s.key, textContent: s.label })));
    sel.value = sources.some((s) => s.key === keep) ? keep : sources[0]!.key;
  }

  const current = (): Source => sources.find((s) => s.key === sel.value) ?? sources[0]!;

  // A button that goes busy loses the keyboard's focus; it comes back to the control that had it.
  let focused: Element | null = null;
  const refocus = (): void => {
    // a control that has just been disabled still holds focus a moment, then the browser drops it to the page
    const at = document.activeElement;
    if (at && at !== document.body && !(at as HTMLButtonElement).disabled) return;
    const back = focused instanceof HTMLElement && !(focused as HTMLButtonElement).disabled && focused.isConnected ? focused : go;
    back.focus({ preventScroll: true });
  };

  async function run(): Promise<void> {
    const src = current();
    const id = ++runId;
    ran = true;
    focused = document.activeElement;
    reset(src);
    go.disabled = true;
    go.textContent = "Checking…";
    try {
      // no redirects, and no more than a day log's size ever held in memory
      const r = await fetch(src.url, { credentials: "omit", redirect: "error", signal: AbortSignal.timeout(20_000) });
      if (!r.ok) throw new Error(`the log did not download (HTTP ${r.status})`);
      const file = await readCapped(r, MAX_BYTES).catch(() => {
        throw new Error("the file is far larger than a day log");
      });
      const bytes = file.buffer as ArrayBuffer;
      const size = file.byteLength;
      if (id !== runId) return;

      // The chain's side, read here and handed to the checker: the day's receipt and its Picked events.
      const day = dayOf(src.date);
      let receipt: VerifyIn["receipt"];
      let at: number | null = null;
      let burns: VerifyIn["burns"] = null;
      if (!src.test && DEPLOYED.receipts) {
        const rc = await readReceipt(DEPLOYED.receipts, day);
        receipt = rc && { logHash: rc.logHash, keysChecked: String(rc.keysChecked), shares: rc.shares };
        at = rc?.postedAt ?? null;
      }
      if (!src.test && DEPLOYED.picks) burns = await burnsOf(day);
      if (id !== runId) return;

      worker ??= new Worker(new URL("../workers/verify.ts", import.meta.url), { type: "module" });
      worker.onmessage = (e: MessageEvent<VerifyOut>) => {
        const m = e.data;
        if (m.id !== runId) return;
        if (m.t === "progress") {
          bar.style.setProperty("--p", String(m.total ? m.done / m.total : 1));
          row("shares", "wait", `${count(m.done)} of ${count(m.total)} checked`);
          return;
        }
        try {
          done(src, m, size, receipt, at, burns, day);
        } catch {
          // a reply the panel cannot paint must not leave it stuck on "Checking…"
          fail(id, "this page could not show the result");
        }
      };
      worker.onerror = () => fail(id, "the checker did not start in this browser");
      const msg: VerifyIn = { id, day, bytes, receipt, burns };
      worker.postMessage(msg, [bytes]); // handed over: bytes is empty from here on
    } catch (e) {
      fail(id, (e as Error).message || "the chain did not answer");
    }
  }

  function fail(id: number, why: string): void {
    if (id !== runId) return;
    sayEl.textContent = `The check could not run: ${why}. Nothing was judged; try again.`;
    go.disabled = false;
    go.textContent = "Check again";
    refocus();
  }

  function done(
    src: Source,
    m: Extract<VerifyOut, { t: "done" }>,
    size: number,
    receipt: VerifyIn["receipt"],
    at: number | null,
    burns: VerifyIn["burns"],
    day: number,
  ): void {
    const issue = (p: string): string | undefined => clip(m.issues.find((i) => i.part === p)?.message);
    // A part is passed only if the checker went all the way through it; one it stopped before is not checked.
    const through = (...parts: string[]): boolean => parts.every((p) => m.checked.includes(p));
    const sum: VerifySummary | null = m.summary;
    bar.style.setProperty("--p", "1");
    const notReached = "Not checked: the checker stopped before it, on what the other lines say";

    const f = issue("file");
    row("file", f ? "fail" : through("file") ? "pass" : "skip", strong(src.file), ` · ${kb(size)} · sha256 ${m.hash.slice(2, 10)}…${m.hash.slice(-6)}`, ...(f ? [` · ${f}`] : []));

    const rcIssue = issue("receipt");
    if (src.test) row("receipt", "skip", "None: a test run, never anchored on chain");
    else if (receipt === undefined) row("receipt", "skip", "Not checked: the receipts contract goes on chain with the launch");
    else if (rcIssue) row("receipt", "fail", rcIssue);
    else if (through("receipt")) row("receipt", "pass", `On Robinhood Chain${at ? `, posted ${posted(at)}` : ""}: same hash, same keys, same shares`);
    else row("receipt", "skip", notReached);

    const b = issue("blocks");
    if (b) row("blocks", "fail", b);
    else if (sum && through("blocks"))
      row("blocks", "pass", strong(count(sum.blocks)), sum.blocks === 1 ? ` block of #${sum.puzzle}, the one the public order gives for its step` : ` blocks of #${sum.puzzle}, each the one the public order gives for its step`);
    else row("blocks", "skip", notReached);

    const s = issue("shares");
    if (s) row("shares", "fail", s);
    else if (sum && through("shares")) row("shares", "pass", strong(`${count(sum.shares)} of ${count(sum.shares)}`), ` hash to ${sum.shareBits} or more zero bits`);
    else row("shares", "skip", notReached);

    const p = issue("picks") ?? issue("burns");
    if (src.test) row("burns", "skip", "None: burns open soon after the launch");
    else if (p) row("burns", "fail", p);
    else if (!sum || !through("picks")) row("burns", "skip", notReached);
    else {
      const pick = sum.pick === null ? null : menu.options.find((o) => o.id === sum.pick);
      const n = sum.burns;
      const listed = n === 0 ? "No burns that day" : `${count(n)} ${n === 1 ? "burn" : "burns"}`;
      if (burns === null) row("burns", "skip", listed, ": the burns on chain are checked once burns open", pick ? ` · pick: ${pick.title}` : "");
      else if (!through("burns")) row("burns", "skip", notReached);
      else row("burns", "pass", listed, n === 0 ? ", none on chain either" : n === 1 ? ", on chain as listed" : ", each one on chain as listed", pick ? ` · pick: ${pick.title}` : "");
    }

    const n = m.issues.length;
    const unchecked = PARTS.filter((x) => rows[x].div.dataset["state"] === "skip" && !(src.test && (x === "receipt" || x === "burns")));
    if (n) {
      // the lines above carry the details; the verdict names where they are
      const where = [...new Set(m.issues.map((i) => PART_NAME[i.part] ?? "the file"))];
      const list = where.length > 1 ? `${where.slice(0, -1).join(", ")} and ${where.at(-1)}` : where[0];
      const one = where.length === 1 && (where[0] === "the file" || where[0] === "the receipt");
      sayEl.textContent = `The check failed: ${list} ${one ? "does" : "do"} not hold. Each line above says why.`;
    } else if (src.test && sum && !unchecked.length) {
      sayEl.replaceChildren(`The test block checks out: ${count(sum.shares)} shares of ${sum.shareBits} or more zero bits, about 2`);
      const sup = document.createElement("sup");
      const say = document.createElement("span");
      say.className = "vh";
      say.textContent = " to the power of ";
      sup.append(say, String(Math.round(Math.log2(sum.keys))));
      sayEl.append(sup, ` keys of work on solved #${sum.puzzle}, in ${sum.seconds.toFixed(1)} s.`);
    } else if (sum && !src.test && (receipt === undefined || burns === null || unchecked.length)) {
      // what was not read, or not reached, is not a pass
      const missing = receipt === undefined ? (burns === null ? "its receipt and its burns" : "its receipt") : burns === null ? "its burns" : "every part";
      sayEl.textContent = `Partly checked: the log holds together (${keysWord(BigInt(sum.keys))} keys of #${sum.puzzle} on ${longDate(src.date)}), but this page could not check ${missing}.`;
    } else if (sum) {
      sayEl.textContent = `All checks pass: ${keysWord(BigInt(sum.keys))} keys of #${sum.puzzle}, searched on ${longDate(src.date)}.`;
      // the receipt's transaction comes from status.json: offered only once the chain says it posted this day
      const tx = receiptTx.get(src.key);
      const contract = DEPLOYED.receipts;
      if (receipt && contract) {
        const id = runId;
        void (tx ? isReceiptTx(tx, day).catch(() => false) : Promise.resolve(false)).then((ok) => {
          if (id !== runId) return;
          sayEl.append(" ", ok ? link("See the receipt on the explorer", txUrl(tx!)) : link("See BombeReceipts on the explorer", addressUrl(contract)), ".");
        });
      }
    } else sayEl.textContent = "The check could not read this log far enough to judge it.";
    go.disabled = false;
    go.textContent = "Check again";
    refocus();
  }

  // The published days, newest first, from status.json; the test run stays until the first log is out. A link from
  // the daily post (?log=YYYY-MM-DD#verify) checks that day as soon as it is listed.
  let linked = false;
  onStatus((st) => {
    if (!st.logs.length) return;
    const wasTest = sources[0]?.test === true;
    sources = [...st.logs].reverse().map((l, i) => {
      if (l.tx) receiptTx.set(l.date, l.tx);
      return { key: l.date, label: `${longDate(l.date)}${i === 0 ? " · latest" : ""}`, url: new URL(l.path, st.base).href, date: l.date, file: `day-${l.date}.json`, test: false };
    });
    fill();
    if (wanted && !linked && sources.some((s) => s.key === wanted)) {
      linked = true;
      sel.value = wanted;
      void run();
    } else if (wasTest) {
      // the first real list replaces the test run: show the latest day, re-checked if the test had been
      sel.value = sources[0]!.key;
      if (ran) void run();
      else reset(current());
    }
  });

  fill();
  reset(current());
  sel.addEventListener("change", () => {
    runId++; // a running check of another day is dropped
    reset(current());
  });
  go.addEventListener("click", () => void run());

  // runs once by itself when it comes into view, unless motion is reduced, a check already ran, or a linked day is
  // still on its way
  if (matchMedia("(prefers-reduced-motion: reduce)").matches || wanted) return;
  const io = new IntersectionObserver(
    (entries) => {
      if (!entries.some((e) => e.isIntersecting)) return;
      io.disconnect();
      if (!ran && !document.hidden) void run();
    },
    { threshold: 0.6 },
  );
  io.observe(panel.querySelector(".verify-rows")!);
}
