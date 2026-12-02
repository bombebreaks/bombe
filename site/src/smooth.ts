// SPDX-License-Identifier: AGPL-3.0-only
import Lenis from "lenis";
import "lenis/dist/lenis.css";

const inOut = (t: number): number => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);

// Wheel and trackpad scrolling glide instead of stepping; touch keeps the phone's own scroll, and reduced motion keeps
// the browser's. In-page links glide to their section too. A link opened from the keyboard (a click with no pointer
// behind it) keeps the browser's own jump, which also moves focus to the section.
export function smoothScroll(): void {
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const lenis = new Lenis({ autoRaf: true });
  document.addEventListener("click", (e) => {
    if (e.defaultPrevented || e.button !== 0 || e.detail === 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const link = e.target instanceof Element ? e.target.closest<HTMLAnchorElement>('a[href^="#"]') : null;
    const target = link && link.hash.length > 1 ? document.getElementById(decodeURIComponent(link.hash.slice(1))) : null;
    if (!link || !target) return;
    e.preventDefault();
    history.pushState(null, "", link.hash);
    const far = Math.abs(target.getBoundingClientRect().top);
    lenis.scrollTo(target, { duration: Math.min(1.6, Math.max(0.8, far / 2600)), easing: inOut });
  });
}
