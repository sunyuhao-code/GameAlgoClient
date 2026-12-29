import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { build } from "vite";

const root = resolve(import.meta.dirname, "..");

await build({
  configFile: false,
  publicDir: false,
  logLevel: "warn",
  build: {
    outDir: resolve(root, "cocos/dist"),
    emptyOutDir: true,
    target: "es2020",
    sourcemap: true,
    lib: { entry: resolve(root, "cocos/src/index.ts") },
    rollupOptions: {
      output: [
        { format: "es", entryFileNames: "index.js", exports: "named" },
        { format: "cjs", entryFileNames: "commonjs/index.js", exports: "named", intro: "(function(){", outro: "})();" },
      ],
    },
  },
});

execFileSync(
  process.execPath,
  [resolve(root, "node_modules/typescript/bin/tsc"), "-p", resolve(root, "cocos/tsconfig.json")],
  { stdio: "inherit" },
);

await mkdir(resolve(root, "cocos/dist/commonjs"), { recursive: true });
await writeFile(resolve(root, "cocos/dist/commonjs/package.json"), JSON.stringify({ type: "commonjs" }) + "\n");
