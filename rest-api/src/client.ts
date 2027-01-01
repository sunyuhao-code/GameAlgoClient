import { SocialEnabledRestClient } from "./social-client.ts";
import { RustProcessScriptRuntime } from "./rust-script-runtime.ts";
import type { GameAlgoRestClientOptions } from "./types.ts";

/** Node/REST entry; the native script runtime is exclusive to this entry. */
export class GameAlgoRestClient extends SocialEnabledRestClient {
  constructor(options: GameAlgoRestClientOptions) {
    super({ ...options, scriptRuntime: options.scriptRuntime ?? new RustProcessScriptRuntime(options.scriptRuntimeBinaryPath) });
  }
}

export { GameAlgoApiError, GameAlgoConfigReader, GameAlgoEventTracker, GameAlgoExperimentExecutor, createEvent } from "./core-client.ts";
export { RustProcessScriptRuntime } from "./rust-script-runtime.ts";
