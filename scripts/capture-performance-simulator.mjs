// Read-only evidence capture. App launches and UI actions belong to agent-device.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
const [platform, device, app, output] = process.argv.slice(2);
if (!output || !["ios", "android"].includes(platform)) throw new Error("Usage: ios|android device app output.json");
let raw;
if (platform === "ios") {
  const container = execFileSync("xcrun", ["simctl", "get_app_container", device, app, "data"], { encoding: "utf8" }).trim();
  raw = readFileSync(join(container, "Documents/performance.json"), "utf8");
} else {
  const sdk = process.env.ANDROID_HOME ?? join(homedir(), "Library/Android/sdk");
  raw = execFileSync(join(sdk, "platform-tools/adb"), ["-s", device, "exec-out", "run-as", app, "cat", "files/performance.json"], { encoding: "utf8" });
}
const result = JSON.parse(raw);
writeFileSync(output, JSON.stringify(result, null, 2) + "\n");
console.log(JSON.stringify({ phase: result.phase, active: result.active, collecting: result.collecting, checks: result.checks, events: result.events.length }));
