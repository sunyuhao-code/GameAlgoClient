import { sha256HexSync } from "../../rest-api/src/sha256.ts";
import type { GameAlgoStorage, ManagedCloudSaveNativeBackupAdapter } from "../../rest-api/src/types.ts";

export type TapFileSystemManagerLike = {
  readFile?: (options: {
    filePath: string;
    encoding?: string;
    success?: (res: { data?: string | ArrayBuffer }) => void;
    fail?: (err: unknown) => void;
  }) => void;
  writeFile?: (options: {
    filePath: string;
    data: string;
    encoding?: string;
    success?: () => void;
    fail?: (err: unknown) => void;
  }) => void;
  readFileSync?: (filePath: string, encoding?: string) => string | ArrayBuffer;
  writeFileSync?: (filePath: string, data: string, encoding?: string) => void;
};

export type TapFsHostLike = {
  env?: { USER_DATA_PATH?: string };
  getFileSystemManager?: () => TapFileSystemManagerLike | null | undefined;
};

export type TapTapNativeFileBackupOptions = {
  namespace: string;
  slot: string;
  /** Optional host override (defaults to `globalThis.tap`). */
  host?: () => TapFsHostLike | undefined;
  /** Verify written file by reading it back and matching exact content (default true). */
  verifyAfterWrite?: boolean;
};

function defaultTapHost(): TapFsHostLike | undefined {
  return (globalThis as { tap?: TapFsHostLike }).tap;
}

function resolveTapFs(hostGetter: () => TapFsHostLike | undefined): {
  userDataPath: string;
  fs: TapFileSystemManagerLike;
} | null {
  try {
    const host = hostGetter();
    const rawPath = host?.env?.USER_DATA_PATH;
    if (typeof rawPath !== "string" || !rawPath.trim()) return null;
    const fs = host?.getFileSystemManager?.();
    if (!fs || (typeof fs.writeFile !== "function" && typeof fs.writeFileSync !== "function")) return null;
    if (typeof fs.readFile !== "function" && typeof fs.readFileSync !== "function") return null;
    const userDataPath = rawPath.trim().replace(/\/+$/, "");
    return { userDataPath, fs };
  } catch {
    return null;
  }
}

function readTapFileAsync(fs: TapFileSystemManagerLike, filePath: string): Promise<string | null> {
  if (typeof fs.readFile === "function") {
    return new Promise((resolve) => {
      try {
        fs.readFile!({
          filePath,
          encoding: "utf8",
          success: (res) => {
            resolve(typeof res?.data === "string" ? res.data : null);
          },
          fail: () => resolve(null),
        });
      } catch {
        resolve(null);
      }
    });
  }
  if (typeof fs.readFileSync === "function") {
    try {
      const data = fs.readFileSync(filePath, "utf8");
      return Promise.resolve(typeof data === "string" ? data : null);
    } catch {
      return Promise.resolve(null);
    }
  }
  return Promise.resolve(null);
}

function writeTapFileAsync(fs: TapFileSystemManagerLike, filePath: string, data: string): Promise<{ ok: boolean; error?: string }> {
  if (typeof fs.writeFile === "function") {
    return new Promise((resolve) => {
      try {
        fs.writeFile!({
          filePath,
          data,
          encoding: "utf8",
          success: () => resolve({ ok: true }),
          fail: (err) => resolve({ ok: false, error: formatError(err) }),
        });
      } catch (err) {
        resolve({ ok: false, error: formatError(err) });
      }
    });
  }
  if (typeof fs.writeFileSync === "function") {
    try {
      fs.writeFileSync(filePath, data, "utf8");
      return Promise.resolve({ ok: true });
    } catch (err) {
      return Promise.resolve({ ok: false, error: formatError(err) });
    }
  }
  return Promise.resolve({ ok: false, error: "tap_fs_unavailable" });
}

function formatError(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (err && typeof err === "object" && "errMsg" in err && typeof (err as { errMsg: unknown }).errMsg === "string") {
    return (err as { errMsg: string }).errMsg;
  }
  return String(err ?? "unknown_error");
}

/**
 * TapTap H5 native filesystem A/B double-file backup adapter.
 * Alternates between `ga_save_<hash>_a.json` and `ga_save_<hash>_b.json` inside
 * `tap.env.USER_DATA_PATH` so a mid-write crash or WebView localStorage eviction
 * still leaves at least one intact local copy.
 */
export class TapTapNativeFileBackup implements ManagedCloudSaveNativeBackupAdapter {
  readonly name = "taptap_fs_ab";
  private readonly hostGetter: () => TapFsHostLike | undefined;
  private readonly verifyAfterWrite: boolean;
  private readonly fileHash: string;
  private nextSlot: "a" | "b" = "a";

  constructor(options: TapTapNativeFileBackupOptions) {
    this.hostGetter = options.host ?? defaultTapHost;
    this.verifyAfterWrite = options.verifyAfterWrite !== false;
    this.fileHash = sha256HexSync(`${options.namespace}\0${options.slot}`).slice(0, 16);
  }

  isAvailable(): boolean {
    return resolveTapFs(this.hostGetter) !== null;
  }

  private paths(userDataPath: string): { a: string; b: string } {
    return {
      a: `${userDataPath}/ga_save_${this.fileHash}_a.json`,
      b: `${userDataPath}/ga_save_${this.fileHash}_b.json`,
    };
  }

  async readAll(): Promise<string[]> {
    const resolved = resolveTapFs(this.hostGetter);
    if (!resolved) return [];
    const { a, b } = this.paths(resolved.userDataPath);
    const [rawA, rawB] = await Promise.all([
      readTapFileAsync(resolved.fs, a),
      readTapFileAsync(resolved.fs, b),
    ]);
    const out: string[] = [];
    if (rawA) out.push(rawA);
    if (rawB) out.push(rawB);
    return out;
  }

  async write(rawEnvelope: string): Promise<{ ok: boolean; error?: string }> {
    const resolved = resolveTapFs(this.hostGetter);
    if (!resolved) return { ok: false, error: "tap_fs_unavailable" };
    const paths = this.paths(resolved.userDataPath);
    const target = this.nextSlot;
    const filePath = paths[target];
    const writeRes = await writeTapFileAsync(resolved.fs, filePath, rawEnvelope);
    if (!writeRes.ok) return writeRes;
    if (this.verifyAfterWrite) {
      const readBack = await readTapFileAsync(resolved.fs, filePath);
      if (readBack !== rawEnvelope) {
        return { ok: false, error: "native_fs_verify_mismatch" };
      }
    }
    this.nextSlot = target === "a" ? "b" : "a";
    return { ok: true };
  }

  writeSync(rawEnvelope: string): { ok: boolean; error?: string } {
    const resolved = resolveTapFs(this.hostGetter);
    if (!resolved) return { ok: false, error: "tap_fs_unavailable" };
    if (typeof resolved.fs.writeFileSync !== "function") {
      // Fallback: kick off async write best-effort when sync API isn't exposed.
      void this.write(rawEnvelope);
      return { ok: true };
    }
    const paths = this.paths(resolved.userDataPath);
    const target = this.nextSlot;
    const filePath = paths[target];
    try {
      resolved.fs.writeFileSync(filePath, rawEnvelope, "utf8");
      if (this.verifyAfterWrite && typeof resolved.fs.readFileSync === "function") {
        const readBack = resolved.fs.readFileSync(filePath, "utf8");
        if (readBack !== rawEnvelope) {
          return { ok: false, error: "native_fs_verify_mismatch" };
        }
      }
      this.nextSlot = target === "a" ? "b" : "a";
      return { ok: true };
    } catch (err) {
      return { ok: false, error: formatError(err) };
    }
  }
}

type DurableStorageLike = GameAlgoStorage & {
  getItemDurably?(key: string): Promise<string | undefined>;
  setItemDurably?(key: string, value: string): Promise<void>;
  removeItemDurably?(key: string): Promise<void>;
  getSyncItem?(key: string): string | undefined;
  setSyncItem?(key: string, value: string): boolean;
  removeSyncItem?(key: string): void;
};

type IdentityMirrorPayload = {
  format: 1;
  keys: Record<string, string>;
  checksum: string;
};

const IDENTITY_KEY_PREFIX = "gamealgo:v1:identity:";

/**
 * Wraps browser storage to transparently mirror SDK anonymous identity keys
 * (`gamealgo:v1:identity:*`) into `tap.env.USER_DATA_PATH`.
 *
 * When a TapTap H5 WebView clears `localStorage` and IndexedDB on app restart,
 * the player's anonymous `userId` is recovered from the native filesystem so
 * cloud saves remain bound to the same player slot.
 */
export class TapTapIdentityBackupStorage implements DurableStorageLike {
  private readonly inner: DurableStorageLike;
  private readonly hostGetter: () => TapFsHostLike | undefined;
  private readonly fileHash: string;
  private cachedMirror: Record<string, string> | null = null;
  private mirrorLoaded = false;
  private mirrorWriteChain: Promise<void> = Promise.resolve();

  constructor(
    inner: DurableStorageLike,
    options: { namespace: string; host?: () => TapFsHostLike | undefined },
  ) {
    this.inner = inner;
    this.hostGetter = options.host ?? defaultTapHost;
    this.fileHash = sha256HexSync(`identity\0${options.namespace}`).slice(0, 16);
  }

  private mirrorPath(userDataPath: string): string {
    return `${userDataPath}/ga_id_${this.fileHash}.json`;
  }

  private async loadMirror(): Promise<Record<string, string>> {
    if (this.mirrorLoaded && this.cachedMirror) return this.cachedMirror;
    this.mirrorLoaded = true;
    const resolved = resolveTapFs(this.hostGetter);
    if (!resolved) {
      this.cachedMirror = {};
      return this.cachedMirror;
    }
    const raw = await readTapFileAsync(resolved.fs, this.mirrorPath(resolved.userDataPath));
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as Partial<IdentityMirrorPayload>;
        if (parsed && parsed.format === 1 && parsed.keys && typeof parsed.keys === "object" && !Array.isArray(parsed.keys)) {
          const expected = sha256HexSync(JSON.stringify(parsed.keys)).slice(0, 16);
          if (parsed.checksum === expected) {
            this.cachedMirror = { ...parsed.keys };
            return this.cachedMirror;
          }
        }
      } catch {
        // Ignore corrupt identity mirror.
      }
    }
    this.cachedMirror = {};
    return this.cachedMirror;
  }

  private persistMirror(keys: Record<string, string>): Promise<void> {
    const resolved = resolveTapFs(this.hostGetter);
    if (!resolved) return Promise.resolve();
    const sortedKeys: Record<string, string> = {};
    for (const k of Object.keys(keys).sort()) sortedKeys[k] = keys[k];
    const payload: IdentityMirrorPayload = {
      format: 1,
      keys: sortedKeys,
      checksum: sha256HexSync(JSON.stringify(sortedKeys)).slice(0, 16),
    };
    const raw = JSON.stringify(payload);
    const filePath = this.mirrorPath(resolved.userDataPath);
    this.mirrorWriteChain = this.mirrorWriteChain
      .then(() => writeTapFileAsync(resolved.fs, filePath, raw))
      .then(() => undefined, () => undefined);
    return this.mirrorWriteChain;
  }

  async getItem(key: string): Promise<string | undefined> {
    const existing = await this.inner.getItem(key);
    const normalized = existing ?? undefined;
    if (normalized !== undefined || !key.startsWith(IDENTITY_KEY_PREFIX)) return normalized;
    const mirror = await this.loadMirror();
    const recovered = mirror[key];
    if (typeof recovered === "string" && recovered) {
      // Re-hydrate browser storage best-effort.
      void Promise.resolve(this.inner.setItem(key, recovered)).catch(() => undefined);
      return recovered;
    }
    return undefined;
  }

  async setItem(key: string, value: string): Promise<void> {
    await this.inner.setItem(key, value);
    if (key.startsWith(IDENTITY_KEY_PREFIX)) {
      const mirror = await this.loadMirror();
      if (mirror[key] !== value) {
        mirror[key] = value;
        await this.persistMirror(mirror);
      }
    }
  }

  async removeItem(key: string): Promise<void> {
    await this.inner.removeItem?.(key);
    if (key.startsWith(IDENTITY_KEY_PREFIX)) {
      const mirror = await this.loadMirror();
      if (key in mirror) {
        delete mirror[key];
        await this.persistMirror(mirror);
      }
    }
  }

  getItemDurably(key: string): Promise<string | undefined> {
    return this.inner.getItemDurably ? this.inner.getItemDurably(key) : this.getItem(key);
  }

  setItemDurably(key: string, value: string): Promise<void> {
    return this.inner.setItemDurably ? this.inner.setItemDurably(key, value) : this.setItem(key, value);
  }

  removeItemDurably(key: string): Promise<void> {
    return this.inner.removeItemDurably ? this.inner.removeItemDurably(key) : this.removeItem(key);
  }

  getSyncItem(key: string): string | undefined {
    return this.inner.getSyncItem?.(key);
  }

  setSyncItem(key: string, value: string): boolean {
    return this.inner.setSyncItem ? this.inner.setSyncItem(key, value) : false;
  }

  removeSyncItem(key: string): void {
    this.inner.removeSyncItem?.(key);
  }
}
