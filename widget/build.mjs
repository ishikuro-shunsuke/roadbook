import * as esbuild from "esbuild";
import { readFile, writeFile } from "node:fs/promises";

const TEMPLATE = "manifest.template.json";
const MANIFEST = "manifest.json";
const PLACEHOLDER = "__WORKER_URL__";

/**
 * Worker URL はリポジトリに置かず、ビルド時に注入する。
 * manifest.json（Figma が直接読む）と TypeScript の両方に同じ値が要るので、
 * 前者はテンプレートから生成し、後者は esbuild の define で埋める。
 *
 * 値は環境変数 WORKER_URL か、gitignore 済みの widget/.env から取る。
 */
try {
  process.loadEnvFile(".env");
} catch {
  // .env は任意。環境変数で渡してもよい
}

const workerUrl = (process.env.WORKER_URL ?? "").trim().replace(/\/+$/, "");

if (!/^https:\/\/[^/]+$/.test(workerUrl)) {
  console.error(
    `WORKER_URL が未設定か不正です: ${workerUrl || "(空)"}\n` +
      `widget/.env に次の行を書くか、環境変数で渡してください:\n` +
      `  WORKER_URL=https://roadbook.<subdomain>.workers.dev`
  );
  process.exit(1);
}

const template = await readFile(TEMPLATE, "utf8");
if (!template.includes(PLACEHOLDER)) {
  console.error(`${TEMPLATE} に ${PLACEHOLDER} がありません`);
  process.exit(1);
}
await writeFile(MANIFEST, template.replaceAll(PLACEHOLDER, workerUrl));

const options = {
  entryPoints: ["src/code.tsx"],
  bundle: true,
  outfile: "dist/code.js",
  target: "es2017",
  format: "iife",
  jsxFactory: "figma.widget.h",
  jsxFragment: "figma.widget.Fragment",
  define: { [PLACEHOLDER]: JSON.stringify(workerUrl) },
  logLevel: "info",
};

if (process.argv.includes("--watch")) {
  const ctx = await esbuild.context(options);
  await ctx.watch();
  console.log(`watching... (worker: ${workerUrl})`);
} else {
  await esbuild.build(options);
}
