// SPDX-License-Identifier: AGPL-3.0-only
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { defineConfig, type Plugin } from "vite";

const root = import.meta.dirname;

// Each page section lives in src/sections/<id>.html; index.html pulls them in with <!-- section:<id> -->.
function sections(): Plugin {
  return {
    name: "sections",
    transformIndexHtml: {
      order: "pre",
      handler: (html) =>
        html.replace(/<!--\s*section:([a-z-]+)\s*-->/g, (_, id: string) =>
          readFileSync(resolve(root, "src/sections", `${id}.html`), "utf8"),
        ),
    },
    handleHotUpdate({ file, server }) {
      if (file.includes("/src/sections/") && file.endsWith(".html")) {
        server.ws.send({ type: "full-reload" });
        return [];
      }
      return undefined;
    },
  };
}

export default defineConfig({
  plugins: [sections()],
  // The log checker, the tally and the pick menu are the agent's own files (agent/src), shared rather than copied;
  // their @noble imports resolve to the site's own copies (tsconfig.json's paths do the same for tsc).
  resolve: { dedupe: ["@noble/hashes", "@noble/secp256k1"] },
  server: { hmr: process.env["NO_HMR"] ? false : true, fs: { allow: [root, resolve(root, "../agent/src")] } },
  build: {
    rollupOptions: {
      input: {
        index: resolve(root, "index.html"),
      },
    },
  },
});
