import * as esbuild from "esbuild";

const options = {
  entryPoints: ["src/code.tsx"],
  bundle: true,
  outfile: "dist/code.js",
  target: "es2017",
  format: "iife",
  jsxFactory: "figma.widget.h",
  jsxFragment: "figma.widget.Fragment",
  logLevel: "info",
};

if (process.argv.includes("--watch")) {
  const ctx = await esbuild.context(options);
  await ctx.watch();
  console.log("watching...");
} else {
  await esbuild.build(options);
}
