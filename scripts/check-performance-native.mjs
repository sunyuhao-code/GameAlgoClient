import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { mkdir, readFile, copyFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { PerformanceCollector } from "../performance/src/collector.ts";
import { hash32 } from "../performance/src/protocol.ts";

const root = resolve(import.meta.dirname, "..");
const directory = resolve(root, ".build/performance/native");
const fixturePath = resolve(root, "protocol/fixtures/performance-scenarios.json");
const fixture = JSON.parse(await readFile(fixturePath, "utf8"));
const selected = process.argv.slice(2);
const platforms = selected.length ? selected : ["java", "swift", "unity", "lua", "godot"];
const execute = promisify(execFile);
const results = {};
await mkdir(directory, { recursive: true });

function tool(name, candidates = []) {
  const found = [...candidates.filter(Boolean), ...(process.env.PATH ?? "").split(":").map(path => join(path, name))].find(existsSync);
  assert.ok(found, `${name} is required for this platform; no skipped result is accepted`);
  return found;
}
function unityTool(name) {
  const base = join(homedir(), "Applications/Unity");
  return existsSync(base) ? readdirSync(base).map(version => join(base, version, "Unity.app/Contents/Resources/Scripting/MonoBleedingEdge/bin", name)) : [];
}
async function run(executable, args) {
  const result = await execute(executable, args, { cwd: root, maxBuffer: 16 * 1024 * 1024, timeout: 120_000 });
  assert.doesNotMatch(result.stderr, /SCRIPT ERROR:|Parse Error:|Failed to load script/, `${executable}: ${result.stderr}`);
  return result.stdout;
}

const expected = { hashes: Object.fromEntries(fixture.hashKeys.map(key => [key, hash32(key)])), cases: {} };
for (const item of fixture.cases) {
  let now = 0;
  const p = new PerformanceCollector({ enabled: true, sampleRate: 1, sessionId: "session", monitoringId: item.name, buildId: "fixture", frameSource: "engine",
    now: () => now, wallNow: () => now, context: () => item.context, snapshot: () => item.snapshot, ...item.options });
  const frame = time => { now = time; if (p.frame(time)) p.closeWindow("interval"); };
  for (const op of item.ops) {
    switch (op[0]) {
      case "frame": frame(op[1]); break;
      case "breadcrumb": p.breadcrumb(op[1]); break;
      case "render": p.renderFault(op[1],op[2]); break;
      case "frames": for (let i = 0; i <= op[1]; i++) frame(i * op[2]); break;
      case "invalid": p.frame(NaN); break;
      case "clock": now = op[1]; break;
      case "scene": p.setScene(op[1]); break;
      case "pause": p.pause(op[1]); break;
      case "resume": p.resume(op[1]); break;
      case "loadingStart": p.startLoading(op[1]); break;
      case "loadingEnd": p.endLoading(op[1]); break;
      case "ready": p.markReady(); break;
      case "error": for (let i = 0; i < op[1]; i++) p.error("error", { name: op[2], message: op[3], stack: op[4] }); break;
      case "flush": p.closeWindow("manual"); break;
      default: throw new Error(op[0]);
    }
  }
  p.dispose(); expected.cases[item.name] = p.pending();
}

function compare(actual, reference, path) {
  if (typeof reference === "number") {
    assert.ok(typeof actual === "number" && Number.isFinite(actual) && Math.abs(actual - reference) <= Math.max(1e-9, Math.abs(reference) * 1e-12), `${path}: ${actual} != ${reference}`);
  } else assert.deepEqual(actual, reference, path);
}
function verify(platform, result) {
  assert.deepEqual(result.hashes, expected.hashes, `${platform}: UTF-16 sampling hashes`);
  for (const [name, reference] of Object.entries(expected.cases)) {
    const records = result.cases[name];
    // Lua cjson cannot distinguish an empty table from an empty array.
    const events = platform === "lua" && !Array.isArray(records) && Object.keys(records).length === 0 ? [] : records;
    assert.equal(events.length, reference.length, `${platform}/${name}: event count`);
    for (let i = 0; i < reference.length; i++) {
      const event = events[i], wanted = reference[i];
      assert.equal(event.type, wanted.type, `${platform}/${name}/${i}: type`);
      assert.equal(event.id, wanted.id, `${platform}/${name}/${i}: stable id`);
      assert.equal(event.sessionId, wanted.sessionId);
      assert.ok(Number.isFinite(Date.parse(event.occurredAt)));
      assert.ok(Buffer.byteLength(JSON.stringify(event)) <= 4096, `${platform}/${name}: byte cap`);
      for (const [key, value] of Object.entries(wanted.payload)) compare(event.payload[key], value, `${platform}/${name}/${i}/${key}`);
    }
  }
  assert.doesNotMatch(JSON.stringify(result), /ga_live_secret|Bearer secret|token=secret/, `${platform}: redaction`);
}

for (const platform of platforms) {
  let stdout;
  const started = performance.now();
  if (platform === "java") {
    const output = join(directory, "java"); await mkdir(output, { recursive: true });
    const javac = tool("javac", [process.env.PERFORMANCE_JAVAC, "/opt/homebrew/opt/openjdk@17/bin/javac"]);
    await run(javac, ["-source", "8", "-target", "8", "-Xlint:-options", "-d", output,
      "android/src/main/java/com/gamealgo/sdk/GameAlgoPerformance.java", "android/src/main/java/com/gamealgo/sdk/GameAlgoJson.java",
      "android/src/main/java/com/gamealgo/sdk/GameAlgoException.java", "performance/tests/NativeHarness.java"]);
    stdout = await run(tool("java", [process.env.PERFORMANCE_JAVA, "/opt/homebrew/opt/openjdk@17/bin/java"]), ["-cp", output, "com.gamealgo.sdk.NativeHarness", fixturePath]);
  } else if (platform === "swift") {
    const binary = join(directory, "swift-test");
    await run(tool("swiftc"), ["ios/Sources/GameAlgoSDK/GameAlgoPerformance.swift", "performance/tests/NativeHarness.swift", "-o", binary]);
    stdout = await run(binary, [fixturePath]);
  } else if (platform === "unity") {
    if (process.env.PERFORMANCE_DOTNET) {
      const output = join(directory, "dotnet");
      await run(process.env.PERFORMANCE_DOTNET, ["build", "performance/tests/NativeHarness.csproj", "-o", output, "--nologo"]);
      stdout = await run(process.env.PERFORMANCE_DOTNET, [join(output, "NativeHarness.dll"), fixturePath]);
    } else {
    const binary = join(directory, "managed-test.exe");
    await run(tool("mcs", [process.env.PERFORMANCE_CSC, ...unityTool("mcs")]), ["-langversion:latest", `-out:${binary}`,
      "unity/Runtime/GamePropelPerformance.cs", "unity/Runtime/JsonValue.cs", "performance/tests/NativeHarness.cs"]);
    stdout = await run(tool("mono", [process.env.PERFORMANCE_MONO, ...unityTool("mono")]), [binary, fixturePath]);
    }
  } else if (platform === "lua") {
    stdout = await run(tool("lua"), ["performance/tests/native-harness.lua", fixturePath]);
  } else if (platform === "godot") {
    const project = join(directory, "godot"); await mkdir(join(project, "addons/gamealgo"), { recursive: true });
    await writeFile(join(project, "project.godot"), 'config_version=5\n[application]\nconfig/name="Performance contracts"\n[rendering]\nrenderer/rendering_method="gl_compatibility"\n');
    for (const name of ["gamealgo_performance.gd", "gamealgo_performance_node.gd"]) await copyFile(join(root, "godot/addons/gamealgo", name), join(project, "addons/gamealgo", name));
    await copyFile(join(root, "performance/tests/native-harness.gd"), join(project, "test.gd"));
    stdout = await run(tool("godot", [process.env.GODOT_BIN, join(root, ".build/tools/godot/Godot.app/Contents/MacOS/Godot")]), ["--headless", "--path", project, "--script", "test.gd", "--", fixturePath]);
    const line = stdout.split("\n").find(line => line.startsWith("PERFORMANCE_RESULT:"));
    assert.ok(line, "Godot did not finish the contract suite"); stdout = line.slice("PERFORMANCE_RESULT:".length);
  } else throw new Error(`Unknown platform ${platform}`);
  const result = JSON.parse(stdout);
  await writeFile(join(directory, `${platform}.json`), JSON.stringify(result, null, 2) + "\n");
  verify(platform, result);
  results[platform] = { cases: fixture.cases.length, hashes: fixture.hashKeys.length, buildAndTestMs: performance.now() - started };
  console.log(`${platform}: ${fixture.cases.length} shared scenarios + UTF-16 hashes passed (100k frames, 10k repeated errors, pauses, caps, loading and redaction)`);
}
await writeFile(join(directory, "result.json"), JSON.stringify(results, null, 2) + "\n");
