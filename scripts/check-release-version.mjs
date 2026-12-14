#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const expected = (process.argv[2] ?? "").replace(/^v/, "").trim();
if (!/^\d+\.\d+\.\d+$/.test(expected)) {
  console.error("Usage: node scripts/check-release-version.mjs <X.Y.Z>");
  process.exit(1);
}

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const checks = [
  {
    file: "android/src/main/java/com/gamealgo/sdk/GameAlgoClient.java",
    label: "GameAlgoClient.DEFAULT_SDK_VERSION",
    pattern: /public\s+static\s+final\s+String\s+DEFAULT_SDK_VERSION\s*=\s*"([^"]+)"\s*;/,
  },
  {
    file: "ios/Sources/GameAlgoSDK/GameAlgoSDK.swift",
    label: "GameAlgoSDK.defaultSDKVersion",
    pattern: /public\s+static\s+let\s+defaultSDKVersion\s*=\s*"([^"]+)"/,
  },
  {
    file: "godot/addons/gamealgo/gamealgo_client.gd",
    label: "gamealgo_client.gd SDK_VERSION",
    pattern: /const\s+SDK_VERSION\s*:=\s*"([^"]+)"/,
  },
  {
    file: "godot/addons/gamealgo/gamealgo_tracker.gd",
    label: "gamealgo_tracker.gd _sdk_version",
    pattern: /var\s+_sdk_version\s*:=\s*"([^"]+)"/,
  },
  {
    file: "godot/addons/gamealgo/gamealgo_tracker.gd",
    label: "gamealgo_tracker.gd default sdk_version option",
    pattern: /options\.get\("sdk_version",\s*"([^"]+)"\)/,
  },
  {
    file: "godot/addons/gamealgo/plugin.cfg",
    label: "godot plugin.cfg version",
    pattern: /^version="([^"]+)"/m,
  },
];

const failures = [];
for (const check of checks) {
  const fullPath = resolve(repoRoot, check.file);
  const content = readFileSync(fullPath, "utf8");
  const match = content.match(check.pattern);
  if (!match) {
    failures.push(`${check.file}: could not locate ${check.label}`);
    continue;
  }
  const actual = match[1];
  if (actual !== expected) {
    failures.push(`${check.file}: ${check.label} is "${actual}", expected "${expected}"`);
  }
}

if (failures.length > 0) {
  console.error(`Release version check failed for ${expected}:`);
  for (const failure of failures) {
    console.error(`  - ${failure}`);
  }
  process.exit(1);
}

console.log(`Release version constants match ${expected}`);
