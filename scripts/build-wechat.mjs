import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { build } from "vite";

const root = resolve(import.meta.dirname, "..");
// Build independent entries separately: miniapp hosts also load index.js as a
// standalone script without require(), so shared helper chunks are not allowed.
for (const entry of ["index", "performance", "performance-delivery"]) await build({
  configFile: false,
  publicDir: false,
  logLevel: "warn",
  build: {
    outDir: resolve(root, "wechat/dist"), emptyOutDir: entry === "index", target: "es2019", sourcemap: true,
    lib: { entry: resolve(root, `wechat/src/${entry}.ts`) },
    rollupOptions: {
      output: [
        { format: "es", entryFileNames: `${entry}.js`, exports: "named" },
        { format: "cjs", entryFileNames: `commonjs/${entry}.js`, exports: "named", intro: "(function(){", outro: "})();" },
      ],
    },
  },
});
execFileSync(process.execPath, [resolve(root, "node_modules/typescript/bin/tsc"), "-p", resolve(root, "wechat/tsconfig.json")], { stdio: "inherit" });

await mkdir(resolve(root, "wechat/dist/commonjs"), { recursive: true });
await writeFile(resolve(root, "wechat/dist/commonjs/package.json"), JSON.stringify({ type: "commonjs" }) + "\n");
