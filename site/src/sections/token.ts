// SPDX-License-Identifier: AGPL-3.0-only
// #token: the boost as a what-if, and the burn that picks the agent's next work.
// The boost: a day's trading volume in, the GPU lamps out: the second lights once the volume passes $10,000. Volume
// only; burns never buy GPU time. Until the launch there is no real volume to show.
// The picks: the fixed menu (agent/src/picks/menu.json, the very wording the agent is given), today's burns read
// straight from BombePicks' events and tallied by the agent's own tally, and a burn sent from the visitor's wallet:
// approve, then pick. Before the contracts exist the menu is shown as it will be offered.
import { count, open } from "../system";
import menuFile from "../../../agent/src/picks/menu.json";
import { tally } from "../../../agent/src/picks/tally.ts";
import type { Burn, Menu, MenuOption } from "../../../agent/src/picks/tally.ts";
import {
  account,
  allowance,
  balanceOf,
  burnsOf,
  CHAIN,
  declined,
  DEPLOYED,
  encode,
  errText,
  ethBalance,
  findWallets,
  isAddress,
  mined,
  txState,
  optionOpen,
  PICKED,
  picksToken,
  sendTx,
  short,
  tokenDecimals,
  txUrl,
  useChain,
  walletChain,
} from "../onchain";
import type { Address, Eip1193, Hex, RawLog, Wallet } from "../onchain";

const BOOST = 10_000;
const MAX = 50_000;
const usd = (v: number): string => `$${count(v)}`;

export function mount(): void {
  const root = document.getElementById("token");
  const vIn = root?.querySelector<HTMLInputElement>("#token-vol");
  if (!root || !vIn) return;
  const one = (k: string): HTMLElement | null => root.querySelector<HTMLElement>(`[data-o="${k}"]`);

  // the lowest open puzzle, read from the snapshot, never typed
  const next = one("next");
  const low = open.reduce((m, p) => Math.min(m, p.n), Infinity);
  if (next && Number.isFinite(low)) next.textContent = `#${low}`;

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
    const v = Math.min(MAX, Math.max(0, Math.round(Number(vIn!.value))));
    const boost = v > BOOST;
    vIn!.parentElement!.style.setProperty("--v", String(v / MAX));
    vIn!.setAttribute("aria-valuetext", `${usd(v)}, ${boost ? "two GPUs" : "one GPU"}`);
    one("vol")!.textContent = usd(v);
    one("lamp2")!.classList.toggle("on", boost);
    one("state2")!.textContent = boost ? "on for 24 hours" : "off";
    const rule = boost
      ? `Past ${usd(BOOST)}: a second GPU joins for the next 24 hours.`
      : v === BOOST
        ? `At ${usd(BOOST)}. Pass it and a second GPU joins.`
        : `${usd(BOOST - v)} short of a boost. One GPU runs around the clock.`;
    one("rule")!.textContent = rule;
    if (announce) say(`${usd(v)} in 24 hours. ${rule}`);
  }

  vIn.addEventListener("input", () => render(true));
  render(false);

  const picks = root.querySelector<HTMLElement>(".picks");
  if (picks) mountPicks(picks);
}

// ---------------------------------------------------------------------------------------------
// The picks

// One line under each title: what that day actually does. The titles are the menu's own words; these add what a
// burner needs to know, above all that a target day never moves the search off #71.
const ABOUT: Record<number, string> = {
  1: "The search stays on #71. The day gets the kernel ready for #72.",
  2: "A study day: what a passphrase search could reuse from the kernel, and what it would cost.",
  3: "A study day: which of the kernel's field and point code carries over to a 131\u2011bit prime field.",
  4: "Fewer steps per key. Kept only if every result still matches and it runs faster.",
  5: "The hottest loop, rewritten for the GPU. Kept only if it matches and runs faster.",
  6: "No code change: the kitten clue, read for the likeliest passphrases.",
};

const menu = menuFile as Menu;
const ZERO_REF = /^0x0{64}$/i;
const DAY = 86_400;
const utcToday = (): number => Math.floor(Date.now() / 1000 / DAY);
const dateOf = (day: number): string => new Date(day * DAY * 1000).toISOString().slice(0, 10);
const whole = new Intl.NumberFormat("en-US");
const compact = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

/**
 * Whole tokens as typed to base units; null for anything that is not a plain positive amount. A comma is the decimal
 * point when it is the only separator ("0,5" is all a phone keypad offers in many locales), and a thousands mark only
 * in full groups beside a point or two or more of them ("1,000.5", "1,000,000"). Anything else is refused: reading
 * "1,5" as 15 would burn ten times what was meant, and a burn cannot be undone. Where it is ambiguous ("1,000") the
 * smaller reading wins, and the button says the number before anything is sent.
 */
function parseAmount(text: string, d: number): bigint | null {
  let t = text.replace(/[\s_\u00a0\u202f]/g, "");
  if (/^\d{1,3}(?:,\d{3})+(?:\.\d*)?$/.test(t) && (t.includes(".") || t.split(",").length > 2)) t = t.replace(/,/g, "");
  else if (/^\d*,\d+$/.test(t)) t = t.replace(",", ".");
  if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(t)) return null;
  const [w = "", f = ""] = t.split(".");
  if (f.length > d) return null;
  return BigInt(w || "0") * 10n ** BigInt(d) + BigInt((f + "0".repeat(d)).slice(0, d) || "0");
}

/** Base units as whole tokens, with up to `digits` decimals and no trailing zeros. */
function units(v: bigint, d: number, digits = 4): string {
  const base = 10n ** BigInt(d);
  const frac = (v % base).toString().padStart(d, "0").slice(0, digits).replace(/0+$/, "");
  return whole.format(v / base) + (frac ? `.${frac}` : "");
}

const short$ = (v: bigint, d: number): string => {
  const t = Number(v / 10n ** BigInt(d));
  return t < 1000 ? units(v, d, 2) : compact.format(t);
};

function mountPicks(panel: HTMLElement): void {
  const live = !!(DEPLOYED.picks && DEPLOYED.token);
  const options = menu.options.filter((o) => o.status === "open");
  const target = panel.querySelector<HTMLElement>('.opts[data-kind="target"]');
  const experiment = panel.querySelector<HTMLElement>('.opts[data-kind="experiment"]');
  if (!target || !experiment) return;
  const lists: Record<MenuOption["kind"], HTMLElement> = { target, experiment };

  // The menu, from the file the agent reads: the titles are its words, never retyped here.
  const rows = new Map<number, { li: HTMLLIElement; input: HTMLInputElement | null; rung: HTMLElement | null; amt: HTMLElement | null }>();
  target.replaceChildren();
  experiment.replaceChildren();
  for (const o of options) {
    const li = el("li");
    const about = ABOUT[o.id];
    // a number keeps its unit on its line: "1,001,900 sats"
    const title = o.title.replace(/(\d) /g, "$1\u00a0");
    if (!live) {
      li.append(el("b", "", title));
      if (about) li.append(" ", el("span", "", about));
      rows.set(o.id, { li, input: null, rung: null, amt: null });
    } else {
      const label = el("label", "opt");
      const input = el("input");
      input.type = "radio";
      input.name = "pick";
      input.value = String(o.id);
      input.setAttribute("aria-label", o.title);
      const text = el("span");
      text.append(el("b", "", title));
      if (about) text.append(" ", el("span", "about", about));
      const t = el("span", "opt-tally");
      const rung = el("span", "rung");
      rung.style.setProperty("--p", "0");
      rung.setAttribute("aria-hidden", "true");
      const lead = el("span", "field opt-lead", "leads");
      const amt = el("span", "opt-amt pending", "···");
      t.append(rung, lead, amt);
      const dot = el("span", "opt-dot");
      dot.setAttribute("aria-hidden", "true");
      label.append(input, dot, text, t);
      li.append(label);
      rows.set(o.id, { li, input, rung, amt });
    }
    lists[o.kind].append(li);
  }

  const soon = panel.querySelector<HTMLElement>("[data-burn-soon]");
  const form = panel.querySelector<HTMLFormElement>("form.burn-form");
  const bar = form?.querySelector<HTMLElement>(".burn-bar");
  const rules = panel.querySelector<HTMLElement>(".picks-rules");
  if (!form || !bar || !rules) return;
  form.addEventListener("submit", (e) => e.preventDefault()); // never a page load, whatever state the panel is in
  if (!live) return;
  soon?.remove();
  bar.hidden = false;

  const picks = DEPLOYED.picks as Address;
  const token = DEPLOYED.token as Address;
  const q = <T extends HTMLElement>(k: string): T => form.querySelector<T>(`[data-b="${k}"]`)!;
  const forEl = q<HTMLElement>("for");
  const input = q<HTMLInputElement>("amount");
  const maxBtn = q<HTMLButtonElement>("max");
  const who = q<HTMLElement>("who");
  const go = q<HTMLButtonElement>("go");
  const walletsEl = q<HTMLElement>("wallets");
  const stepsEl = q<HTMLOListElement>("steps");
  const sayEl = q<HTMLElement>("say");

  // The rules row: what today's burns from yesterday picked, when today's close, and the credit.
  rules.replaceChildren();
  const rule = (name: string, cls = ""): HTMLElement => {
    const d = el("div");
    const dd = el("dd", cls, "···");
    d.append(el("dt", "field", name), dd);
    rules.append(d);
    return dd;
  };
  const workEl = rule("Today's work");
  const closeEl = rule("Closes", "data");
  rule("Every pick").textContent = "The burner is credited in that day's post.";

  interface Conn {
    wallet: Wallet;
    account: Address;
    chainOk: boolean;
  }
  let wallets: Wallet[] = [];
  let conn: Conn | null = null;
  let decimals: number | null = null;
  let bal: bigint | null = null;
  let gas: bigint | null = null;
  let busy = "";
  let choosing = false;
  let today: Burn[] | null = null;
  let burnedToday: bigint | null = null;
  let workDay = -1;
  // A pick sent from this page whose landing it could not confirm: the next Burn looks it up before sending anything.
  let pending: { hash: Hex; amount: bigint; title: string } | null = null;
  let triedSilent = false;
  // A control that goes busy loses the keyboard's focus; it comes back to the one that had it.
  let focused: Element | null = null;
  const refocus = (): void => {
    // a control that has just been disabled still holds focus a moment, then the browser drops it to the page
    const at = document.activeElement;
    if (at && at !== document.body && !(at as HTMLButtonElement).disabled) return;
    const usable = (e: Element | null): e is HTMLElement => e instanceof HTMLElement && e.isConnected && !(e as HTMLButtonElement).disabled;
    const radio = [...form.querySelectorAll<HTMLInputElement>('input[name="pick"]')].find((r) => !r.disabled) ?? null;
    const to = [focused, go, input, radio].find(usable);
    to?.focus({ preventScroll: true });
  };

  const selected = (): MenuOption | null => {
    const v = form.querySelector<HTMLInputElement>('input[name="pick"]:checked')?.value;
    return options.find((o) => String(o.id) === v) ?? null;
  };

  function sayText(text: string, tx?: string): void {
    sayEl.replaceChildren(text);
    if (tx) {
      const a = el("a", "", "See it on the explorer");
      a.href = txUrl(tx);
      a.target = "_blank";
      a.rel = "noopener";
      sayEl.append(" ", a, ".");
    }
  }

  function paint(): void {
    const o = selected();
    forEl.textContent = o ? o.title : "Pick an option above";
    forEl.classList.toggle("none", !o);
    const amount = decimals === null ? null : parseAmount(input.value, decimals);
    input.disabled = !!busy || decimals === null;
    maxBtn.disabled = !!busy || !conn || !bal;
    for (const r of rows.values()) if (r.input) r.input.disabled = !!busy;

    who.replaceChildren();
    if (conn) {
      const b = el("b", "", short(conn.account));
      who.append(b, ` · ${bal === null || decimals === null ? "···" : units(bal, decimals)}\u00a0$BOMBE`);
      const change = el("button", "", "Change");
      change.type = "button";
      change.disabled = !!busy;
      change.addEventListener("click", () => {
        choosing = true;
        paintWallets();
      });
      who.append(change);
    } else who.append("No wallet connected");

    let label: string;
    let ok = false;
    if (busy) label = busy;
    else if (!conn) [label, ok] = ["Connect wallet", true];
    else if (!conn.chainOk) [label, ok] = [`Switch to ${CHAIN.name}`, true];
    else if (!o) label = "Pick an option";
    else if (amount === null || amount === 0n) label = "Enter an amount";
    else if (bal !== null && amount > bal) label = "Not enough $BOMBE";
    else if (gas === 0n) label = "No ETH for gas";
    // every digit typed: the label is the last place a slip shows before the wallet
    else [label, ok] = [`Burn ${units(amount, decimals!, decimals!)}\u00a0$BOMBE`, true];
    go.textContent = label;
    go.disabled = !ok;
    go.setAttribute("aria-busy", String(!!busy));
  }

  function paintWallets(): void {
    walletsEl.hidden = !choosing;
    if (!choosing) return;
    walletsEl.replaceChildren();
    if (!wallets.length) {
      const touch = matchMedia("(pointer: coarse)").matches;
      walletsEl.append(
        el(
          "p",
          "",
          touch
            ? `No wallet in this browser. Open this page in your wallet's own browser, then connect on ${CHAIN.name}:`
            : `No wallet in this browser. Install one that can add ${CHAIN.name}, such as MetaMask or Rabby, then reload this page.`,
        ),
      );
      if (touch) {
        // the wallet's browser opens on this panel
        const here = `${location.host}${location.pathname}${location.search}#picks`;
        for (const [name, href] of [
          ["MetaMask", `https://metamask.app.link/dapp/${here}`],
          ["Coinbase Wallet", `https://go.cb-w.com/dapp?cb_url=${encodeURIComponent(location.href)}`],
        ] as const) {
          const a = el("a", "wallet-pill", name);
          a.href = href;
          walletsEl.append(a);
        }
        const copy = el("button", "wallet-pill", "Copy this page's link");
        copy.type = "button";
        copy.addEventListener("click", async () => {
          try {
            await navigator.clipboard.writeText(location.href);
            copy.textContent = "Link copied";
          } catch {
            copy.textContent = location.href;
          }
        });
        walletsEl.append(copy);
      }
      return;
    }
    walletsEl.append(el("p", "", "Choose a wallet:"));
    for (const w of wallets) {
      const b = el("button", "wallet-pill");
      b.type = "button";
      if (w.icon) {
        const img = el("img");
        img.src = w.icon;
        img.alt = "";
        img.width = 20;
        img.height = 20;
        b.append(img);
      }
      b.append(w.name);
      b.disabled = !!busy;
      b.addEventListener("click", () => void connectTo(w, true));
      walletsEl.append(b);
    }
  }

  function steps(which: "approve" | "burn", state: "wait" | "now" | "done" | "skip", text: string, tx?: string): void {
    stepsEl.hidden = false;
    const li = stepsEl.querySelector<HTMLElement>(`[data-step="${which}"]`)!;
    li.dataset["s"] = state;
    const t = li.querySelector<HTMLElement>(".txt")!;
    t.replaceChildren(text);
    if (tx) {
      const a = el("a", "", short(tx));
      a.href = txUrl(tx);
      a.target = "_blank";
      a.rel = "noopener";
      a.setAttribute("aria-label", `transaction ${short(tx)} on the explorer`);
      t.append(" · ", a);
    }
  }

  const listened = new WeakSet<Eip1193>();
  function listen(p: Eip1193): void {
    if (listened.has(p)) return;
    listened.add(p);
    p.on?.("accountsChanged", (a) => {
      if (!conn || conn.wallet.provider !== p) return;
      const next = Array.isArray(a) && isAddress(a[0]) ? (a[0].toLowerCase() as Address) : null;
      if (!next) {
        conn = null;
        bal = gas = null;
        try {
          localStorage.removeItem("bombe.wallet");
        } catch {
          // site data blocked: nothing was stored
        }
      } else if (next !== conn.account) {
        // a new object, so a burn under way sees the change and stops before sending from the other account
        conn = { ...conn, account: next };
        bal = gas = null;
        void refreshBalances();
      }
      paint();
    });
    p.on?.("chainChanged", () => {
      if (!conn || conn.wallet.provider !== p) return;
      void walletChain(p)
        .then((id) => {
          if (conn) conn.chainOk = id === CHAIN.id;
          paint();
        })
        .catch(() => undefined);
    });
  }

  async function refreshBalances(): Promise<void> {
    const c = conn;
    if (!c) return;
    try {
      decimals ??= await tokenDecimals(token);
      const [b, g] = await Promise.all([balanceOf(token, c.account), ethBalance(c.account)]);
      if (conn === c) [bal, gas] = [b, g];
    } catch {
      // the next action reads them again
    }
    paint();
  }

  async function connectTo(w: Wallet, ask: boolean): Promise<void> {
    // never during a burn: it would clear that burn's guard and could change the account under it
    if (busy || (!ask && conn)) return;
    if (ask) {
      focused = document.activeElement;
      busy = "Waiting for the wallet…";
      paint();
    }
    try {
      const a = await account(w.provider, ask);
      if (!a) {
        if (ask) sayText("The wallet gave this page no account.");
        return;
      }
      const chainOk = (await walletChain(w.provider)) === CHAIN.id;
      // a silent reconnect that answers late never replaces a wallet the visitor chose meanwhile
      if (!ask && (conn || busy)) return;
      conn = { wallet: w, account: a, chainOk };
      bal = gas = null;
      choosing = false;
      paintWallets();
      listen(w.provider);
      try {
        localStorage.setItem("bombe.wallet", w.rdns || w.name);
      } catch {
        // private mode: it just will not reconnect by itself
      }
      sayText(conn.chainOk ? "" : `The wallet is on another network. Switch it to ${CHAIN.name} to burn.`);
      void refreshBalances();
    } catch (e) {
      if (ask) sayText(declined(e) ? "Connection cancelled in the wallet." : `The wallet said: ${errText(e)}`);
    } finally {
      if (ask) busy = "";
      paint();
      if (ask) refocus();
    }
  }

  async function switchChain(c: Conn): Promise<void> {
    focused = document.activeElement;
    busy = "Switch in the wallet…";
    paint();
    try {
      await useChain(c.wallet.provider);
      c.chainOk = true;
      sayText("");
    } catch (e) {
      sayText(declined(e) ? "Network switch cancelled in the wallet." : `The wallet could not switch to ${CHAIN.name}: ${errText(e)}`);
    } finally {
      busy = "";
      paint();
      refocus();
    }
  }

  // The day a burn counts for, read from its own Picked event: one that lands after 00:00 UTC is the next day's.
  const burnDay = (logs: RawLog[]): number | null => {
    for (const l of logs) {
      const t = l.topics;
      if (typeof l.address === "string" && l.address.toLowerCase() === picks && Array.isArray(t) && String(t[0]).toLowerCase() === PICKED) {
        return Number(BigInt(String(t[3])));
      }
    }
    return null;
  };

  async function burn(c: Conn, o: MenuOption, amount: bigint): Promise<void> {
    const d = decimals!;
    let approved = false;
    let approveTx: Hex | null = null;
    let pickTx: Hex | null = null;
    focused = document.activeElement;
    busy = "Checking…";
    sayText("");
    stepsEl.hidden = true;
    paint();
    try {
      // A pick this page sent but could not see land comes first: one press of Burn says what became of it and
      // sends nothing new, so a burn that did land is never burned twice.
      if (pending) {
        const p = pending;
        const st = await txState(p.hash);
        if (st !== "waiting") pending = null;
        const what = `The last burn from this page, ${units(p.amount, d, d)}\u00a0$BOMBE for ${p.title},`;
        if (st === "landed") {
          void refreshBalances();
          void refreshTally();
        }
        sayText(
          st === "landed"
            ? `${what} has landed. Nothing new was sent: press Burn again for another.`
            : st === "failed"
              ? `${what} failed on chain, so nothing moved. Nothing new was sent: press Burn again to burn.`
              : st === "waiting"
                ? `${what} is still waiting to land. Nothing new was sent: check it before you burn again.`
                : `${what} never reached the chain. Nothing new was sent: press Burn again to burn.`,
          p.hash,
        );
        return;
      }
      // Fresh from the chain, not from this page: the contract must burn $BOMBE and the option must still be open.
      if ((await picksToken(picks)) !== token) throw new Error("BombePicks does not burn this token. Nothing was sent.");
      if (!(await optionOpen(picks, o.id))) throw new Error("That option is closed on chain now. Pick another one.");
      if ((await walletChain(c.wallet.provider)) !== CHAIN.id) {
        c.chainOk = false;
        throw new Error(`The wallet left ${CHAIN.name}. Switch it back to burn.`);
      }
      if ((await balanceOf(token, c.account)) < amount) throw new Error("This wallet holds less $BOMBE than that.");
      if ((await ethBalance(c.account)) === 0n) throw new Error(`This wallet has no ETH on ${CHAIN.name} to pay the gas.`);
      steps("approve", "wait", "Approve");
      steps("burn", "wait", "Burn");
      // Before each transaction: the same account, still on Robinhood Chain (the wallet may have moved since).
      const still = async (): Promise<void> => {
        if (conn !== c) throw new Error("The wallet changed accounts during the burn. Nothing more was sent: start again.");
        if ((await walletChain(c.wallet.provider)) !== CHAIN.id) {
          c.chainOk = false;
          throw new Error(`The wallet left ${CHAIN.name}. Nothing more was sent: switch it back and burn again.`);
        }
      };
      if ((await allowance(token, c.account, picks)) < amount) {
        busy = "Approve in the wallet…";
        steps("approve", "now", "Approve in the wallet");
        paint();
        await still();
        const h = await sendTx(c.wallet.provider, c.account, token, encode("approve(address,uint256)", picks, amount));
        approveTx = h;
        busy = "Approving…";
        steps("approve", "now", "Approving", h);
        paint();
        const ra = await mined(h).catch(() => null);
        if (!ra) {
          // it may still land: a later Burn then finds the allowance and burns once
          steps("approve", "wait", "Sent, not confirmed", h);
          sayText("The approval was sent, but this page could not confirm it yet. Nothing was burned: once it lands, Burn uses it.", h);
          return;
        }
        if (!ra.ok) throw new Error("The approval failed on chain. Nothing was burned.");
        // a wallet can let its user lower what it approves
        if ((await allowance(token, c.account, picks)) < amount) throw new Error("The wallet approved less than this burn. Burn that much or less, or approve again.");
        steps("approve", "done", "Approved", h);
      } else steps("approve", "skip", "Approved already");
      approved = true;
      busy = "Confirm in the wallet…";
      steps("burn", "now", "Confirm the burn in the wallet");
      paint();
      await still();
      const sentDay = utcToday();
      const h = await sendTx(c.wallet.provider, c.account, picks, encode("pick(uint32,uint256,bytes32)", BigInt(o.id), amount, 0n));
      pickTx = h;
      busy = "Burning…";
      steps("burn", "now", "Burning", h);
      paint();
      const r = await mined(h).catch(() => null);
      if (!r) {
        // It may have landed even so. The amount is cleared and the next Burn looks it up first.
        pending = { hash: h, amount, title: o.title };
        input.value = "";
        steps("burn", "wait", "Sent, not confirmed", h);
        sayText("The burn was sent, but this page could not confirm it yet. Check it on the explorer before you burn again: the next Burn here looks it up first.", h);
        return;
      }
      if (!r.ok) throw new Error("The burn failed on chain. The tokens did not move.");
      steps("burn", "done", "Burned", h);
      // The day it counts for is its own event's. The clock here is read after the receipt, so a block that landed
      // in the day's last second can be read after midnight: compared with the day it was sent on.
      const day = burnDay(r.logs);
      const when =
        day === null || (day === sentDay && day === utcToday())
          ? "It counts in today's tally."
          : day > sentDay
            ? `It landed after 00:00 UTC, so it counts for ${dateOf(day)}.`
            : `It landed before 00:00 UTC, so it counts for ${dateOf(day)}, the day that just closed.`;
      sayText(`Burned ${units(amount, d, d)}\u00a0$BOMBE for ${o.title}. ${when}`, h);
      input.value = "";
      void refreshBalances();
      void refreshTally();
    } catch (e) {
      sayText(
        declined(e)
          ? approved
            ? "Burn cancelled in the wallet. The approval stays, so the next burn needs one step."
            : "Cancelled in the wallet. Nothing was sent."
          : errText(e),
      );
      // the step that was under way is no longer the current one; one that was sent keeps its link
      const now = stepsEl.querySelector<HTMLElement>('[data-s="now"]');
      const which = now?.dataset["step"];
      if (which === "approve") steps("approve", "wait", "Approve", approveTx ?? undefined);
      if (which === "burn") steps("burn", "wait", "Burn", pickTx ?? undefined);
    } finally {
      busy = "";
      paint();
      refocus();
    }
  }

  form.addEventListener("submit", () => {
    if (busy) return;
    focused = document.activeElement;
    if (!conn) {
      if (wallets.length === 1) void connectTo(wallets[0]!, true);
      else {
        choosing = true;
        paintWallets();
      }
      return;
    }
    if (!conn.chainOk) return void switchChain(conn);
    const o = selected();
    const amount = decimals === null ? null : parseAmount(input.value, decimals);
    if (o && amount) void burn(conn, o, amount);
  });
  form.addEventListener("change", paint);
  input.addEventListener("input", paint);
  maxBtn.addEventListener("click", () => {
    if (bal !== null && decimals !== null) input.value = units(bal, decimals, decimals).replace(/,/g, "");
    paint();
  });

  // The tally: today's burns from the chain, through the agent's own tally (most burned wins, a tie goes to the
  // option burned for first). Yesterday's burns set today's work; that day is closed, so it is read once.
  function paintTally(): void {
    if (!today || decimals === null) return;
    const votes = today.filter((b) => ZERO_REF.test(b.ref));
    const by = new Map<number, bigint>();
    for (const b of votes) by.set(b.option, (by.get(b.option) ?? 0n) + BigInt(b.amount));
    const total = [...by.values()].reduce((a, v) => a + v, 0n);
    const lead = tally(votes)?.option ?? null;
    for (const [id, r] of rows) {
      const v = by.get(id) ?? 0n;
      r.rung?.style.setProperty("--p", total ? String(Number((v * 10_000n) / total) / 10_000) : "0");
      if (r.amt) {
        r.amt.textContent = short$(v, decimals);
        r.amt.classList.remove("pending");
      }
      r.li.querySelector(".opt")?.classList.toggle("lead", id === lead);
      const o = options.find((x) => x.id === id);
      r.input?.setAttribute("aria-label", `${o?.title ?? id}: ${short$(v, decimals)} $BOMBE burned today${id === lead ? ", leading" : ""}`);
    }
    burnedToday = total;
    paintClose();
  }

  function paintClose(): void {
    // a new day: the rows, the leader and today's work are read again at once, not a minute late
    if (workDay !== -1 && workDay !== utcToday()) {
      burnedToday = null;
      void refreshTally();
    }
    const left = (utcToday() + 1) * DAY - Date.now() / 1000;
    const h = Math.floor(left / 3600);
    const m = Math.floor((left % 3600) / 60);
    const when = left < 60 ? "in under a minute" : h ? `in ${h}\u00a0h ${m}\u00a0min` : `in ${m}\u00a0min`;
    const burned = burnedToday !== null && decimals !== null ? ` · ${short$(burnedToday, decimals)}\u00a0$BOMBE burned today` : "";
    closeEl.textContent = `00:00 UTC, ${when}${burned}`;
  }

  async function refreshTally(): Promise<void> {
    const day = utcToday();
    try {
      decimals ??= await tokenDecimals(token);
      // Yesterday is closed, but its last block can still be on its way to this node: read again through the first
      // ten minutes of the day, then once a day.
      if (workDay !== day || Date.now() / 1000 - day * DAY < 600) {
        const t = tally((await burnsOf(day - 1)).filter((b) => ZERO_REF.test(b.ref)));
        const o = t && menu.options.find((x) => x.id === t.option);
        if (o && t) workEl.replaceChildren(`${o.title}, picked with `, el("span", "data", `${short$(t.burned, decimals)}\u00a0$BOMBE`));
        else workEl.textContent = "No burns yesterday: the agent takes the next idea on its own list";
        workDay = day;
      }
      today = await burnsOf(day);
      paintTally();
    } catch {
      // keep what is shown; the next turn tries again
    }
    paint();
  }

  // Reads the chain only while the panel is near the view and the tab is visible.
  let near = false;
  new IntersectionObserver(
    (e) => {
      near = e.some((x) => x.isIntersecting);
      if (near) void refreshTally();
    },
    { rootMargin: "600px 0px" },
  ).observe(panel);
  setInterval(() => {
    if (near && document.visibilityState === "visible") {
      void refreshTally();
      // a visitor who buys $BOMBE or bridges ETH in another tab is not left blocked by an old balance
      if (!busy) void refreshBalances();
    }
  }, 60_000);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && !busy) void refreshBalances();
  });
  setInterval(paintClose, 30_000);

  findWallets((list) => {
    wallets = list;
    if (choosing) paintWallets();
    // reconnect the wallet used here before, without a prompt (eth_accounts)
    let remembered: string | null = null;
    try {
      remembered = localStorage.getItem("bombe.wallet");
    } catch {
      remembered = null;
    }
    const w = !conn && !triedSilent && remembered ? list.find((x) => (x.rdns || x.name) === remembered) : undefined;
    if (w) {
      triedSilent = true;
      void connectTo(w, false);
    }
  });
  paintClose();
  paint();
}
