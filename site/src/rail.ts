// SPDX-License-Identifier: AGPL-3.0-only
import "./rail.css";

// The climb rail. On wide screens a thin ladder stands at the right edge and maps the whole page: each section is a
// rung at its true place in the scroll, the stretch already read is lit (cooling from cyan to Satoshi's violet, like
// the tower), and the >_ rides at the reader's position. Hovering shows every section's name; each rung is a link
// that glides to its section. It appears once the hero is behind the reader.
const SECTIONS: ReadonlyArray<readonly [string, string]> = [
  ["run", "Run"],
  ["targets", "Targets"],
  ["crack", "Crack one"],
  ["odds", "Odds"],
  ["ladder", "Distance to Satoshi"],
  ["safety", "Safety"],
  ["watch", "Satoshi Watch"],
  ["token", "Token"],
  ["code", "Code"],
  ["roadmap", "Roadmap"],
  ["faq", "FAQ"],
  ["close", "The climb"],
];

// The light down the rail: the tower's colours, from the frontier's cyan at the top to Satoshi's violet at the end.
const STOPS: ReadonlyArray<readonly [number, number, number]> = [
  [142, 242, 233],
  [53, 224, 208],
  [42, 91, 255],
  [106, 75, 255],
];
function lightAt(t: number): string {
  const x = Math.min(1, Math.max(0, t)) * (STOPS.length - 1);
  const i = Math.min(STOPS.length - 2, Math.floor(x));
  const a = STOPS[i] ?? STOPS[0]!, b = STOPS[i + 1] ?? a, f = x - i;
  return `rgb(${a.map((v, k) => Math.round(v + ((b[k] ?? v) - v) * f)).join(" ")})`;
}

export function climbRail(): void {
  const items = SECTIONS.flatMap(([id, label]) => {
    const el = document.getElementById(id);
    return el ? [{ id, label, el }] : [];
  });
  if (items.length < 3) return;

  const nav = document.createElement("nav");
  nav.className = "minimap";
  nav.setAttribute("aria-label", "Where you are on the page");
  nav.innerHTML =
    `<div class="minimap-ticks" aria-hidden="true"></div>` +
    `<div class="minimap-lit" aria-hidden="true"><div class="minimap-lit-in"></div></div>` +
    `<ol>${items.map((s) => `<li><a href="#${s.id}"><span class="minimap-name">${s.label}</span></a></li>`).join("")}</ol>` +
    `<div class="minimap-at" aria-hidden="true"><span class="minimap-now"></span>` +
    `<svg viewBox="0 0 20 16"><defs><linearGradient id="minimap-glyph" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#7e9bff"/><stop offset=".55" stop-color="#8ef2e9"/><stop offset="1" stop-color="#5cf2c0"/></linearGradient></defs>` +
    `<path d="M2.6 2.2 8.4 8l-5.8 5.8" fill="none" stroke="url(#minimap-glyph)" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/>` +
    `<rect x="10.6" y="11.6" width="7.2" height="2.6" rx=".9" fill="url(#minimap-glyph)"/></svg></div>`;
  document.body.append(nav);

  const lis = Array.from(nav.querySelectorAll<HTMLLIElement>("li"));
  const links = Array.from(nav.querySelectorAll<HTMLAnchorElement>("a"));
  const lit = nav.querySelector<HTMLElement>(".minimap-lit");
  const litIn = nav.querySelector<HTMLElement>(".minimap-lit-in");
  const at = nav.querySelector<HTMLElement>(".minimap-at");
  const now = nav.querySelector<HTMLElement>(".minimap-now");
  if (!lit || !litIn || !at || !now) return;

  let railH = 0;
  let scrollMax = 1;
  let tops: number[] = [];
  let marks: number[] = [];
  let current = -1;
  let queued = false;

  // Where each section sits: its top as a share of the whole scroll, placed on the rail.
  const measure = (): void => {
    railH = nav.clientHeight;
    scrollMax = Math.max(1, document.documentElement.scrollHeight - innerHeight);
    tops = items.map((s) => s.el.getBoundingClientRect().top + scrollY);
    marks = tops.map((t) => Math.round(Math.min(1, Math.max(0, t / scrollMax)) * railH));
    lis.forEach((li, i) => {
      const y = marks[i] ?? 0;
      li.style.transform = `translateY(${y}px)`;
      li.style.setProperty("--c", lightAt(y / Math.max(1, railH)));
    });
    update();
  };

  const update = (): void => {
    queued = false;
    const y = scrollY;
    nav.classList.toggle("on", y > innerHeight * 0.55);
    const p = Math.min(1, Math.max(0, y / scrollMax));
    const off = (1 - p) * railH;
    lit.style.transform = `translateY(${-off}px)`;
    litIn.style.transform = `translateY(${off}px)`;
    at.style.transform = `translateY(${p * railH}px)`;
    const reach = p * railH;
    lis.forEach((li, i) => li.classList.toggle("lit", (marks[i] ?? 0) <= reach + 0.5));
    // the section being read: the last one whose top has passed a third of the way down the window
    let here = -1;
    tops.forEach((t, i) => {
      if (t <= y + innerHeight * 0.34) here = i;
    });
    if (here !== current) {
      current = here;
      links.forEach((a, i) => {
        if (i === here) a.setAttribute("aria-current", "location");
        else a.removeAttribute("aria-current");
      });
      now.textContent = here >= 0 ? (items[here]?.label ?? "") : "";
    }
  };

  addEventListener("scroll", () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(update);
  }, { passive: true });
  // Sections grow after load (the board fills in, fonts arrive, a list opens): measure again whenever the page does.
  new ResizeObserver(() => measure()).observe(document.body);
  addEventListener("resize", measure, { passive: true }); // a window that only changes height leaves the body as it was
  measure();
}
