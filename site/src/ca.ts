// SPDX-License-Identifier: AGPL-3.0-only
// The token's contract at the top of the hero: the whole address to read and check, a one-tap copy, the explorer link.
// It reads agent/src/deployed.json (the one place the addresses live) and stays hidden until the token exists.
import deployed from "../../agent/src/deployed.json";
import { isAddress } from "./onchain";

export function wireCa(): void {
  const card = document.querySelector<HTMLElement>("[data-ca-card]");
  const token: unknown = deployed.token;
  if (!card || !isAddress(token)) return;
  const addr = card.querySelector<HTMLElement>("[data-ca-addr]");
  const scan = card.querySelector<HTMLAnchorElement>("[data-ca-scan]");
  const copy = card.querySelector<HTMLButtonElement>("[data-ca-copy]");
  const word = copy?.querySelector<HTMLElement>("[data-ca-word]");
  if (!addr || !scan || !copy || !word) return;
  addr.textContent = token;
  scan.href = `${deployed.explorer}/token/${token}`;
  let reset = 0;
  copy.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(token);
      word.textContent = "Copied";
    } catch {
      // no clipboard (an old browser, a page without permission): select the address so a long-press copies it
      const range = document.createRange();
      range.selectNodeContents(addr);
      const sel = getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
      word.textContent = "Selected";
    }
    card.classList.add("copied");
    clearTimeout(reset);
    reset = window.setTimeout(() => {
      word.textContent = "Copy";
      card.classList.remove("copied");
    }, 1800);
  });
  card.hidden = false;
}
