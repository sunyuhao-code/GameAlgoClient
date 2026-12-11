import { execFileSync } from "node:child_process";
import { readdir, readFile, rm } from "node:fs/promises";
import { resolve } from "node:path";

import { build } from "esbuild";

const root = resolve(import.meta.dirname, "..");
const output = resolve(root, "taptap-h5/dist");
await rm(output, { recursive: true, force: true });
execFileSync(process.execPath, [resolve(root, "node_modules/typescript/bin/tsc"), "-p", resolve(root, "taptap-h5/tsconfig.json")], { stdio: "inherit" });

const files = await collectJavaScript(output);
const originalBytes = await totalBytes(files);
await build({
  entryPoints: files,
  outbase: output,
  outdir: output,
  allowOverwrite: true,
  bundle: false,
  format: "esm",
  platform: "browser",
  target: "es2022",
  minify: true,
  keepNames: true,
  // Do not mangle properties: they include public methods and wire fields.
  // esbuild consumes tsc's input maps and maps the result back to TypeScript.
  sourcemap: true,
  sourcesContent: true,
  legalComments: "inline",
});
const minifiedBytes = await totalBytes(files);
console.log(`TapTap H5 JavaScript: ${originalBytes} -> ${minifiedBytes} bytes `
  + `(${((1 - minifiedBytes / originalBytes) * 100).toFixed(1)}% smaller, ${files.length} ESM modules)`);

async function collectJavaScript(directory) {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) files.push(...await collectJavaScript(path));
    else if (entry.name.endsWith(".js")) files.push(path);
  }
  return files;
}

async function totalBytes(files) {
  const sizes = await Promise.all(files.map(async (file) => (await readFile(file)).byteLength));
  return sizes.reduce((sum, size) => sum + size, 0);
}
