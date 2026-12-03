import { resolve } from "node:path";

import { createServer } from "vite";

const repositoryRoot = resolve(import.meta.dirname, "../..");
const fixtureRoot = resolve(import.meta.dirname, "fixture");

export async function startGameAlgoE2EServer() {
  const configRequests = [];
  const eventBatches = [];
  const attributionRequests = [];
  const webViewResults = [];
  let resolveWebViewResults;
  const webViewResultsReady = new Promise((resolveResults) => {
    resolveWebViewResults = resolveResults;
  });

  const vite = await createServer({
    root: fixtureRoot,
    logLevel: "error",
    server: {
      host: "127.0.0.1",
      port: 0,
      strictPort: false,
      fs: { allow: [repositoryRoot] },
    },
    plugins: [{
      name: "gamealgo-e2e-api",
      configureServer(server) {
        server.middlewares.use(async (request, response, next) => {
          const url = new URL(request.url ?? "/", "http://gamealgo.test");
          if (request.method !== "POST") {
            next();
            return;
          }
          if (url.pathname === "/v1/config") {
            const body = await readJson(request);
            configRequests.push(body);
            sendJson(response, {
              contextId: `ctx-browser-${configRequests.length}`,
              gameId: "web-browser-e2e",
              environment: "live",
              configVersion: "browser-v1",
              ttlSeconds: 60,
              serverTime: new Date().toISOString(),
              experiments: [{
                key: "browser_strategy",
                experimentId: "experiment-browser",
                variant: "treatment",
                config: { adjustment: "keep", difficulty: "hard" },
              }],
              configFiles: [],
            });
            return;
          }
          if (url.pathname === "/v1/events/batch") {
            const body = await readJson(request);
            eventBatches.push(body);
            sendJson(response, { ok: true, accepted: body.events?.length ?? 0 });
            return;
          }
          if (url.pathname === "/v1/attribution") {
            const body = await readJson(request);
            attributionRequests.push(body);
            sendJson(response, { ok: true, accepted: 1, attributionHash: body.attributionHash });
            return;
          }
          if (url.pathname === "/__webview-result") {
            webViewResults.push(await readJson(request));
            sendJson(response, { ok: true });
            if (webViewResults.length >= 2) resolveWebViewResults(webViewResults);
            return;
          }
          next();
        });
      },
    }],
  });

  await vite.listen();
  const address = vite.httpServer?.address();
  if (!address || typeof address !== "object") {
    await vite.close();
    throw new Error("Vite did not expose a TCP address");
  }
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    configRequests,
    eventBatches,
    attributionRequests,
    webViewResults,
    webViewResultsReady,
    close: () => vite.close(),
  };
}

function readJson(request) {
  return new Promise((resolveBody, reject) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      try {
        resolveBody(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
      } catch (error) {
        reject(error);
      }
    });
    request.on("error", reject);
  });
}

function sendJson(response, body) {
  response.statusCode = 200;
  response.setHeader("content-type", "application/json; charset=utf-8");
  response.end(JSON.stringify(body));
}
