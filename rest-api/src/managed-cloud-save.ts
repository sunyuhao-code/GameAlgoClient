import { sha256HexSync } from "./sha256.ts";
import { encodeUtf8 } from "./utf8.ts";
import type {
  CloudSaveConflictCurrent,
  CloudSaveGetOptions,
  CloudSavePutOptions,
  CloudSaveReadResult,
  CloudSaveWriteResult,
  GameAlgoStorage,
  JsonValue,
  ManagedCloudSave,
  ManagedCloudSaveCloudStatus,
  ManagedCloudSaveConflict,
  ManagedCloudSaveDiagnostics,
  ManagedCloudSaveFlushResult,
  ManagedCloudSaveLoadResult,
  ManagedCloudSaveMergeDecision,
  ManagedCloudSaveNativeBackupAdapter,
  ManagedCloudSaveOptions,
  ManagedCloudSavePayloadFieldSize,
  ManagedCloudSavePayloadWarning,
  ManagedCloudSaveSetResult,
  ManagedCloudSaveSource,
  ManagedCloudSaveSyncState,
} from "./types.ts";

const ENVELOPE_FORMAT = 1;
const DEFAULT_MIN_SYNC_INTERVAL_MS = 60_000;
const MIN_AUTO_SYNC_INTERVAL_FLOOR_MS = 10_000;
const DEFAULT_NATIVE_BACKUP_INTERVAL_MS = 10_000;
const DEFAULT_PAYLOAD_WARN_BYTES = 32 * 1024;
const MAX_BACKOFF_MS = 120_000;

type ManagedCloudSaveEnvelope<T> = {
  format: typeof ENVELOPE_FORMAT;
  slot: string;
  schemaVersion: number;
  seq: number;
  savedAt: number;
  deviceId: string;
  checksum: string;
  lastSyncedRevision: number;
  lastSyncedEtag?: string;
  lastSyncedHash?: string;
  data: T;
};

type SyncStorageLike = GameAlgoStorage & {
  getSyncItem?: (key: string) => string | undefined;
  setSyncItem?: (key: string, value: string) => boolean;
};

export type ManagedCloudSaveHostBridge = {
  storage?: GameAlgoStorage;
  now: () => number;
  logger?: (message: string) => void;
  defaultLocalStorageKey: (slot: string) => string;
  defaultDeviceIdKey: () => string;
  isClientClosed: () => boolean;
  getCloudSave: <T = JsonValue>(slot: string, options?: CloudSaveGetOptions) => Promise<CloudSaveReadResult<T>>;
  putCloudSave: <T = JsonValue>(slot: string, data: T, options?: CloudSavePutOptions) => Promise<CloudSaveWriteResult>;
  seedCloudSaveEtagCache: <T = JsonValue>(
    slot: string,
    seed: { etag: string; revision: number; data: T; updatedAt: string | null },
    options?: { userId?: string; isDebug?: boolean },
  ) => Promise<void>;
  isApiError: (error: unknown) => error is { status: number; code: string; message: string; details?: Record<string, unknown> };
  onDispose: () => void;
};

export function createManagedCloudSave<T = JsonValue>(
  slot: string,
  options: ManagedCloudSaveOptions<T>,
  host: ManagedCloudSaveHostBridge,
): ManagedCloudSave<T> {
  const cleanSlot = slot.trim();
  if (!cleanSlot) throw new Error("slot is required");
  if (typeof options.defaultData !== "function") throw new Error("defaultData function is required");

  const schemaVersion = options.schemaVersion !== undefined && Number.isInteger(options.schemaVersion) && options.schemaVersion >= 1
    ? options.schemaVersion
    : 1;
  const minSyncIntervalMs = options.minSyncIntervalMs !== undefined && Number.isFinite(options.minSyncIntervalMs)
    ? Math.max(MIN_AUTO_SYNC_INTERVAL_FLOOR_MS, Math.floor(options.minSyncIntervalMs))
    : DEFAULT_MIN_SYNC_INTERVAL_MS;
  const nativeBackupIntervalMs = options.nativeBackupIntervalMs !== undefined && Number.isFinite(options.nativeBackupIntervalMs)
    ? Math.max(0, Math.floor(options.nativeBackupIntervalMs))
    : DEFAULT_NATIVE_BACKUP_INTERVAL_MS;
  const payloadWarnBytes = options.payloadWarnBytes !== undefined && Number.isFinite(options.payloadWarnBytes)
    ? Math.max(0, Math.floor(options.payloadWarnBytes))
    : DEFAULT_PAYLOAD_WARN_BYTES;
  const maxRetries = options.maxRetries !== undefined && Number.isInteger(options.maxRetries)
    ? Math.max(0, Math.min(10, options.maxRetries))
    : 3;
  const localKey = options.localStorageKey?.trim() || host.defaultLocalStorageKey(cleanSlot);
  const nativeBackup: ManagedCloudSaveNativeBackupAdapter | undefined = options.nativeBackup === false
    ? undefined
    : options.nativeBackup;
  const storage = host.storage as SyncStorageLike | undefined;

  let disposed = false;
  let deviceId = loadOrCreateDeviceId(storage, host.defaultDeviceIdKey());
  let currentData: T | null = null;
  let seq = 0;
  let lastSavedAt: number | null = null;
  let lastSyncedRevision = 0;
  let lastSyncedEtag: string | undefined;
  let lastSyncedHash: string | undefined;
  let currentCloudHash: string | undefined;
  let payloadBytes = 0;
  let largestFields: ManagedCloudSavePayloadFieldSize[] = [];
  let warnedPayloadKey = "";

  let syncState: ManagedCloudSaveSyncState = "idle";
  let canAutoSyncCloud = false;
  let cloudWriteBlockedReason: string | null = "not_loaded";
  let pendingConflict: ManagedCloudSaveConflict<T> | null = null;
  let cloudDirty = false;
  let nativeDirty = false;
  let cloudInflight: Promise<ManagedCloudSaveFlushResult<T>> | null = null;
  let nativeInflight: Promise<void> | null = null;
  let cloudTimer: ReturnType<typeof setTimeout> | undefined;
  let nativeTimer: ReturnType<typeof setTimeout> | undefined;
  let lastLocalSaveAt: number | null = null;
  let lastLocalError: string | null = null;
  let lastNativeFsSaveAt: number | null = null;
  let lastNativeFsError: string | null = null;
  let lastCloudSyncAt: number | null = null;
  let lastCloudError: string | null = null;
  let retryAfterAt = 0;
  let consecutiveFailures = 0;
  let cloudFlushCount = 0;
  let cloudSkippedUnchangedCount = 0;
  let cloud304Hits = 0;

  function setSyncState(next: ManagedCloudSaveSyncState): void {
    if (syncState === next) return;
    syncState = next;
    try {
      options.onSyncStateChange?.(next);
    } catch {
      // User callback must not break save state machine.
    }
  }

  function projectCloudData(data: T): T {
    return options.pickCloudData ? options.pickCloudData(data) : data;
  }

  function computeCloudHashAndMetrics(data: T): { cloudData: T; hash: string; bytes: number; fields: ManagedCloudSavePayloadFieldSize[] } {
    const cloudData = projectCloudData(data);
    const json = stableJsonStringify(cloudData);
    const bytes = encodeUtf8(json).byteLength;
    const hash = sha256HexSync(json).slice(0, 24);
    const fields = analyzeLargestFields(cloudData, bytes);
    return { cloudData, hash, bytes, fields };
  }

  function maybeWarnLargePayload(bytes: number, fields: ManagedCloudSavePayloadFieldSize[]): void {
    if (payloadWarnBytes <= 0 || bytes <= payloadWarnBytes) return;
    const topKey = fields[0]?.field ?? "";
    const warnKey = `${Math.floor(bytes / 4096)}:${topKey}`;
    if (warnKey === warnedPayloadKey) return;
    warnedPayloadKey = warnKey;
    const breakdown = fields.slice(0, 3).map(f => `${f.field}=${formatKb(f.bytes)} (${f.percent}%)`).join(", ");
    const message = `[GameAlgoSDK] Cloud save slot "${cleanSlot}" payload is ${formatKb(bytes)} (exceeds ${formatKb(payloadWarnBytes)} recommendation)${breakdown ? `; largest fields: ${breakdown}` : ""}. Consider using pickCloudData() to exclude local-only caches/replay buffers.`;
    try {
      host.logger?.(message);
    } catch {
      // Optional logger.
    }
    try {
      options.onPayloadWarning?.({
        slot: cleanSlot,
        payloadBytes: bytes,
        thresholdBytes: payloadWarnBytes,
        largestFields: fields,
        message,
      });
    } catch {
      // Optional warning callback.
    }
  }

  function buildEnvelope(data: T, nowMs: number): { envelope: ManagedCloudSaveEnvelope<T>; raw: string } {
    const dataJson = stableJsonStringify(data);
    const checksum = sha256HexSync(dataJson).slice(0, 16);
    const envelope: ManagedCloudSaveEnvelope<T> = {
      format: ENVELOPE_FORMAT,
      slot: cleanSlot,
      schemaVersion,
      seq,
      savedAt: nowMs,
      deviceId,
      checksum,
      lastSyncedRevision,
      ...(lastSyncedEtag ? { lastSyncedEtag } : {}),
      ...(lastSyncedHash ? { lastSyncedHash } : {}),
      data,
    };
    return { envelope, raw: JSON.stringify(envelope) };
  }

  function persistLocalSyncAndAsync(raw: string, nowMs: number): { ok: boolean; error?: string } {
    let syncWritten = false;
    let syncError: string | undefined;
    if (storage?.setSyncItem) {
      const ok = storage.setSyncItem(localKey, raw);
      if (ok) {
        syncWritten = true;
      } else {
        syncError = "local_sync_write_failed";
      }
    }
    if (storage) {
      void Promise.resolve(storage.setItem(localKey, raw)).then(() => {
        lastLocalSaveAt = nowMs;
        lastLocalError = null;
      }, (error: unknown) => {
        lastLocalError = error instanceof Error ? error.message : String(error);
      });
    }
    if (syncWritten || !storage?.setSyncItem) {
      lastLocalSaveAt = nowMs;
      lastLocalError = null;
      return { ok: true };
    }
    lastLocalError = syncError ?? "local_write_failed";
    return { ok: false, error: lastLocalError };
  }

  async function persistLocalAndNativeNow(data: T, nowMs: number, syncNativeOnly = false): Promise<void> {
    const { raw } = buildEnvelope(data, nowMs);
    if (storage) {
      try {
        storage.setSyncItem?.(localKey, raw);
        await storage.setItem(localKey, raw);
        lastLocalSaveAt = nowMs;
        lastLocalError = null;
      } catch (error) {
        lastLocalError = error instanceof Error ? error.message : String(error);
      }
    }
    if (nativeBackup?.isAvailable()) {
      nativeDirty = false;
      clearNativeTimer();
      if (syncNativeOnly && nativeBackup.writeSync) {
        const res = nativeBackup.writeSync(raw);
        if (res.ok) {
          lastNativeFsSaveAt = nowMs;
          lastNativeFsError = null;
        } else {
          lastNativeFsError = res.error ?? "native_sync_write_failed";
        }
        return;
      }
      await writeNativeBackupSerialized(raw, nowMs);
    }
  }

  async function writeNativeBackupSerialized(raw: string, nowMs: number): Promise<void> {
    if (!nativeBackup?.isAvailable()) return;
    const prev = nativeInflight;
    const run = (async () => {
      if (prev) {
        try { await prev; } catch { /* ignore */ }
      }
      try {
        const res = await nativeBackup.write(raw);
        if (res.ok) {
          lastNativeFsSaveAt = nowMs;
          lastNativeFsError = null;
        } else {
          lastNativeFsError = res.error ?? "native_write_failed";
          nativeDirty = true;
        }
      } catch (error) {
        lastNativeFsError = error instanceof Error ? error.message : String(error);
        nativeDirty = true;
      }
    })();
    nativeInflight = run;
    await run;
    if (nativeInflight === run) nativeInflight = null;
  }

  function clearCloudTimer(): void {
    if (cloudTimer) {
      clearTimeout(cloudTimer);
      cloudTimer = undefined;
    }
  }

  function clearNativeTimer(): void {
    if (nativeTimer) {
      clearTimeout(nativeTimer);
      nativeTimer = undefined;
    }
  }

  function scheduleNativeBackup(delayMs = nativeBackupIntervalMs): void {
    if (disposed || !nativeBackup?.isAvailable()) return;
    if (delayMs <= 0) {
      clearNativeTimer();
      if (currentData !== null) {
        const nowMs = host.now();
        nativeDirty = false;
        const { raw } = buildEnvelope(currentData, nowMs);
        void writeNativeBackupSerialized(raw, nowMs);
      }
      return;
    }
    if (nativeTimer) return;
    nativeTimer = setTimeout(() => {
      nativeTimer = undefined;
      if (disposed || !nativeDirty || currentData === null) return;
      const nowMs = host.now();
      nativeDirty = false;
      const { raw } = buildEnvelope(currentData, nowMs);
      void writeNativeBackupSerialized(raw, nowMs);
    }, delayMs);
    nativeTimer.unref?.();
  }

  function scheduleCloudSync(delayMs?: number): void {
    if (disposed || host.isClientClosed() || !canAutoSyncCloud || pendingConflict) return;
    if (!cloudDirty) return;
    const nowMs = host.now();
    const earliestByInterval = lastCloudSyncAt !== null ? (lastCloudSyncAt + minSyncIntervalMs - nowMs) : minSyncIntervalMs;
    const earliestByBackoff = retryAfterAt > nowMs ? (retryAfterAt - nowMs) : 0;
    const effectiveDelay = delayMs !== undefined
      ? Math.max(delayMs, earliestByBackoff)
      : Math.max(0, earliestByInterval, earliestByBackoff);
    if (cloudTimer) return;
    cloudTimer = setTimeout(() => {
      cloudTimer = undefined;
      if (disposed || host.isClientClosed()) return;
      void flush({ reason: "scheduled" });
    }, Math.max(10, effectiveDelay));
    cloudTimer.unref?.();
  }

  function parseAndMigrateEnvelope(raw: string): ManagedCloudSaveEnvelope<T> | null {
    const parsed = parseEnvelope<T>(raw, cleanSlot);
    if (!parsed) return null;
    if (parsed.schemaVersion < schemaVersion && options.migrate) {
      try {
        // Preserve pre-migration raw snapshot in local storage before migrating.
        const backupKey = `${localKey}:pre-migration-v${parsed.schemaVersion}`;
        storage?.setSyncItem?.(backupKey, raw);
        if (storage) void Promise.resolve(storage.setItem(backupKey, raw)).catch(() => undefined);
      } catch {
        // Best effort backup.
      }
      const migrated = options.migrate(parsed.data, parsed.schemaVersion);
      return {
        ...parsed,
        schemaVersion,
        data: migrated,
      };
    }
    return parsed;
  }

  async function readBestLocalCandidate(): Promise<{
    envelope: ManagedCloudSaveEnvelope<T>;
    source: "local" | "native_fs";
  } | null> {
    const candidates: Array<{ envelope: ManagedCloudSaveEnvelope<T>; source: "local" | "native_fs" }> = [];
    const seenRaw = new Set<string>();

    // 1. Synchronous localStorage snapshot
    try {
      const syncRaw = storage?.getSyncItem?.(localKey);
      if (syncRaw && !seenRaw.has(syncRaw)) {
        seenRaw.add(syncRaw);
        const env = parseAndMigrateEnvelope(syncRaw);
        if (env) candidates.push({ envelope: env, source: "local" });
      }
    } catch {
      // Ignore sync read errors; check async/native layers next.
    }

    // 2. Async durable browser storage (IndexedDB / fallback)
    if (storage) {
      try {
        const asyncRaw = await storage.getItem(localKey);
        if (asyncRaw && !seenRaw.has(asyncRaw)) {
          seenRaw.add(asyncRaw);
          const env = parseAndMigrateEnvelope(asyncRaw);
          if (env) candidates.push({ envelope: env, source: "local" });
        }
      } catch (error) {
        lastLocalError = error instanceof Error ? error.message : String(error);
      }
    }

    // 3. TapTap native FS A/B backup files
    if (nativeBackup?.isAvailable()) {
      try {
        const nativeRaws = await nativeBackup.readAll();
        for (const raw of nativeRaws) {
          if (!raw || seenRaw.has(raw)) continue;
          seenRaw.add(raw);
          const env = parseAndMigrateEnvelope(raw);
          if (env) candidates.push({ envelope: env, source: "native_fs" });
        }
      } catch (error) {
        lastNativeFsError = error instanceof Error ? error.message : String(error);
      }
    }

    if (candidates.length === 0) return null;
    candidates.sort((a, b) =>
      (b.envelope.seq - a.envelope.seq)
      || (b.envelope.lastSyncedRevision - a.envelope.lastSyncedRevision)
      || (b.envelope.savedAt - a.envelope.savedAt),
    );
    return candidates[0];
  }

  async function resolveDivergence(
    localData: T,
    remoteData: T,
    remoteMeta: { revision: number; updatedAt: string | null },
  ): Promise<ManagedCloudSaveMergeDecision<T>> {
    if (!options.merge) {
      return { action: "conflict" };
    }
    return await options.merge({
      slot: cleanSlot,
      local: cloneJson(localData),
      remote: cloneJson(remoteData),
      localMeta: {
        revision: lastSyncedRevision,
        seq,
        savedAt: lastSavedAt ?? undefined,
        deviceId,
        schemaVersion,
      },
      remoteMeta: {
        revision: remoteMeta.revision,
        updatedAt: remoteMeta.updatedAt,
      },
    });
  }

  function enterConflictState(
    localData: T,
    remoteData: T,
    remoteMeta: { revision: number; updatedAt: string | null },
  ): ManagedCloudSaveConflict<T> {
    const conflict: ManagedCloudSaveConflict<T> = {
      slot: cleanSlot,
      local: cloneJson(localData),
      remote: cloneJson(remoteData),
      localMeta: {
        revision: lastSyncedRevision,
        seq,
        savedAt: lastSavedAt ?? undefined,
        deviceId,
        schemaVersion,
      },
      remoteMeta: {
        revision: remoteMeta.revision,
        updatedAt: remoteMeta.updatedAt,
      },
    };
    pendingConflict = conflict;
    canAutoSyncCloud = false;
    cloudWriteBlockedReason = "conflict_pending";
    clearCloudTimer();
    setSyncState("conflict");
    try {
      options.onConflict?.(conflict);
    } catch {
      // User callback error should not leave state inconsistent.
    }
    return conflict;
  }

  function applyLoadedState(data: T, nowMs: number): void {
    currentData = cloneJson(data);
    const metrics = computeCloudHashAndMetrics(currentData);
    currentCloudHash = metrics.hash;
    payloadBytes = metrics.bytes;
    largestFields = metrics.fields;
    lastSavedAt = lastSavedAt ?? nowMs;
  }

  async function load(): Promise<ManagedCloudSaveLoadResult<T>> {
    if (disposed) throw new Error("ManagedCloudSave has been disposed");
    setSyncState("loading");
    const nowMs = host.now();

    const localBest = await readBestLocalCandidate();
    if (localBest) {
      const env = localBest.envelope;
      seq = Math.max(seq, env.seq);
      lastSavedAt = env.savedAt;
      deviceId = env.deviceId || deviceId;
      lastSyncedRevision = env.lastSyncedRevision;
      lastSyncedEtag = env.lastSyncedEtag;
      lastSyncedHash = env.lastSyncedHash;
      applyLoadedState(env.data, nowMs);

      // Seed SDK ETag cache from persisted envelope so cold starts hit 304 (0 egress bytes)!
      if (env.lastSyncedEtag && env.lastSyncedRevision > 0) {
        try {
          await host.seedCloudSaveEtagCache(
            cleanSlot,
            {
              etag: env.lastSyncedEtag,
              revision: env.lastSyncedRevision,
              data: projectCloudData(env.data),
              updatedAt: new Date(env.savedAt).toISOString(),
            },
            { userId: options.userId, isDebug: options.isDebug },
          );
        } catch {
          // Best-effort cache seeding.
        }
      }
    }

    // Attempt cloud read to align with authoritative revision (using ETag when seeded).
    let cloudRes: CloudSaveReadResult<T> | null = null;
    let cloudErrMessage: string | undefined;
    try {
      cloudRes = await host.getCloudSave<T>(cleanSlot, {
        userId: options.userId,
        isDebug: options.isDebug,
        timeoutMs: options.timeoutMs,
        signal: options.signal,
      });
      lastCloudError = null;
      consecutiveFailures = 0;
    } catch (error) {
      cloudErrMessage = error instanceof Error ? error.message : String(error);
      lastCloudError = cloudErrMessage;
    }

    // Case 1: Cloud unavailable / offline / timed out
    if (!cloudRes) {
      if (localBest) {
        // If local was previously synced with cloud (lastSyncedRevision > 0), we have a verified
        // CAS base revision so offline play is safe: later flush uses expectedRevision and 409 protects remote.
        // If local was NEVER synced (lastSyncedRevision === 0), block cloud writes until cloud state is verified!
        const hasVerifiedBase = localBest.envelope.lastSyncedRevision > 0;
        canAutoSyncCloud = hasVerifiedBase;
        cloudWriteBlockedReason = hasVerifiedBase ? null : "unverified_cloud_state";
        cloudDirty = hasVerifiedBase && currentCloudHash !== lastSyncedHash;
        setSyncState(hasVerifiedBase ? "offline" : "blocked");
        // Re-mirror local/native layers (e.g. if localStorage was wiped and we recovered from native_fs)
        if (localBest.source === "native_fs") {
          await persistLocalAndNativeNow(currentData!, nowMs);
        }
        return {
          slot: cleanSlot,
          data: cloneJson(currentData!),
          source: localBest.source,
          cloudStatus: "offline",
          revision: lastSyncedRevision,
          seq,
          canAutoSyncCloud,
          ...(cloudWriteBlockedReason ? { cloudWriteBlockedReason } : {}),
          cloudError: cloudErrMessage,
        };
      }

      // CRITICAL ANTI-LOSS GUARD: No local save AND cloud check failed.
      // Never treat read failure as "no save exists" and never allow empty default to overwrite cloud!
      const fallback = options.defaultData();
      applyLoadedState(fallback, nowMs);
      canAutoSyncCloud = false;
      cloudWriteBlockedReason = "unverified_cloud_state";
      cloudDirty = false;
      setSyncState("blocked");
      return {
        slot: cleanSlot,
        data: cloneJson(currentData!),
        source: "empty",
        cloudStatus: "error",
        revision: 0,
        seq,
        canAutoSyncCloud: false,
        cloudWriteBlockedReason,
        cloudError: cloudErrMessage,
      };
    }

    // Case 2: Cloud returned 304 Not Modified (cold-start ETag hit -> 0 bytes downloaded!)
    if (cloudRes.exists && cloudRes.notModified && localBest) {
      cloud304Hits += 1;
      lastSyncedRevision = cloudRes.revision;
      if (cloudRes.etag) lastSyncedEtag = cloudRes.etag;
      canAutoSyncCloud = true;
      cloudWriteBlockedReason = null;
      const hasUnsyncedLocalEdits = currentCloudHash !== lastSyncedHash;
      cloudDirty = hasUnsyncedLocalEdits;
      setSyncState(hasUnsyncedLocalEdits ? "dirty" : "synced");
      if (localBest.source === "native_fs") {
        await persistLocalAndNativeNow(currentData!, nowMs);
      }
      if (hasUnsyncedLocalEdits) scheduleCloudSync();
      return {
        slot: cleanSlot,
        data: cloneJson(currentData!),
        source: localBest.source,
        cloudStatus: "not_modified",
        revision: lastSyncedRevision,
        seq,
        canAutoSyncCloud: true,
      };
    }

    // Case 3: Cloud confirmed no active save exists
    if (!cloudRes.exists) {
      lastSyncedRevision = cloudRes.revision; // 0 for virgin slot, or tombstone revision
      lastSyncedEtag = undefined;
      canAutoSyncCloud = true;
      cloudWriteBlockedReason = null;
      if (localBest) {
        // Local/native save exists while cloud is empty (e.g. first cloud migration).
        cloudDirty = true;
        setSyncState("dirty");
        await persistLocalAndNativeNow(currentData!, nowMs);
        scheduleCloudSync();
        return {
          slot: cleanSlot,
          data: cloneJson(currentData!),
          source: localBest.source,
          cloudStatus: "not_found",
          revision: lastSyncedRevision,
          seq,
          canAutoSyncCloud: true,
        };
      }
      const fresh = options.defaultData();
      applyLoadedState(fresh, nowMs);
      cloudDirty = false;
      setSyncState("idle");
      return {
        slot: cleanSlot,
        data: cloneJson(currentData!),
        source: "empty",
        cloudStatus: "not_found",
        revision: lastSyncedRevision,
        seq,
        canAutoSyncCloud: true,
      };
    }

    // Case 4: Cloud returned 200 with existing remote data
    const remoteData = cloudRes.data;
    const remoteMetrics = computeCloudHashAndMetrics(remoteData);

    if (!localBest) {
      seq += 1;
      lastSyncedRevision = cloudRes.revision;
      lastSyncedEtag = cloudRes.etag;
      lastSyncedHash = remoteMetrics.hash;
      applyLoadedState(remoteData, nowMs);
      canAutoSyncCloud = true;
      cloudWriteBlockedReason = null;
      cloudDirty = false;
      setSyncState("synced");
      await persistLocalAndNativeNow(currentData!, nowMs);
      return {
        slot: cleanSlot,
        data: cloneJson(currentData!),
        source: "cloud",
        cloudStatus: "synced",
        revision: lastSyncedRevision,
        seq,
        canAutoSyncCloud: true,
      };
    }

    const localHasUnsyncedEdits = lastSyncedHash === undefined
      ? currentCloudHash !== remoteMetrics.hash
      : currentCloudHash !== lastSyncedHash;
    const remoteAdvanced = cloudRes.revision !== lastSyncedRevision;

    // 4a. Exact same content or clean fast-forward (no unsynced local changes)
    if (!localHasUnsyncedEdits || currentCloudHash === remoteMetrics.hash) {
      if (remoteAdvanced) seq += 1;
      lastSyncedRevision = cloudRes.revision;
      lastSyncedEtag = cloudRes.etag;
      lastSyncedHash = remoteMetrics.hash;
      // If pickCloudData is used and contents match, keep local full data; if remote advanced, take remote.
      if (remoteAdvanced && currentCloudHash !== remoteMetrics.hash) {
        applyLoadedState(remoteData, nowMs);
      }
      canAutoSyncCloud = true;
      cloudWriteBlockedReason = null;
      cloudDirty = false;
      setSyncState("synced");
      await persistLocalAndNativeNow(currentData!, nowMs);
      return {
        slot: cleanSlot,
        data: cloneJson(currentData!),
        source: remoteAdvanced && currentCloudHash !== remoteMetrics.hash ? "cloud" : localBest.source,
        cloudStatus: "synced",
        revision: lastSyncedRevision,
        seq,
        canAutoSyncCloud: true,
      };
    }

    // 4b. Local has unsynced edits and remote has NOT moved since our last sync -> local is strictly ahead
    if (!remoteAdvanced) {
      if (cloudRes.etag) lastSyncedEtag = cloudRes.etag;
      canAutoSyncCloud = true;
      cloudWriteBlockedReason = null;
      cloudDirty = true;
      setSyncState("dirty");
      if (localBest.source === "native_fs") {
        await persistLocalAndNativeNow(currentData!, nowMs);
      }
      scheduleCloudSync();
      return {
        slot: cleanSlot,
        data: cloneJson(currentData!),
        source: localBest.source,
        cloudStatus: "synced",
        revision: lastSyncedRevision,
        seq,
        canAutoSyncCloud: true,
      };
    }

    // 4c. True divergence: both local and remote changed independently
    const decision = await resolveDivergence(currentData!, remoteData, {
      revision: cloudRes.revision,
      updatedAt: cloudRes.updatedAt,
    });
    if (decision.action === "conflict") {
      const conflict = enterConflictState(currentData!, remoteData, {
        revision: cloudRes.revision,
        updatedAt: cloudRes.updatedAt,
      });
      return {
        slot: cleanSlot,
        data: cloneJson(currentData!),
        source: "conflict",
        cloudStatus: "conflict",
        revision: cloudRes.revision,
        seq,
        canAutoSyncCloud: false,
        cloudWriteBlockedReason: "conflict_pending",
        conflict,
      };
    }

    seq += 1;
    lastSyncedRevision = cloudRes.revision;
    lastSyncedEtag = cloudRes.etag;
    lastSyncedHash = remoteMetrics.hash;
    canAutoSyncCloud = true;
    cloudWriteBlockedReason = null;

    if (decision.action === "use_remote") {
      applyLoadedState(remoteData, nowMs);
      cloudDirty = false;
      setSyncState("synced");
      await persistLocalAndNativeNow(currentData!, nowMs);
      return {
        slot: cleanSlot,
        data: cloneJson(currentData!),
        source: "cloud",
        cloudStatus: "synced",
        revision: lastSyncedRevision,
        seq,
        canAutoSyncCloud: true,
      };
    }

    const chosen = decision.action === "use_merged" ? decision.data : currentData!;
    applyLoadedState(chosen, nowMs);
    cloudDirty = currentCloudHash !== lastSyncedHash;
    setSyncState(cloudDirty ? "dirty" : "synced");
    await persistLocalAndNativeNow(currentData!, nowMs);
    if (cloudDirty) scheduleCloudSync();
    return {
      slot: cleanSlot,
      data: cloneJson(currentData!),
      source: decision.action === "use_local" ? localBest.source : "cloud",
      cloudStatus: "synced",
      revision: lastSyncedRevision,
      seq,
      canAutoSyncCloud: true,
    };
  }

  function get(): T | null {
    return currentData === null ? null : cloneJson(currentData);
  }

  function set(data: T, setOptions: { immediate?: boolean } = {}): ManagedCloudSaveSetResult {
    if (disposed) throw new Error("ManagedCloudSave has been disposed");
    const nowMs = host.now();
    seq += 1;
    lastSavedAt = nowMs;
    currentData = cloneJson(data);

    const metrics = computeCloudHashAndMetrics(currentData);
    currentCloudHash = metrics.hash;
    payloadBytes = metrics.bytes;
    largestFields = metrics.fields;
    maybeWarnLargePayload(metrics.bytes, metrics.fields);

    const { raw } = buildEnvelope(currentData, nowMs);
    const localRes = persistLocalSyncAndAsync(raw, nowMs);

    if (nativeBackup?.isAvailable()) {
      nativeDirty = true;
      scheduleNativeBackup(setOptions.immediate ? 0 : nativeBackupIntervalMs);
    }

    const unchanged = lastSyncedHash !== undefined && metrics.hash === lastSyncedHash;
    if (unchanged) {
      cloudSkippedUnchangedCount += 1;
      cloudDirty = false;
      if (canAutoSyncCloud && !pendingConflict) setSyncState("synced");
      return {
        ok: localRes.ok,
        seq,
        localWriteOk: localRes.ok,
        ...(localRes.error ? { localError: localRes.error } : {}),
        payloadBytes: metrics.bytes,
        cloudScheduled: false,
        skippedUnchanged: true,
      };
    }

    cloudDirty = true;
    let cloudScheduled = false;
    if (canAutoSyncCloud && !pendingConflict && !host.isClientClosed()) {
      setSyncState("dirty");
      if (setOptions.immediate) {
        clearCloudTimer();
        void flush({ force: true, reason: "immediate_set" });
        cloudScheduled = true;
      } else {
        scheduleCloudSync();
        cloudScheduled = true;
      }
    } else if (!canAutoSyncCloud) {
      setSyncState(pendingConflict ? "conflict" : "blocked");
    }

    return {
      ok: localRes.ok,
      seq,
      localWriteOk: localRes.ok,
      ...(localRes.error ? { localError: localRes.error } : {}),
      payloadBytes: metrics.bytes,
      cloudScheduled,
      skippedUnchanged: false,
    };
  }

  async function flush(flushOptions: { force?: boolean; reason?: string } = {}): Promise<ManagedCloudSaveFlushResult<T>> {
    if (disposed || host.isClientClosed()) {
      return { ok: false, skipped: true, reason: "closed", revision: lastSyncedRevision };
    }

    // Always flush pending native FS backup first (fast local durability on hide/checkpoint).
    if (nativeDirty && currentData !== null && nativeBackup?.isAvailable()) {
      const nowMs = host.now();
      const isHide = flushOptions.reason === "visibility_hidden"
        || flushOptions.reason === "pagehide"
        || flushOptions.reason === "taptap_hide";
      await persistLocalAndNativeNow(currentData, nowMs, isHide);
    }

    if (pendingConflict) {
      return {
        ok: false,
        skipped: true,
        reason: "conflict_pending",
        revision: lastSyncedRevision,
        conflict: pendingConflict,
      };
    }

    if (!canAutoSyncCloud) {
      return {
        ok: false,
        skipped: true,
        reason: cloudWriteBlockedReason ?? "blocked_unverified_cloud",
        revision: lastSyncedRevision,
      };
    }

    if (currentData === null) {
      return { ok: true, skipped: true, reason: "empty", revision: lastSyncedRevision };
    }

    // Serialize concurrent flush calls so older async PUTs can never overtake newer snapshots.
    if (cloudInflight) {
      await cloudInflight;
      if (!cloudDirty) {
        return { ok: true, skipped: true, reason: "coalesced", revision: lastSyncedRevision, etag: lastSyncedEtag };
      }
    }

    const nowMs = host.now();
    if (!flushOptions.force && retryAfterAt > nowMs) {
      scheduleCloudSync(retryAfterAt - nowMs);
      return { ok: false, skipped: true, reason: "backoff", revision: lastSyncedRevision };
    }

    const run = (async (): Promise<ManagedCloudSaveFlushResult<T>> => {
      clearCloudTimer();
      const snapshotSeq = seq;
      const snapshotData = cloneJson(currentData!);
      const metrics = computeCloudHashAndMetrics(snapshotData);
      payloadBytes = metrics.bytes;
      largestFields = metrics.fields;

      if (lastSyncedHash !== undefined && metrics.hash === lastSyncedHash) {
        cloudDirty = false;
        cloudSkippedUnchangedCount += 1;
        setSyncState("synced");
        return { ok: true, skipped: true, reason: "unchanged", revision: lastSyncedRevision, etag: lastSyncedEtag };
      }

      setSyncState("syncing");
      let attemptData: T = snapshotData;
      let attemptCloudData: T = metrics.cloudData;
      let attemptHash = metrics.hash;
      let expectedRevision = lastSyncedRevision;

      for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
        try {
          const putRes = await host.putCloudSave<T>(cleanSlot, attemptCloudData, {
            userId: options.userId,
            isDebug: options.isDebug,
            expectedRevision,
            timeoutMs: options.timeoutMs,
            signal: options.signal,
          });
          cloudFlushCount += 1;
          consecutiveFailures = 0;
          retryAfterAt = 0;
          lastCloudError = null;
          lastCloudSyncAt = host.now();
          lastSyncedRevision = putRes.revision;
          if (putRes.etag) lastSyncedEtag = putRes.etag;
          lastSyncedHash = attemptHash;

          // Only clear dirty if no newer set() arrived while this PUT was in flight.
          const hasNewerWrite = seq !== snapshotSeq;
          cloudDirty = hasNewerWrite;
          if (!hasNewerWrite && attemptData !== snapshotData) {
            currentData = cloneJson(attemptData);
            currentCloudHash = attemptHash;
          }
          setSyncState(cloudDirty ? "dirty" : "synced");

          // Persist updated revision/etag/hash to local + native FS so next cold start hits 304!
          if (currentData !== null) {
            await persistLocalAndNativeNow(currentData, host.now());
          }
          if (cloudDirty) scheduleCloudSync();
          return {
            ok: true,
            revision: lastSyncedRevision,
            etag: lastSyncedEtag,
          };
        } catch (error) {
          if (
            host.isApiError(error)
            && error.status === 409
            && error.code === "revision_conflict"
          ) {
            const latest = error.details?.current as CloudSaveConflictCurrent<T> | undefined;
            if (latest && typeof latest === "object" && typeof latest.revision === "number") {
              if (latest.deletedAt || latest.data === null || latest.data === undefined) {
                expectedRevision = latest.revision;
                lastSyncedRevision = latest.revision;
                if (attempt < maxRetries) continue;
              } else {
                const decision = await resolveDivergence(attemptData, latest.data, {
                  revision: latest.revision,
                  updatedAt: latest.updatedAt,
                });
                if (decision.action === "conflict" || attempt >= maxRetries) {
                  const conflict = enterConflictState(attemptData, latest.data, {
                    revision: latest.revision,
                    updatedAt: latest.updatedAt,
                  });
                  return {
                    ok: false,
                    reason: "conflict",
                    revision: latest.revision,
                    conflict,
                  };
                }
                if (decision.action === "use_remote") {
                  const remoteMetrics = computeCloudHashAndMetrics(latest.data);
                  seq += 1;
                  lastSyncedRevision = latest.revision;
                  lastSyncedHash = remoteMetrics.hash;
                  lastSyncedEtag = undefined;
                  applyLoadedState(latest.data, host.now());
                  cloudDirty = false;
                  setSyncState("synced");
                  await persistLocalAndNativeNow(currentData!, host.now());
                  return { ok: true, revision: lastSyncedRevision };
                }
                attemptData = decision.action === "use_merged" ? decision.data : attemptData;
                const nextMetrics = computeCloudHashAndMetrics(attemptData);
                attemptCloudData = nextMetrics.cloudData;
                attemptHash = nextMetrics.hash;
                expectedRevision = latest.revision;
                continue;
              }
            }
          }

          // Rate limit or transient error: back off without losing local dirty flag.
          consecutiveFailures += 1;
          const retryMsFromServer = host.isApiError(error) ? Number(error.details?.retryAfterMs) : NaN;
          const backoffMs = Number.isFinite(retryMsFromServer) && retryMsFromServer > 0
            ? Math.min(MAX_BACKOFF_MS, retryMsFromServer)
            : Math.min(MAX_BACKOFF_MS, 2_000 * 2 ** Math.min(consecutiveFailures - 1, 6));
          retryAfterAt = host.now() + backoffMs;
          lastCloudError = error instanceof Error ? error.message : String(error);
          cloudDirty = true;
          setSyncState("offline");
          scheduleCloudSync(backoffMs);
          return {
            ok: false,
            reason: host.isApiError(error) && error.status === 429 ? "rate_limited" : "error",
            revision: lastSyncedRevision,
            error: lastCloudError,
          };
        }
      }

      return {
        ok: false,
        reason: "max_retries_exceeded",
        revision: lastSyncedRevision,
        error: "Cloud save CAS conflict retries exceeded",
      };
    })();

    cloudInflight = run;
    try {
      return await run;
    } finally {
      if (cloudInflight === run) cloudInflight = null;
    }
  }

  async function resolveConflict(choice: "local" | "remote" | { data: T }): Promise<ManagedCloudSaveFlushResult<T>> {
    if (disposed) throw new Error("ManagedCloudSave has been disposed");
    const conflict = pendingConflict;
    if (!conflict) {
      return { ok: true, skipped: true, reason: "no_conflict", revision: lastSyncedRevision, etag: lastSyncedEtag };
    }
    const nowMs = host.now();
    pendingConflict = null;
    canAutoSyncCloud = true;
    cloudWriteBlockedReason = null;
    lastSyncedRevision = conflict.remoteMeta.revision;

    if (choice === "remote") {
      seq += 1;
      const remoteMetrics = computeCloudHashAndMetrics(conflict.remote);
      lastSyncedHash = remoteMetrics.hash;
      lastSyncedEtag = undefined;
      applyLoadedState(conflict.remote, nowMs);
      cloudDirty = false;
      setSyncState("synced");
      await persistLocalAndNativeNow(currentData!, nowMs);
      return { ok: true, revision: lastSyncedRevision };
    }

    const chosenData = choice === "local" ? conflict.local : choice.data;
    seq += 1;
    applyLoadedState(chosenData, nowMs);
    cloudDirty = true;
    setSyncState("dirty");
    await persistLocalAndNativeNow(currentData!, nowMs);
    return flush({ force: true, reason: "resolve_conflict" });
  }

  function getDiagnostics(): ManagedCloudSaveDiagnostics {
    return {
      slot: cleanSlot,
      schemaVersion,
      seq,
      deviceId,
      syncState,
      canAutoSyncCloud,
      cloudWriteBlockedReason,
      lastSyncedRevision,
      hasEtag: Boolean(lastSyncedEtag),
      payloadBytes,
      largestFields: largestFields.slice(0, 5),
      lastLocalSaveAt,
      lastLocalError,
      nativeFsAvailable: Boolean(nativeBackup?.isAvailable()),
      lastNativeFsSaveAt,
      lastNativeFsError,
      lastCloudSyncAt,
      lastCloudError,
      cloudFlushCount,
      cloudSkippedUnchangedCount,
      cloud304Hits,
      hasPendingConflict: pendingConflict !== null,
    };
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    clearCloudTimer();
    clearNativeTimer();
    host.onDispose();
  }

  return {
    slot: cleanSlot,
    load,
    get,
    set,
    flush,
    resolveConflict,
    getDiagnostics,
    dispose,
  };
}

export function parseEnvelope<T>(raw: string, expectedSlot: string): ManagedCloudSaveEnvelope<T> | null {
  try {
    const parsed = JSON.parse(raw) as Partial<ManagedCloudSaveEnvelope<T>> | null;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    if (parsed.format !== ENVELOPE_FORMAT) return null;
    if (parsed.slot !== expectedSlot) return null;
    if (!Number.isInteger(parsed.schemaVersion) || (parsed.schemaVersion as number) < 1) return null;
    if (!Number.isInteger(parsed.seq) || (parsed.seq as number) < 0) return null;
    if (!Number.isFinite(parsed.savedAt)) return null;
    if (typeof parsed.checksum !== "string" || !parsed.checksum) return null;
    if (!("data" in parsed)) return null;
    const expectedChecksum = sha256HexSync(stableJsonStringify(parsed.data)).slice(0, 16);
    if (parsed.checksum !== expectedChecksum) return null;
    return {
      format: ENVELOPE_FORMAT,
      slot: expectedSlot,
      schemaVersion: parsed.schemaVersion as number,
      seq: parsed.seq as number,
      savedAt: parsed.savedAt as number,
      deviceId: typeof parsed.deviceId === "string" ? parsed.deviceId : "",
      checksum: parsed.checksum,
      lastSyncedRevision: Number.isInteger(parsed.lastSyncedRevision) && (parsed.lastSyncedRevision as number) >= 0
        ? (parsed.lastSyncedRevision as number)
        : 0,
      lastSyncedEtag: typeof parsed.lastSyncedEtag === "string" && parsed.lastSyncedEtag ? parsed.lastSyncedEtag : undefined,
      lastSyncedHash: typeof parsed.lastSyncedHash === "string" && parsed.lastSyncedHash ? parsed.lastSyncedHash : undefined,
      data: parsed.data as T,
    };
  } catch {
    return null;
  }
}

export function stableJsonStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? "null" : stableJsonStringify(item))).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJsonStringify(obj[k])}`).join(",")}}`;
}

function analyzeLargestFields(data: unknown, totalBytes: number): ManagedCloudSavePayloadFieldSize[] {
  if (!data || typeof data !== "object" || Array.isArray(data) || totalBytes <= 0) return [];
  const entries: ManagedCloudSavePayloadFieldSize[] = [];
  for (const [field, value] of Object.entries(data as Record<string, unknown>)) {
    if (value === undefined) continue;
    const bytes = encodeUtf8(JSON.stringify(value)).byteLength;
    // If a large plain object has a dominant nested field (e.g. active.log), surface the 2nd-level path
    // so developers can pinpoint transient caches without unpacking unrelated game state.
    if (
      value
      && typeof value === "object"
      && !Array.isArray(value)
      && bytes >= totalBytes * 0.25
    ) {
      const childKeys = Object.keys(value as Record<string, unknown>);
      if (childKeys.length > 0 && childKeys.length <= 32) {
        const childEntries: ManagedCloudSavePayloadFieldSize[] = [];
        let maxChildBytes = 0;
        for (const childKey of childKeys) {
          const childVal = (value as Record<string, unknown>)[childKey];
          if (childVal === undefined) continue;
          const childBytes = encodeUtf8(JSON.stringify(childVal)).byteLength;
          if (childBytes > maxChildBytes) maxChildBytes = childBytes;
          childEntries.push({
            field: `${field}.${childKey}`,
            bytes: childBytes,
            percent: Math.min(100, Math.round((childBytes / totalBytes) * 1000) / 10),
          });
        }
        if (maxChildBytes >= bytes * 0.35) {
          entries.push(...childEntries);
          continue;
        }
      }
    }
    entries.push({
      field,
      bytes,
      percent: Math.min(100, Math.round((bytes / totalBytes) * 1000) / 10),
    });
  }
  entries.sort((a, b) => b.bytes - a.bytes);
  return entries.slice(0, 5);
}

function loadOrCreateDeviceId(storage: SyncStorageLike | undefined, key: string): string {
  try {
    const existing = storage?.getSyncItem?.(key);
    if (existing && existing.trim()) return existing.trim();
  } catch {
    // Fall through to generate.
  }
  const generated = generateDeviceId();
  try {
    storage?.setSyncItem?.(key, generated);
    if (storage) void Promise.resolve(storage.setItem(key, generated)).catch(() => undefined);
  } catch {
    // Best effort persistence.
  }
  return generated;
}

function generateDeviceId(): string {
  const randomBytes = new Uint8Array(12);
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    globalThis.crypto.getRandomValues(randomBytes);
  } else {
    for (let i = 0; i < randomBytes.length; i += 1) {
      randomBytes[i] = Math.floor(Math.random() * 256);
    }
  }
  return `dev_${Array.from(randomBytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

function cloneJson<T>(value: T): T {
  if (value === null || value === undefined || typeof value !== "object") return value;
  return JSON.parse(JSON.stringify(value)) as T;
}

function formatKb(bytes: number): string {
  return `${(bytes / 1024).toFixed(1)} KB`;
}
