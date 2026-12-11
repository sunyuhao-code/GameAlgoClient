// Run the existing TypeScript tests against the JavaScript that npm ships.
// Modules shipped by H5 must resolve to built code. Cross-host tests also use
// the Node-only REST wrapper, which stays in source and imports the built core.
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = resolve(import.meta.dirname, "..");
const sourceRoot = pathToFileURL(`${root}/`).href;
const nodeOnly = new Set(["rest-api/src/client.ts", "rest-api/src/rust-script-runtime.ts"]);

registerHooks({
  resolve(specifier, context, nextResolve) {
    const result = nextResolve(specifier, context);
    if (!result.url.startsWith(sourceRoot)) return result;
    const path = result.url.slice(sourceRoot.length);
    if (!/^(?:taptap-h5|rest-api)\/src\/.*\.ts$/.test(path) || path.endsWith(".test.ts")) return result;
    if (nodeOnly.has(path)) return result;
    const built = new URL(`taptap-h5/dist/${path.replace(/\.ts$/, ".js")}`, sourceRoot);
    if (!existsSync(fileURLToPath(built))) {
      throw new Error(`Missing H5 build output for ${path}; run npm run build:taptap-h5 first`);
    }
    return nextResolve(built.href, context);
  },
});
