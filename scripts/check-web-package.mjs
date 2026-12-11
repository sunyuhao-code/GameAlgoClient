import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { dirname, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const root = resolve(import.meta.dirname, "..");
const packageJson = JSON.parse(await readFile(resolve(root, "taptap-h5/package.json"), "utf8"));
const sdk = await import(`${pathToFileURL(resolve(root, "taptap-h5/dist/taptap-h5/src/index.js"))}?check=${Date.now()}`);
const compatibilityPackage = JSON.parse(await readFile(resolve(root, "web/package.json"), "utf8"));

if (packageJson.name !== "@gamepropel/sdk-taptap-h5"
  || compatibilityPackage.name !== "@gamealgo/web"
  || compatibilityPackage.version !== packageJson.version
  || compatibilityPackage.dependencies?.[packageJson.name] !== packageJson.version) {
  throw new Error("TapTap H5 and legacy Web packages must publish matching, pinned versions");
}
if (packageJson.dependencies && Object.keys(packageJson.dependencies).length > 0) {
  throw new Error(`TapTap H5 package must have zero runtime dependencies, got: ${Object.keys(packageJson.dependencies).join(", ")}`);
}
if (sdk.GameAlgoTapTapH5Client !== sdk.GameAlgoWebClient
  || sdk.GamePropelTapTapH5Client !== sdk.GameAlgoWebClient
  || sdk.GamePropelBrowserStorage !== sdk.GameAlgoBrowserStorage
  || sdk.initGamePropelTapTapH5 !== sdk.initGameAlgoWeb
  || sdk.GAMEPROPEL_TAPTAP_H5_SDK_VERSION !== sdk.GAMEALGO_WEB_SDK_VERSION
  || sdk.GAMEALGO_TAPTAP_H5_SDK_VERSION !== sdk.GAMEALGO_WEB_SDK_VERSION) {
  throw new Error("TapTap H5 and legacy Web exports must share one implementation");
}
if ("GameAlgoWebScriptRuntime" in sdk || "GamePropelTapTapH5ScriptRuntime" in sdk) {
  throw new Error("TapTap H5 package must not export the removed QuickJS worker runtime");
}

if (sdk.GAMEALGO_WEB_SDK_VERSION !== packageJson.version) {
  throw new Error(
    `Web SDK version mismatch: package=${packageJson.version}, runtime=${sdk.GAMEALGO_WEB_SDK_VERSION}`,
  );
}

const builtJsFiles = await collectFiles(resolve(root, "taptap-h5/dist"), (name) => name.endsWith(".js"));
let checkedExports = 0;
for (const file of builtJsFiles) {
  const source = await readFile(file, "utf8");
  if (/quickjs-emscripten|new Worker\(|script-worker|rust-script-runtime|node:child_process/.test(source)) {
    throw new Error(`TapTap H5 package must not include QuickJS/WASM/Worker/Node runtime code: ${file}`);
  }
  const sourcePath = resolve(root, relative(resolve(root, "taptap-h5/dist"), file).replace(/\.js$/, ".ts"));
  const [original, published] = await Promise.all([
    import(pathToFileURL(sourcePath)),
    import(pathToFileURL(file)),
  ]);
  assert.deepEqual(moduleApi(published), moduleApi(original), `Minification changed the API of ${relative(root, file)}`);
  checkedExports += Object.keys(original).length;
}
const wasmFiles = await collectFiles(resolve(root, "taptap-h5/dist"), (name) => name.endsWith(".wasm"));
if (wasmFiles.length > 0) {
  throw new Error(`TapTap H5 package must not ship WASM assets: ${wasmFiles.join(", ")}`);
}

const sourceMaps = await collectFiles(resolve(root, "taptap-h5/dist"), (name) => name.endsWith(".js.map"));
if (sourceMaps.length === 0) throw new Error("Web SDK package has no JavaScript source maps");
for (const file of sourceMaps) {
  const sourceMap = JSON.parse(await readFile(file, "utf8"));
  if (!Array.isArray(sourceMap.sourcesContent)
    || sourceMap.sourcesContent.length !== sourceMap.sources.length
    || sourceMap.sourcesContent.some((source) => typeof source !== "string" || source.length === 0)) {
    throw new Error(`Source map does not embed its TypeScript source: ${file}`);
  }
  for (const [index, source] of sourceMap.sources.entries()) {
    assert.ok(source.endsWith(".ts"), `Source map must point to TypeScript, not intermediate JavaScript: ${file}`);
    const original = await readFile(resolve(dirname(file), source), "utf8");
    assert.equal(sourceMap.sourcesContent[index], original, `Source map embeds stale TypeScript: ${file}`);
  }
}

console.log(`Web package contract passed: version=${packageJson.version}, sourceMaps=${sourceMaps.length}, unchangedExports=${checkedExports}`);

function moduleApi(module) {
  return Object.fromEntries(Object.keys(module).sort().map((name) => [name, describeValue(module[name])]));
}

function describeValue(value, includeMembers = true) {
  if (typeof value !== "function") return value;
  return {
    name: value.name,
    length: value.length,
    ...(includeMembers ? {
      static: describeProperties(value, ["name", "length", "prototype", "caller", "arguments"]),
      prototype: value.prototype ? describeProperties(value.prototype, ["constructor"]) : undefined,
    } : {}),
  };
}

function describeProperties(value, omitted) {
  return Object.fromEntries(Object.getOwnPropertyNames(value).filter((name) => !omitted.includes(name)).sort().map((name) => {
    const descriptor = Object.getOwnPropertyDescriptor(value, name);
    return [name, {
      enumerable: descriptor.enumerable,
      configurable: descriptor.configurable,
      ...("value" in descriptor ? {
        writable: descriptor.writable,
        value: describeValue(descriptor.value, false),
      } : {
        get: describeValue(descriptor.get, false),
        set: describeValue(descriptor.set, false),
      }),
    }];
  }));
}

async function collectFiles(directory, select) {
  const result = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) result.push(...await collectFiles(path, select));
    else if (select(entry.name)) result.push(path);
  }
  return result;
}
