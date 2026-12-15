// Build-only mobile probes. Device UI and lifecycle tests are performed separately.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync, readdirSync, unlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { homedir } from "node:os";

const platform = process.argv[2];
if (!["ios", "android"].includes(platform)) throw new Error("Usage: node scripts/build-performance-godot.mjs ios|android");
const root = resolve(import.meta.dirname, "..");
const project = join(root, ".build/performance/full/godot");
const godot = process.env.PERFORMANCE_GODOT ?? join(root, ".build/tools/godot/Godot.app/Contents/MacOS/Godot");
const java = process.env.PERFORMANCE_JDK ?? "/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home";
const sdk = process.env.ANDROID_HOME ?? join(homedir(), "Library/Android/sdk");
const env = { ...process.env, JAVA_HOME: java, ANDROID_HOME: sdk };
// Godot supplies ANDROID_HOME from its Android export settings to Gradle.
// A second SDK variable can conflict even when both installations are valid.
delete env.ANDROID_SDK_ROOT;
const run = (tool, args, cwd = root) => execFileSync(tool, args, { cwd, env, stdio: "inherit" });
const read = (tool, args) => execFileSync(tool, args, { cwd: root, env, encoding: "utf8" }).trim();
const version = read(godot, ["--version"]);
const templateVersion = version.split(".").slice(0, 4).join(".");
const templates = process.env.PERFORMANCE_GODOT_TEMPLATES ?? join(homedir(), "Library/Application Support/Godot/export_templates", templateVersion);
const hash = path => createHash("sha256").update(readFileSync(path)).digest("hex");
mkdirSync(join(project, "addons/gamealgo"), { recursive: true });
for (const name of ["project.godot", "main.gd", "main.tscn", "export_presets.cfg", "icon.svg"])
  copyFileSync(join(root, "performance/simulator/godot", name), join(project, name));
for (const name of ["gamealgo_performance.gd","gamealgo_performance_node.gd","gamealgo_performance_delivery.gd","gamealgo_tracker.gd","gamealgo_util.gd"])
  copyFileSync(join(root,"godot/addons/gamealgo",name),join(project,"addons/gamealgo",name));
mkdirSync(join(project,"addons/gamealgo/internal"),{recursive:true});
copyFileSync(join(root,"godot/addons/gamealgo/internal/json_store.gd"),join(project,"addons/gamealgo/internal/json_store.gd"));
copyFileSync(join(root,"performance/full/godot/main.gd"),join(project,"main.gd"));
const c=JSON.parse(readFileSync(join(root,".build/performance/full/connection.json"),"utf8"));
writeFileSync(join(project,"connection.json"),JSON.stringify({baseUrl:c.baseUrl,gameKey:c.gameKey,gameId:c.gameId,runId:c.runId}));
const presets=readFileSync(join(project,"export_presets.cfg"),"utf8").replaceAll("com.gamepropel.performance.godot","com.gamepropel.performance.trackergodot").replace("permissions/internet=false","permissions/internet=true");
writeFileSync(join(project,"export_presets.cfg"),presets);
for (const dir of ["export", "derived", "android"]) {
  mkdirSync(join(project, dir), { recursive: true });
  writeFileSync(join(project, dir, ".gdignore"), "");
}
const provenance = { godotVersion: version, platform, templateVersion };
// Import before export, and fail on GDScript errors instead of producing a blank app.
run(godot, ["--headless", "--path", project, "--editor", "--import"]);
run(godot, ["--headless", "--path", project, "--check-only", "--script", "main.gd"]);
if (platform === "android") {
  const build = join(project, "android/build");
  if (!existsSync(join(build, "gradlew"))) {
    mkdirSync(build, { recursive: true });
    run("unzip", ["-q", join(templates, "android_source.zip"), "-d", build]);
  }
  chmodSync(join(build, "gradlew"), 0o755);
  writeFileSync(join(project, "android/.build_version"), templateVersion);
  // Clean only generated Godot import sidecars left by older probe builds.
  function cleanImports(dir) {
    for (const f of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, f.name);
      if (f.isDirectory()) cleanImports(p);
      else if (f.name.endsWith(".import")) unlinkSync(p);
    }
  }
  cleanImports(build);
  const apk = join(project, "export/godot-performance.apk");
  run(godot, ["--headless", "--path", project, "--export-debug", "Android Emulator", apk]);
  const key = join(project, "android/debug.keystore");
  if (!existsSync(key)) run(join(java, "bin/keytool"), ["-genkeypair", "-keystore", key, "-storepass", "android", "-keypass", "android", "-alias", "androiddebugkey", "-dname", "CN=Local Performance Probe", "-keyalg", "RSA", "-validity", "365"]);
  run(join(sdk, "build-tools/35.0.0/apksigner"), ["sign", "--ks", key, "--ks-key-alias", "androiddebugkey", "--ks-pass", "pass:android", apk]);
  provenance.apkSha256 = hash(apk);
  console.log(apk);
} else {
  const xcode = join(project, "export/GodotPerformance.xcodeproj");
  run(godot, ["--headless", "--path", project, "--export-debug", "iOS Simulator", xcode]);
  const archive = join(project, "export/GodotPerformance.xcframework/ios-arm64_x86_64-simulator/libgodot.a");
  const arch = process.arch === "arm64" ? "arm64" : "x86_64";
  const custom = process.env.PERFORMANCE_GODOT_IOS_ENGINE;
  if (custom) {
    if (!process.env.PERFORMANCE_GODOT_IOS_ENGINE_SHA256 || hash(custom) !== process.env.PERFORMANCE_GODOT_IOS_ENGINE_SHA256)
      throw new Error("Custom iOS simulator engine requires its expected PERFORMANCE_GODOT_IOS_ENGINE_SHA256");
    copyFileSync(custom, archive);
    provenance.customEngine = { path: custom, sha256: hash(custom) };
  }
  if (!read("lipo", ["-archs", archive]).split(/\s+/).includes(arch))
    throw new Error(`iOS template lacks ${arch}; provide a matching simulator engine archive and SHA256. See performance/simulator/README.md.`);
  run("xcodebuild", ["-project", xcode, "-scheme", "GodotPerformance", "-configuration", "Debug", "-sdk", "iphonesimulator", "-destination", "generic/platform=iOS Simulator", "-derivedDataPath", join(project, "derived"), "CODE_SIGNING_ALLOWED=NO", `ARCHS=${arch}`, "ONLY_ACTIVE_ARCH=YES", "build"]);
  const app = join(project, "derived/Build/Products/Debug-iphonesimulator/GodotPerformance.app");
  run("codesign", ["--force", "--sign", "-", app]);
  console.log(app);
}
writeFileSync(join(project, `build-${platform}.json`), JSON.stringify(provenance, null, 2) + "\n");
