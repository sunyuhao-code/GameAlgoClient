import { GameAlgoApiError } from "../../rest-api/src/core-client.ts";
import type { GameAlgoFetch, GameAlgoHttpRequest, GameAlgoHttpResponse } from "../../rest-api/src/types.ts";

/** Bound headers and body consumption together. A host fetch may ignore abort. */
export async function fetchWithDeadline(
  fetchImpl: typeof fetch | GameAlgoFetch,
  input: string | URL | Request,
  init: GameAlgoHttpRequest,
  timeoutMs: number,
  isConfig: boolean,
): Promise<GameAlgoHttpResponse> {
  const controller = typeof AbortController === "function" ? new AbortController() : undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new GameAlgoApiError(0, `HTTP request timed out after ${timeoutMs}ms`, "request_timeout"));
      controller?.abort();
    }, timeoutMs);
    timer.unref?.();
  });
  const request = (async (): Promise<GameAlgoHttpResponse> => {
    const response = await (fetchImpl as (input: string | URL | Request, init?: GameAlgoHttpRequest) => Promise<GameAlgoHttpResponse>)(
      input,
      { ...init, ...(controller ? { signal: controller.signal } : {}) },
    );
    const body = await response.text();
    if (isConfig && response.ok) {
      let config: { contextId?: unknown; experiments?: unknown; configFiles?: unknown } | undefined;
      try { config = JSON.parse(body); } catch { /* Invalid configuration remains retryable. */ }
      if (!config || typeof config.contextId !== "string" || !config.contextId.trim()
        || !Array.isArray(config.experiments) || !Array.isArray(config.configFiles)) {
        throw new GameAlgoApiError(0, "Invalid config response: contextId, experiments and configFiles are required", "invalid_config");
      }
    }
    const headers = response.headers && typeof response.headers.get === "function"
      ? response.headers
      : { get: () => null };
    return {
      ok: Boolean(response.ok ?? (response.status >= 200 && response.status < 300)),
      status: response.status,
      headers,
      text: async () => body,
      json: async () => JSON.parse(body),
    };
  })();
  try { return await Promise.race([request, timeout]); }
  finally { if (timer) clearTimeout(timer); }
}
