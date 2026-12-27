import { build } from "esbuild";
import { cpSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";

const root = process.cwd();
const dist = path.join(root, "dist");
rmSync(dist, { recursive: true, force: true });
mkdirSync(path.join(dist, "bridge"), { recursive: true });
mkdirSync(path.join(dist, "ui"), { recursive: true });

await build({
  entryPoints: [
    path.join(root, "bridge/src/index.ts"),
    path.join(root, "bridge/src/mcp-entry.ts"),
  ],
  outdir: path.join(dist, "bridge"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  packages: "external",
  sourcemap: true,
});

await build({
  entryPoints: [path.join(root, "ui/src/main.ts")],
  outfile: path.join(dist, "ui/app.js"),
  bundle: true,
  platform: "browser",
  format: "esm",
  target: "firefox128",
  sourcemap: true,
});

cpSync(path.join(root, "ui/index.html"), path.join(dist, "ui/index.html"));
cpSync(path.join(root, "ui/styles.css"), path.join(dist, "ui/styles.css"));
console.log("Build complete: dist/bridge and dist/ui");