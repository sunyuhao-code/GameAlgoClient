import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { build } from "esbuild";

const root = resolve(import.meta.dirname, "..");
const base = { absWorkingDir: root, bundle: true, write: false, format: "esm", platform: "browser", target: "es2022", minify: true, metafile: true };
const normal = await build({ ...base, entryPoints: ["@gamepropel/sdk-taptap-h5"] });
const optional = await build({ ...base, entryPoints: ["@gamepropel/sdk-taptap-h5/performance"] });
const normalInputs = Object.keys(normal.metafile.inputs);
const optionalInputs = Object.keys(optional.metafile.inputs);
assert.ok(normalInputs.every(path => !/performance\/(?:src\/)|\/src\/performance\.js$/.test(path)), "Default SDK bundle must not contain the optional monitor");
assert.ok(optionalInputs.every(path => /\/performance\/src\/|\/taptap-h5\/src\/performance\.js$/.test(path)), "Performance entry must not import the legacy client, queue, ads, storage or third-party code");
const source = optional.outputFiles[0].text;
assert.doesNotMatch(source, /navigator\.locks|localStorage|indexedDB|fetch\(|XMLHttpRequest|WebSocket/,
  "Optional monitor must have no direct lock, storage or network dependency");
const result = {
  optionalBytes: optional.outputFiles[0].contents.length,
  optionalGzipBytes: gzipSync(optional.outputFiles[0].contents).length,
  defaultIncludesPerformance: false,
  performanceImportsLegacySdk: false,
  optionalInputs,
};
assert.ok(result.optionalGzipBytes <= 12 * 1024, "Optional performance bundle exceeded the 12 KiB gzip budget");
await mkdir(resolve(root, ".build/performance"), { recursive: true });
await writeFile(resolve(root, ".build/performance/package-result.json"), JSON.stringify(result, null, 2) + "\n");
console.log(`Performance isolation passed: ${result.optionalBytes} bytes / ${result.optionalGzipBytes} gzip bytes, no default-entry inclusion or legacy imports`);
