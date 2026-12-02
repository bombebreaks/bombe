// SPDX-License-Identifier: AGPL-3.0-only
// The tally: the option with the most $BOMBE burned during UTC day D sets day D+1. It reads only
// the chain's Picked events and the fixed menu, so anyone can redo it from the day log alone.
// The model never sees anything a burner wrote: a pick reaches it only as the menu entry's
// fixed wording, chosen by id.

import { dayDate } from '../daylog.ts';

// The site runs this module in a browser for its live tally and its log checker, so nothing here imports Node.
// The controller's one file read goes through process.getBuiltinModule, which exists only under Node.
declare const process: {
  getBuiltinModule(id: 'node:fs'): { readFileSync(path: string, encoding: 'utf8'): string };
  getBuiltinModule(id: 'node:url'): { fileURLToPath(url: URL): string };
};

/** One Picked event, as it goes into the day log. Amounts are base-unit decimal strings: they
 * pass 2^53, which no JSON reader keeps exact as a number. */
export interface Burn {
  burner: `0x${string}`;
  option: number;
  amount: string;
  ref: `0x${string}`;
  block: number;
  log_index: number;
  tx: `0x${string}`;
}

export interface MenuOption {
  id: number;
  kind: 'target' | 'experiment';
  status: 'open' | 'retired';
  title: string;
  task: string;
}

export interface Menu {
  format: 'bombe/pick-menu/v1';
  version: number;
  options: MenuOption[];
}

/** The pick that a day's burns set for the next day, with every burner of the winning option. */
export interface DayPick {
  day: number;
  date: string;
  option: number;
  kind: MenuOption['kind'];
  title: string;
  task: string;
  menu_version: number;
  burned: string;
  burners: { address: `0x${string}`; amount: string }[];
}

// @vite-ignore: the site bundles this module too, and only Node reads the file (Vite would inline it as a data: URL).
// Under Node, fileURLToPath: a URL's pathname is percent-encoded ("my%20code/") and on Windows not a path at all
// ("/C:/..."). The browser never reads the file; its value there only has to be harmless.
const MENU_URL = new URL(/* @vite-ignore */ './menu.json', import.meta.url);
export const MENU_FILE = typeof process === 'object' && typeof process.getBuiltinModule === 'function'
  ? process.getBuiltinModule('node:url').fileURLToPath(MENU_URL)
  : decodeURIComponent(MENU_URL.pathname);
const ZERO_REF = `0x${'0'.repeat(64)}`;

export function parseMenu(text: string): Menu {
  const m = JSON.parse(text) as Menu;
  if (m.format !== 'bombe/pick-menu/v1') throw new Error(`menu: unknown format ${m.format}`);
  if (!Number.isSafeInteger(m.version) || m.version < 1) throw new Error('menu: version is not a positive integer');
  if (!Array.isArray(m.options)) throw new Error('menu: options is not a list');
  const seen = new Set<number>();
  for (const o of m.options) {
    if (!Number.isInteger(o.id) || o.id < 0 || o.id > 0xffffffff) throw new Error(`menu: id ${o.id} is not a uint32`);
    if (seen.has(o.id)) throw new Error(`menu: id ${o.id} is listed twice`);
    seen.add(o.id);
    if (o.kind !== 'target' && o.kind !== 'experiment') throw new Error(`menu: id ${o.id} has unknown kind ${o.kind}`);
    if (o.status !== 'open' && o.status !== 'retired') throw new Error(`menu: id ${o.id} has unknown status ${o.status}`);
    if (typeof o.title !== 'string' || !o.title.trim() || typeof o.task !== 'string' || !o.task.trim()) {
      throw new Error(`menu: id ${o.id} needs a title and a task`);
    }
  }
  return m;
}

export const loadMenu = (file: string = MENU_FILE): Menu => parseMenu(process.getBuiltinModule('node:fs').readFileSync(file, 'utf8'));

/** The open ids, comma separated, as script/DeployPicks.s.sol takes them. */
export const openIds = (m: Menu): string => m.options.filter((o) => o.status === 'open').map((o) => o.id).join(',');

export interface Tally {
  option: number;
  burned: bigint;
  burners: { address: `0x${string}`; amount: bigint }[];
}

const order = (a: Burn, b: Burn) => a.block - b.block || a.log_index - b.log_index;

type Agg = { total: bigint; first: Burn; by: Map<string, { address: `0x${string}`; amount: bigint; first: Burn }> };

/**
 * The winner of one day's burns, or null when nobody burned for a menu pick. Most $BOMBE burned
 * wins; a tie goes to the option whose first burn came earlier (block, then log index). A burn
 * with a ref is a ladder key (the practice ladder, not open yet), not a vote for the day.
 */
export function tally(burns: Burn[]): Tally | null {
  const byOption = new Map<number, Agg>();
  for (const b of [...burns].sort(order)) {
    if (b.ref.toLowerCase() !== ZERO_REF) continue;
    if (!/^[0-9]+$/.test(b.amount)) throw new Error(`burn ${b.tx}: amount ${b.amount} is not a decimal integer`);
    const amount = BigInt(b.amount);
    let o = byOption.get(b.option);
    if (!o) byOption.set(b.option, (o = { total: 0n, first: b, by: new Map() }));
    o.total += amount;
    const key = b.burner.toLowerCase();
    const who = o.by.get(key);
    if (who) who.amount += amount;
    else o.by.set(key, { address: b.burner, amount, first: b });
  }
  let best: [number, Agg] | null = null;
  for (const e of byOption) {
    if (!best || e[1].total > best[1].total || (e[1].total === best[1].total && order(e[1].first, best[1].first) < 0)) best = e;
  }
  if (!best) return null;
  const burners = [...best[1].by.values()]
    .sort((a, b) => (a.amount === b.amount ? order(a.first, b.first) : a.amount > b.amount ? -1 : 1))
    .map(({ address, amount }) => ({ address, amount }));
  return { option: best[0], burned: best[1].total, burners };
}

/** Day `day`'s burns turned into the pick for day + 1, with its fixed wording from the menu. */
export function dayPick(burns: Burn[], day: number, menu: Menu): DayPick | null {
  // A burn for an id the menu lacks means the menu file is out of step with the chain: stop
  // rather than publish a day log that drops someone's burn.
  for (const b of burns) {
    if (b.ref.toLowerCase() !== ZERO_REF) continue; // a ladder key, not a vote: the menu never lists those
    if (!menu.options.some((o) => o.id === b.option)) throw new Error(`burn ${b.tx} picked option ${b.option}, which menu version ${menu.version} lacks`);
  }
  const t = tally(burns);
  if (!t) return null;
  const o = menu.options.find((x) => x.id === t.option)!;
  return {
    day: day + 1,
    date: dayDate(day + 1),
    option: o.id,
    kind: o.kind,
    title: o.title,
    task: o.task,
    menu_version: menu.version,
    burned: String(t.burned),
    burners: t.burners.map((b) => ({ address: b.address, amount: String(b.amount) })),
  };
}

/** The plan experiment.ts reads for the picked day (its Plan): the menu's wording and the id, nothing else. */
export const planFor = (p: DayPick): { idea: string; pick: string } => ({ idea: p.task, pick: String(p.option) });

/** "0x12ab…cdef", the way the post names a burner. */
export const shortAddress = (a: string): string => `${a.slice(0, 6)}…${a.slice(-4)}`;
