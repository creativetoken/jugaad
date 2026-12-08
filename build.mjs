import { build, context } from "esbuild";
import { cpSync, mkdirSync } from "node:fs";

const watch = process.argv.includes("--watch");
const opts = {
  entryPoints: {
    background: "src/background.ts",
    content: "src/content/content.ts",
    sidepanel: "src/sidepanel/main.ts",
  },
  bundle: true,
  format: "iife", // content scripts can't use ES module imports
  target: "chrome120",
  outdir: "dist",
  sourcemap: true,
  logLevel: "info",
};

mkdirSync("dist", { recursive: true });
cpSync("public", "dist", { recursive: true });
cpSync("src/sidepanel/index.html", "dist/sidepanel.html");

if (watch) await (await context(opts)).watch();
else await build(opts);
