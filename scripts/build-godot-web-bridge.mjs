import { mkdir, stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";

import { build } from "esbuild";

const root = resolve(import.meta.dirname, "..");
const outFile = resolve(root, "godot/addons/gamealgo/web/gamealgo_taptap_h5_bridge.js");

await mkdir(dirname(outFile), { recursive: true });

await build({
  stdin: {
    contents: [
      `import { installGodotTapTapH5Bridge } from "./taptap-h5/src/godot-bridge.ts";`,
      `installGodotTapTapH5Bridge(globalThis);`,
    ].join("\n"),
    resolveDir: root,
    sourcefile: "godot-taptap-h5-bridge-entry.ts",
    loader: "ts",
  },
  outfile: outFile,
  bundle: true,
  format: "iife",
  platform: "browser",
  target: "es2020",
  minify: true,
  sourcemap: false,
  legalComments: "none",
  banner: {
    js: "/* GameGrowth TapTap H5 bridge for Godot 4 Web exports (auto-generated via npm run build:godot:web-bridge) */",
  },
});

const info = await stat(outFile);
console.log(`Built Godot TapTap H5 web bridge: ${outFile} (${info.size} bytes)`);
