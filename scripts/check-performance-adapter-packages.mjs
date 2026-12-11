import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";

const root = resolve(import.meta.dirname, "..");
const run = promisify(execFile);
const directory = await mkdtemp(join(tmpdir(), "gamepropel-performance-pack-"));
const platforms = ["taptap-h5", "web", "wechat", "douyin", "crazygames"];
const packages = [];
try {
  const dependencies = {};
  for (const platform of platforms) {
    const pkg = JSON.parse(await readFile(join(root, platform, "package.json"), "utf8"));
    const { stdout } = await run("npm", ["pack", `./${platform}`, "--ignore-scripts", "--pack-destination", directory, "--json"], { cwd: root });
    const packed = JSON.parse(stdout)[0];
    dependencies[pkg.name] = `file:${join(directory, packed.filename)}`;
    packages.push({ platform, pkg });
  }
  await writeFile(join(directory, "package.json"), JSON.stringify({ private: true, type: "module", dependencies }));
  await run("npm", ["install", "--offline", "--ignore-scripts", "--no-audit", "--no-fund", "--package-lock=false"], { cwd: directory });
  for (const { platform, pkg } of packages) {
    const specifier = `${pkg.name}/performance`;
    const options = { enabled: false, sessionId: "package-test", monitoringId: "test", buildId: "fixture" };
    const declarations = `const options = { ...${JSON.stringify(options)}, now: () => 0, wallNow: () => 0 };`;
    const exercise = `${declarations} const monitor = createPerformanceMonitor(options); if (monitor.status().active) throw new Error("default off"); monitor.frame(0); monitor.setScene("test"); monitor.pause("ad"); monitor.resume("ad"); monitor.dispose();`;
    await writeFile(join(directory, "entry.mjs"), `import { createPerformanceMonitor } from "${specifier}"; ${exercise}`);
    await run(process.execPath, [join(directory, "entry.mjs")]);
    if (pkg.exports["./performance"].require) {
      await writeFile(join(directory, "entry.cjs"), `const { createPerformanceMonitor } = require("${specifier}"); ${exercise}`);
      await run(process.execPath, [join(directory, "entry.cjs")]);
    }
    await writeFile(join(directory, "types.mts"), `import { createPerformanceMonitor } from "${specifier}"; ${exercise}`);
    await run(process.execPath, [join(root, "node_modules/typescript/bin/tsc"), "--noEmit", "--strict", "--lib", "ES2022,DOM", "--target", "ES2022", "--module", "NodeNext", join(directory, "types.mts")]);

    const config = { absWorkingDir: directory, bundle: true, write: false, metafile: true, platform: "browser", format: "esm" };
    const optional = await build({ ...config, entryPoints: [specifier] });
    const ordinary = await build({ ...config, entryPoints: [pkg.name] });
    assert.ok(Object.keys(ordinary.metafile.inputs).every(path => !/\/performance(?:\/|\.|-delivery)/.test(path)), `${platform}: default entry includes performance code`);
    assert.ok(Object.keys(optional.metafile.inputs).every(path => /\/(?:performance|protocol|collector|frames|manual|miniapp|public-core)\.js$/.test(path)), `${platform}: monitor imports unrelated code`);
    assert.doesNotMatch(optional.outputFiles[0].text, /navigator\.locks|localStorage|indexedDB|fetch\(|XMLHttpRequest|WebSocket/);
    const deliverySpecifier = `${pkg.name}/performance-delivery`;
    const factory = platform === "wechat" || platform === "douyin" ? "createMiniappPerformanceDelivery" : "createFetchPerformanceDelivery";
    const deliveryExercise = `const q = ${factory}({ baseUrl: "https://example.test", gameKey: "test", userId: "user", contextId: "context", sessionId: "session", platform: "web", autoStart: false${factory === "createMiniappPerformanceDelivery" ? ", host: { request() {} }" : ""} }); if (q.status().pending !== 0) throw Error("queue"); q.dispose();`;
    await writeFile(join(directory, "delivery.mjs"), `import { ${factory} } from "${deliverySpecifier}"; ${deliveryExercise}`);
    await run(process.execPath, [join(directory, "delivery.mjs")]);
    if (pkg.exports["./performance-delivery"].require) {
      await writeFile(join(directory, "delivery.cjs"), `const { ${factory} } = require("${deliverySpecifier}"); ${deliveryExercise}`);
      await run(process.execPath, [join(directory, "delivery.cjs")]);
    }
    await writeFile(join(directory, "delivery.mts"), `import { ${factory} } from "${deliverySpecifier}"; ${deliveryExercise}`);
    await run(process.execPath, [join(root, "node_modules/typescript/bin/tsc"), "--noEmit", "--strict", "--lib", "ES2022,DOM", "--target", "ES2022", "--module", "NodeNext", join(directory, "delivery.mts")]);
    const deliveryBundle = await build({ ...config, entryPoints: [deliverySpecifier] });
    assert.ok(Object.keys(deliveryBundle.metafile.inputs).every(path => /\/(?:performance-delivery|delivery|http-delivery|protocol)\.js$/.test(path)), `${platform}: delivery imports collector or legacy SDK`);
    assert.doesNotMatch(deliveryBundle.outputFiles[0].text, /localStorage|indexedDB|\/v1\/events\/batch|navigator\.locks/);
    if (platform === "wechat" || platform === "douyin") {
      const source = await readFile(join(directory, "node_modules", pkg.name, "dist/commonjs/performance.js"), "utf8");
      assert.doesNotMatch(source, /\brequire\s*\(|\bimport\s*\(/);
      const exports = {};
      runInNewContext(source, { module: { exports }, exports, window: undefined, document: undefined,
        TextEncoder: undefined, Buffer: undefined, require: undefined, fetch: undefined, process: undefined });
      const p = exports.createPerformanceMonitor({ ...options, enabled: true, sampleRate: 1, now: () => 0, wallNow: () => 0 });
      p.frame(0); p.frame(16); p.dispose();
      assert.equal(p.pendingEvents().filter(e => e.type === "_sdk_perf_window").length, 1);
      const deliverySource = await readFile(join(directory, "node_modules", pkg.name, "dist/commonjs/performance-delivery.js"), "utf8");
      const deliveryExports = {};
      runInNewContext(deliverySource, { module: { exports: deliveryExports }, exports: deliveryExports,
        URL: undefined, fetch: undefined, AbortController: undefined, window: undefined, document: undefined,
        require: undefined, process: undefined, TextEncoder: undefined, Buffer: undefined });
      const q = deliveryExports.createMiniappPerformanceDelivery({baseUrl:"https://example.test",gameKey:"key",userId:"user",contextId:"context",sessionId:"session",platform,autoStart:false,host:{request(){}}});
      assert.equal(q.status().pending,0);q.dispose();
    }
    console.log(`${platform}: installed collector/delivery entries, declarations, import isolation and supported module formats passed`);
  }
} finally {
  await rm(directory, { recursive: true, force: true });
}
