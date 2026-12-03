import assert from "node:assert/strict";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { basename, join, relative, resolve } from "node:path";
import { gzipSync } from "node:zlib";

import { build } from "vite";

const root = resolve(import.meta.dirname, "..");
const checkRoot = join(root, ".build/web-bundle-check");
const fixture = join(checkRoot, "fixture");
const output = join(checkRoot, "dist");
await mkdir(fixture, { recursive: true });
await writeFile(join(fixture, "index.html"),
  '<html><body><script type="module" src="./main.js"></script></body></html>');
await writeFile(join(fixture, "main.js"), `
import { GamePropelTapTapH5Client } from "@gamepropel/sdk-taptap-h5";
import { GameAlgoWebClient } from "@gamealgo/web";
globalThis.__gameAlgoBundleProbe = { GamePropelTapTapH5Client, GameAlgoWebClient };
`);
await build({
  configFile: false,
  root: fixture,
  logLevel: "error",
  build: { outDir: output, emptyOutDir: true, sourcemap: false, minify: true },
});

const files = await collectFiles(output);
const wasmFiles = files.filter((file) => file.endsWith(".wasm"));
assert.equal(wasmFiles.length, 0,
  `Expected zero WASM assets, got ${wasmFiles.length}: ${wasmFiles.map((file) => basename(file)).join(", ")}`);
const javascript = await Promise.all(files.filter((file) => file.endsWith(".js")).map((file) => readFile(file, "utf8")));
assert.ok(javascript.every((source) => !/quickjs-emscripten|new Worker\(|script-worker/.test(source)),
  "Production H5 bundle must not include QuickJS WASM or Web Worker runtime code");

const assets = await Promise.all(files.map(async (file) => {
  const bytes = await readFile(file);
  return { file: relative(output, file), bytes: bytes.length, gzipBytes: gzipSync(bytes, { level: 9 }).length };
}));
const result = {
  wasmFiles: wasmFiles.length,
  totalBytes: assets.reduce((sum, asset) => sum + asset.bytes, 0),
  totalGzipBytes: assets.reduce((sum, asset) => sum + asset.gzipBytes, 0),
  assets,
};
await writeFile(join(checkRoot, "result.json"), JSON.stringify(result, null, 2) + "\n");
console.log(`Web production bundle passed: zero WASM/Worker assets, `
  + `total=${result.totalBytes} bytes, gzip=${result.totalGzipBytes} bytes`);

async function collectFiles(directory) {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await collectFiles(path));
    else files.push(path);
  }
  return files;
}
