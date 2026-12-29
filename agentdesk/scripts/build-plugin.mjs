import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const outDir = join(root, "dist", "plugin");
mkdirSync(outDir, { recursive: true });

await build({
  entryPoints: [join(root, "src", "plugin", "main.ts")],
  bundle: true,
  format: "cjs",
  platform: "node",
  target: "node20",
  outfile: join(outDir, "main.js"),
  external: [
    "obsidian",
    "electron",
    "@codemirror/autocomplete",
    "@codemirror/collab",
    "@codemirror/commands",
    "@codemirror/language",
    "@codemirror/lint",
    "@codemirror/search",
    "@codemirror/state",
    "@codemirror/view",
    "@lezer/common",
    "@lezer/highlight",
    "@lezer/lr",
  ],
  sourcemap: false,
  logLevel: "info",
});

for (const file of ["manifest.json", "styles.css"]) {
  const src = join(root, "src", "plugin", file);
  if (existsSync(src)) {
    copyFileSync(src, join(outDir, file));
  }
}
