// SPDX-License-Identifier: AGPL-3.0-only
// The owner's alerts. Every alert is a line in state/alerts.log; with BOMBE_TELEGRAM_TOKEN and
// BOMBE_TELEGRAM_CHAT set it is also a Telegram message. A kind is sent at most once every 6 hours
// (state/alerts.json), so a condition that lasts (a box that stays silent, a rent that keeps
// failing) does not ring every 5 minutes; a one-off event puts its id in its kind. The log gets
// every line. An alert never throws into its caller: a send that fails is one more log line.
// Every text is redacted, the Telegram token included: it goes into the request URL only.

import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { redact } from './runner.ts';

export const REPEAT_SECONDS = 6 * 3600;

export interface AlertOptions {
  /** Where the Telegram variables come from (tests pass their own). */
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
  /** Unix seconds. */
  now?: number;
}

export async function alert(stateDir: string, kind: string, text: string, o: AlertOptions = {}): Promise<void> {
  const env = o.env ?? process.env;
  const now = o.now ?? Math.floor(Date.now() / 1000);
  const token = env.BOMBE_TELEGRAM_TOKEN;
  const chat = env.BOMBE_TELEGRAM_CHAT;
  // redact knows BOMBE_TELEGRAM_TOKEN (runner.ts SECRET_ENV), so the token is cut out with the keys.
  const scrub = (s: string) => redact(s, env).replace(/\s+/g, ' ').slice(0, 1000);
  const log = (line: string) => {
    try {
      mkdirSync(stateDir, { recursive: true });
      appendFileSync(join(stateDir, 'alerts.log'), `${new Date(now * 1000).toISOString()} ${scrub(line)}\n`);
    } catch {}
  };
  const msg = scrub(`${kind}: ${text}`);
  log(msg);
  if (!token || !chat) return;
  const file = join(stateDir, 'alerts.json');
  let sent: Record<string, number> = {};
  try {
    const v = JSON.parse(readFileSync(file, 'utf8'));
    if (v && typeof v === 'object') sent = v;
  } catch {}
  if (now - (sent[kind] ?? -Infinity) < REPEAT_SECONDS) return;
  try {
    const res = await (o.fetch ?? fetch)(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: chat, text: `Bombe ${msg}` }),
      signal: AbortSignal.timeout(10_000),
    });
    await res.text().catch(() => '');
    // Not quoted: only the status says why.
    if (!res.ok) throw new Error(`Telegram answered ${res.status}`);
    const recent = Object.fromEntries(Object.entries(sent).filter(([, t]) => now - t < REPEAT_SECONDS));
    writeFileSync(`${file}.tmp`, JSON.stringify({ ...recent, [kind]: now }));
    renameSync(`${file}.tmp`, file);
  } catch (e) {
    log(`alerts: the Telegram message for ${kind} was not sent: ${(e as Error).message}`);
  }
}
