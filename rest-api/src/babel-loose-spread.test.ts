import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import vm from "node:vm";
import { build } from "esbuild";
import ts from "typescript";

const ROOT = resolve(import.meta.dirname, "../..");
const SOURCE_ROOTS = [
  "rest-api/src",
  "taptap-h5/src",
  "wechat/src",
  "douyin/src",
  "crazygames/src",
  "cocos/src",
  "performance/src",
];

function collectFiles(directory: string, predicate: (name: string) => boolean): string[] {
  if (!existsSync(directory)) return [];
  const results: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const full = join(directory, entry.name);
    if (entry.isDirectory()) results.push(...collectFiles(full, predicate));
    else if (predicate(entry.name)) results.push(full);
  }
  return results;
}

function isGuaranteedPlainArray(checker: ts.TypeChecker, type: ts.Type): boolean {
  if (type.isUnion()) {
    return type.types.every((member) => isGuaranteedPlainArray(checker, member));
  }
  if (checker.isArrayType(type) || checker.isTupleType(type)) return true;
  const symbol = type.getSymbol();
  return Boolean(symbol && (symbol.getName() === "Array" || symbol.getName() === "ReadonlyArray"));
}

test("runtime SDK sources never spread non-Array iterables (Babel loose spread safety)", () => {
  // Cocos Creator 3.8.x web-mobile builds default to Babel loose spread
  // (`@babel/plugin-transform-spread` with `loose: true`), which rewrites
  // `[...iter]` into `[].concat(iter)`. That works for plain Arrays, but wraps
  // Map/Set/iterator/TypedArray values as a single element `[iter]` instead of
  // expanding them. Always use `Array.from(...)` for non-Array iterables.
  const files = SOURCE_ROOTS.flatMap((dir) =>
    collectFiles(join(ROOT, dir), (name) => name.endsWith(".ts") && !name.endsWith(".test.ts") && !name.endsWith(".d.ts")),
  );
  assert.ok(files.length > 0, "expected runtime TypeScript source files");

  const program = ts.createProgram(files, {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    strict: true,
    skipLibCheck: true,
  });
  const checker = program.getTypeChecker();
  const violations: string[] = [];

  for (const file of files) {
    const sourceFile = program.getSourceFile(file);
    if (!sourceFile) continue;
    const visit = (node: ts.Node): void => {
      if (ts.isSpreadElement(node)) {
        const type = checker.getTypeAtLocation(node.expression);
        if (!isGuaranteedPlainArray(checker, type)) {
          const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
          const snippet = node.parent.getText(sourceFile).replace(/\s+/g, " ").slice(0, 120);
          violations.push(
            `${relative(ROOT, file)}:${line + 1} spreads non-Array type "${checker.typeToString(type)}": ${snippet}`,
          );
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
  }

  assert.deepEqual(violations, [], `Found non-Array spread(s) unsafe under Babel loose mode:\n${violations.join("\n")}`);
});

test("built TapTap H5 dist keeps Array.from instead of spreading iterators or typed arrays", () => {
  const distDir = join(ROOT, "taptap-h5/dist");
  if (!existsSync(distDir)) return;
  const files = collectFiles(distDir, (name) => name.endsWith(".js"));
  assert.ok(files.length > 0, "expected built TapTap H5 dist files");

  const forbidden = /\[\s*\.\.\.(?:new\s+(?:Set|Map|Uint\d+Array|Int\d+Array)\b|[^\]]*\.(?:entries|keys|values)\s*\(\s*\))/;
  const hits: string[] = [];
  for (const file of files) {
    const content = readFileSync(file, "utf8");
    const match = content.match(forbidden);
    if (match) {
      hits.push(`${relative(ROOT, file)}: ${match[0]}`);
    }
  }
  assert.deepEqual(hits, [], `Built dist contains non-Array iterable spread(s):\n${hits.join("\n")}`);
});

function transformArraySpreadsToLooseConcat(code: string): string {
  // Simulates `@babel/plugin-transform-spread` with `{ loose: true }` (Cocos Creator 3.8.x default):
  // `[a, ...b, c]` -> `[a].concat(b, [c])`, `[...b]` -> `[].concat(b)`.
  const sourceFile = ts.createSourceFile("bundle.cjs", code, ts.ScriptTarget.ES2022, true, ts.ScriptKind.JS);
  const transformer: ts.TransformerFactory<ts.SourceFile> = (context) => {
    const { factory } = context;
    const visit = (node: ts.Node): ts.Node => {
      const visited = ts.visitEachChild(node, visit, context);
      if (!ts.isArrayLiteralExpression(visited) || !visited.elements.some((el) => ts.isSpreadElement(el))) {
        return visited;
      }
      const chunks: ts.Expression[] = [];
      let current: ts.Expression[] = [];
      for (const el of visited.elements) {
        if (ts.isSpreadElement(el)) {
          if (current.length > 0) {
            chunks.push(factory.createArrayLiteralExpression(current));
            current = [];
          }
          chunks.push(el.expression);
        } else {
          current.push(el);
        }
      }
      if (current.length > 0) {
        chunks.push(factory.createArrayLiteralExpression(current));
      }
      return factory.createCallExpression(
        factory.createPropertyAccessExpression(factory.createArrayLiteralExpression([]), "concat"),
        undefined,
        chunks,
      );
    };
    return (sf) => ts.visitNode(sf, visit) as ts.SourceFile;
  };
  const result = ts.transform(sourceFile, [transformer]);
  const printer = ts.createPrinter();
  const output = printer.printFile(result.transformed[0]);
  result.dispose();
  return output;
}

test("built TapTap H5 SDK flushes ad_offer, milestones, currency, and queue under Babel loose spread", async () => {
  const distEntry = join(ROOT, "taptap-h5/dist/taptap-h5/src/index.js");
  if (!existsSync(distEntry)) return;

  const bundled = await build({
    entryPoints: [distEntry],
    bundle: true,
    write: false,
    format: "cjs",
    platform: "browser",
    target: "es2020",
    minify: false,
  });
  const looseCode = transformArraySpreadsToLooseConcat(bundled.outputFiles[0].text);
  const mod: { exports: Record<string, any> } = { exports: {} };
  const fn = vm.runInThisContext(`(function(exports, module) {\n${looseCode}\n})`, { filename: "taptap-h5-babel-loose.cjs" });
  fn(mod.exports, mod);

  const { GamePropelTapTapH5Client } = mod.exports;
  assert.equal(typeof GamePropelTapTapH5Client, "function");

  const stored = new Map<string, string>();
  const storage = {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => { stored.set(key, value); },
    removeItem: (key: string) => { stored.delete(key); },
  };
  const postedBatches: Array<Array<{ eventType: string; payload?: Record<string, unknown> }>> = [];
  const jsonResponse = (payload: unknown) => ({
    ok: true,
    status: 200,
    headers: new Headers({ "content-type": "application/json" }),
    text: async () => JSON.stringify(payload),
    json: async () => payload,
  });
  const fetchImpl = async (url: string, init?: { body?: string }) => {
    const body = init?.body ? JSON.parse(init.body) : {};
    if (url.endsWith("/v1/config")) {
      return jsonResponse({
        contextId: "ctx-babel-loose",
        configVersion: 1,
        ttlSeconds: 60,
        experiments: [],
        configFiles: [{ name: "game.json", hash: "h1", contentType: "application/json", sizeBytes: 12 }],
      });
    }
    if (url.includes("/v1/config-files/game.json")) {
      return jsonResponse({ level: 1 });
    }
    if (url.endsWith("/v1/events/batch")) {
      postedBatches.push(body.events ?? []);
      return jsonResponse({ accepted: (body.events ?? []).length, stored: (body.events ?? []).length });
    }
    return jsonResponse({});
  };

  const client = new GamePropelTapTapH5Client({
    baseUrl: "https://sdk.example.test",
    gameKey: "game-key-babel-loose",
    experimentIntegrationVersion: 1,
    userId: "user-1",
    storage,
    fetchImpl,
    autoLifecycle: false,
    autoSessionLifecycle: false,
    autoSessionHeartbeat: false,
    autoUrlAttribution: false,
    eventFlushIntervalMs: 0,
  });

  try {
    assert.equal(await client.waitForReady(), true);
    assert.equal(client.config.number("level", 0), 1);
    assert.equal(client.trackAdOffer("gap_shop_bonus", { placement: "shop" }), true);
    assert.equal(client.tracker.trackMilestone("onboarding", "tutorial_done"), true);
    assert.equal(client.trackCurrencyGain("gold", 50, "reward_ad", 150), true);
    client.tracker.trackSessionEnd();
    await client.flush();

    const allEvents = postedBatches.flat();
    const adOffer = allEvents.find((event) => event.eventType === "ad_offer");
    assert.ok(adOffer, "expected ad_offer event to be flushed under Babel loose spread");
    assert.equal(adOffer.payload?.offerCount, 1);
    assert.equal(adOffer.payload?.placement, "shop");
    assert.ok(allEvents.some((event) => event.eventType === "milestone"), "expected milestone event");
    const currencySummary = allEvents.find((event) => event.eventType === "currency_summary");
    assert.ok(currencySummary, "expected currency_summary event to be flushed under Babel loose spread");
    assert.equal(currencySummary.payload?.currency, "gold");
    assert.equal(currencySummary.payload?.sourceTotal, 50);

    // Verify sha256HexSync produced valid 64-hex hash keys (not corrupted Uint32Array spread).
    const keys = Array.from(stored.keys());
    assert.ok(keys.length > 0, "expected persisted storage entries");
    assert.ok(
      keys.some((key) => /:[a-f0-9]{64}:/.test(key)),
      `expected valid 64-char sha256 key segment, got: ${keys.join(", ")}`,
    );
  } finally {
    client.close();
  }
});
