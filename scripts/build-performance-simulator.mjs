// Build only. Install and drive with the Device panel's bound agent-device CLI.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
const root = resolve(import.meta.dirname, "..");
const output = resolve(root, ".build/performance/simulator");
const run = (tool, args) => execFileSync(tool, args, { cwd: root, stdio: "inherit" });
const app = resolve(output, "NativePerformance.app");
mkdirSync(app, { recursive: true });
writeFileSync(resolve(app, "Info.plist"), `<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>com.gamepropel.performance.native</string>
<key>CFBundleExecutable</key><string>NativePerformance</string><key>CFBundleName</key><string>Native Performance</string>
<key>CFBundleVersion</key><string>1</string><key>CFBundleShortVersionString</key><string>1.0</string>
<key>CFBundlePackageType</key><string>APPL</string><key>MinimumOSVersion</key><string>15.0</string>
<key>UILaunchScreen</key><dict/><key>UIDeviceFamily</key><array><integer>1</integer><integer>2</integer></array>
<key>UIApplicationSceneManifest</key><dict><key>UIApplicationSupportsMultipleScenes</key><false/><key>UISceneConfigurations</key><dict/></dict>
<key>UISupportedInterfaceOrientations</key><array><string>UIInterfaceOrientationPortrait</string></array>
</dict></plist>`);
const sdk = execFileSync("xcrun", ["--sdk", "iphonesimulator", "--show-sdk-path"], { encoding: "utf8" }).trim();
run("xcrun", ["swiftc", "-emit-executable", "-parse-as-library", "-swift-version", "5", "-O", "-sdk", sdk,
  "-target", `${process.arch === "arm64" ? "arm64" : "x86_64"}-apple-ios15.0-simulator`,
  "ios/Sources/GameAlgoSDK/GameAlgoPerformance.swift", "ios/Sources/GameAlgoSDK/GameAlgoPerformanceDisplayLink.swift",
  "performance/simulator/ios/App.swift", "-o", resolve(app, "NativePerformance")]);
run("codesign", ["--force", "--sign", "-", app]);
console.log(app);
