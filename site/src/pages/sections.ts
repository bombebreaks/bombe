// SPDX-License-Identifier: AGPL-3.0-only
// Every section brings its own styles and an optional mount(). The ladder page imports this module after the shared
// stylesheets, so each section's rules come later in the cascade and win ties with them.
import.meta.glob("../sections/*.css", { eager: true });
export const sections = import.meta.glob<{ mount?: () => void }>("../sections/*.ts", { eager: true });
