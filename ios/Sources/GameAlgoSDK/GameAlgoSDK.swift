import Foundation
#if canImport(UIKit)
import UIKit
#endif

public actor GameAlgoSDK {
    public static let defaultSDKVersion = "2.7.0"

    private let gameKey: String
    private let baseURL: URL
    private let defaultPlatform: GameAlgoPlatform
    private let defaultSDKVersion: String
    private let defaultAppVersion: String?
    private let defaultAccountUserId: String?
    private let defaultAccountUserCreatedAt: String?
    private let experimentIntegrationVersion: Int
    private let defaultIsDebug: Bool
    private let initialIsOldUser: Bool?
    private let oldUserStateKeyPrefix: String
    private let sessionSeqKeyPrefix: String
    private let defaultPreloadConfigFiles: GameAlgoConfigFilePreload
    private let defaultDeviceId: String?
    private let defaultTimezone: String?
    private let defaultDevice: [String: JSONValue]
    private let httpClient: any GameAlgoHTTPClient
    private let scriptRuntime: any GameAlgoScriptRuntime
    private let cacheStorage: (any GameAlgoCacheStorage)?
    private let ddaControllerStore: GameAlgoDDAControllerStore
    private let userIdentityStore: GameAlgoUserIdentityStore
    private let snapshotCacheKey: String
    private let legacySnapshotCacheKey: String
    private let attributionAckCacheKey: String
    private let now: @Sendable () -> Date
    private let logger: GameAlgoLogHandler?
    private let snapshotStore: GameAlgoSnapshotStore
    private let eventUploader: any GameAlgoEventBatchUploading
    private let identifierForVendorProvider: @Sendable () async -> String?
    private let readyTaskStore = GameAlgoReadyTaskStore()
    private let encoder = JSONEncoder()
    private let decoder = JSONDecoder()

    public nonisolated let config: GameAlgoConfigReader
    public nonisolated let tracker: GameAlgoEventTracker

    /// Cumulative sampled foreground time. Session/config changes do not reset it.
    public nonisolated func getForegroundTimeMs() -> Int64 {
        tracker.getForegroundTimeMs()
    }

    public func setPage(_ pageName: String) async {
        await tracker.setPage(pageName)
    }

    public func setPage(_ pageName: String, phase: String?) async {
        await tracker.setPage(pageName, phase: phase)
    }

    public func setSessionState(_ patch: [String: JSONValue]) async {
        await tracker.setSessionState(patch)
    }

    public func clearSessionState(_ keys: [String]? = nil) async {
        await tracker.clearSessionState(keys)
    }

    public func setSessionIdleTimeoutMs(_ timeoutMs: Double) async {
        await tracker.setSessionIdleTimeoutMs(timeoutMs)
    }

    private var cachedConfig: CachedConfig?
    private var didLogUserId = false

    public init(
        gameKey: String,
        baseURL: URL,
        sdkVersion: String = GameAlgoSDK.defaultSDKVersion,
        appVersion: String? = nil,
        accountUserId: String? = nil,
        accountUserCreatedAt: String? = nil,
        experimentIntegrationVersion: Int,
        platform: GameAlgoPlatform = .ios,
        httpClient: any GameAlgoHTTPClient = URLSessionGameAlgoHTTPClient(),
        scriptRuntime: any GameAlgoScriptRuntime = RustGameAlgoScriptRuntime(),
        cacheStorage: (any GameAlgoCacheStorage)? = GameAlgoFileCacheStorage(),
        ddaStorage: (any GameAlgoDDAStorage)? = GameAlgoUserDefaultsDDAStorage(),
        userIdentityStore: GameAlgoUserIdentityStore = GameAlgoUserIdentityStore(),
        cacheKey: String? = nil,
        userId: String? = nil,
        sessionId: String? = nil,
        deviceId: String? = nil,
        timezone: String? = nil,
        device: [String: JSONValue] = [:],
        preloadConfigFiles: GameAlgoConfigFilePreload = .all,
        isDebug: Bool = false,
        isOldUser: Bool? = nil,
        eventFlushInterval: TimeInterval = 30,
        eventMaxBatchSize: Int = 100,
        eventQueueLimit: Int = 1000,
        logger: GameAlgoLogHandler? = GameAlgoLoggers.console,
        now: @escaping @Sendable () -> Date = { Date() }
    ) {
        self.init(
            gameKey: gameKey,
            baseURL: baseURL,
            sdkVersion: sdkVersion,
            appVersion: appVersion,
            accountUserId: accountUserId,
            accountUserCreatedAt: accountUserCreatedAt,
            experimentIntegrationVersion: experimentIntegrationVersion,
            platform: platform,
            httpClient: httpClient,
            scriptRuntime: scriptRuntime,
            cacheStorage: cacheStorage,
            ddaStorage: ddaStorage,
            userIdentityStore: userIdentityStore,
            cacheKey: cacheKey,
            userId: userId,
            sessionId: sessionId,
            deviceId: deviceId,
            timezone: timezone,
            device: device,
            preloadConfigFiles: preloadConfigFiles,
            identifierForVendorProvider: { await Self.systemIdentifierForVendor() },
            _autoStart: true,
            isDebug: isDebug,
            isOldUser: isOldUser,
            eventFlushInterval: eventFlushInterval,
            eventMaxBatchSize: eventMaxBatchSize,
            eventQueueLimit: eventQueueLimit,
            logger: logger,
            now: now
        )
    }

    init(
        gameKey: String,
        baseURL: URL,
        sdkVersion: String = GameAlgoSDK.defaultSDKVersion,
        appVersion: String? = nil,
        accountUserId: String? = nil,
        accountUserCreatedAt: String? = nil,
        experimentIntegrationVersion: Int,
        platform: GameAlgoPlatform = .ios,
        httpClient: any GameAlgoHTTPClient = URLSessionGameAlgoHTTPClient(),
        scriptRuntime: any GameAlgoScriptRuntime = RustGameAlgoScriptRuntime(),
        cacheStorage: (any GameAlgoCacheStorage)? = GameAlgoFileCacheStorage(),
        ddaStorage: (any GameAlgoDDAStorage)? = GameAlgoUserDefaultsDDAStorage(),
        userIdentityStore: GameAlgoUserIdentityStore = GameAlgoUserIdentityStore(),
        cacheKey: String? = nil,
        userId: String? = nil,
        sessionId: String? = nil,
        deviceId: String? = nil,
        timezone: String? = nil,
        device: [String: JSONValue] = [:],
        preloadConfigFiles: GameAlgoConfigFilePreload = .all,
        identifierForVendorProvider: @escaping @Sendable () async -> String? = { nil },
        _autoStart: Bool,
        isDebug: Bool = false,
        isOldUser: Bool? = nil,
        eventFlushInterval: TimeInterval = 30,
        eventMaxBatchSize: Int = 100,
        eventQueueLimit: Int = 1000,
        logger: GameAlgoLogHandler? = GameAlgoLoggers.console,
        now: @escaping @Sendable () -> Date = { Date() }
    ) {
        let snapshotStore = GameAlgoSnapshotStore()
        let initialIdentity = userIdentityStore.identity(userId: userId, now: now())
        let gameKeyHash = GameAlgoSHA256.hash(gameKey).replacingOccurrences(of: "sha256:", with: "")
        let userScope = Self.clean(userId) ?? initialIdentity.userId
        let namespace = "\(baseURL.absoluteString):\(gameKeyHash):\(userScope)"
        let eventUploader = GameAlgoEventBatchUploader(
            gameKey: gameKey,
            baseURL: baseURL,
            defaultPlatform: platform,
            defaultSDKVersion: sdkVersion,
            defaultAppVersion: appVersion,
            httpClient: httpClient,
            now: now
        )
        self.gameKey = gameKey
        self.baseURL = baseURL
        self.defaultSDKVersion = sdkVersion
        self.defaultAppVersion = appVersion
        self.defaultAccountUserId = Self.clean(accountUserId)
        self.defaultAccountUserCreatedAt = Self.clean(accountUserCreatedAt)
        precondition(experimentIntegrationVersion >= 1, "experimentIntegrationVersion must be a positive integer")
        self.experimentIntegrationVersion = experimentIntegrationVersion
        self.defaultPlatform = platform
        self.defaultIsDebug = isDebug
        self.initialIsOldUser = isOldUser
        let oldUserPrefix = "gamealgo:v1:old-user:\(baseURL.absoluteString):\(gameKeyHash):"
        let seqPrefix = "gamealgo:v1:session-seq:\(baseURL.absoluteString):\(gameKeyHash):"
        self.oldUserStateKeyPrefix = oldUserPrefix
        self.sessionSeqKeyPrefix = seqPrefix
        self.defaultPreloadConfigFiles = preloadConfigFiles
        self.defaultDeviceId = deviceId
        self.defaultTimezone = timezone
        self.defaultDevice = device
        self.httpClient = httpClient
        self.scriptRuntime = scriptRuntime
        self.cacheStorage = cacheStorage
        self.ddaControllerStore = GameAlgoDDAControllerStore(
            storage: ddaStorage,
            storagePrefix: "gamealgo:v1:dda:\(namespace)",
            logger: logger
        )
        self.userIdentityStore = userIdentityStore
        self.legacySnapshotCacheKey = "gamealgo:v1:snapshot:\(baseURL.absoluteString):\(gameKey.prefix(16))"
        self.snapshotCacheKey = cacheKey ?? "gamealgo:v1:snapshot:\(namespace)"
        self.attributionAckCacheKey = "gamealgo:v1:attribution:\(namespace)"
        self.now = now
        self.logger = logger
        self.snapshotStore = snapshotStore
        self.eventUploader = eventUploader
        self.identifierForVendorProvider = identifierForVendorProvider
        self.config = GameAlgoConfigReader(store: snapshotStore)
        let eventTracker = GameAlgoEventTracker(
            uploader: eventUploader,
            maxBatchSize: eventMaxBatchSize,
            queueLimit: eventQueueLimit,
            flushInterval: eventFlushInterval,
            isDebug: isDebug,
            initialIdentity: initialIdentity,
            initialSessionId: sessionId,
            initialPlatform: platform,
            initialSDKVersion: sdkVersion,
            initialAppVersion: appVersion,
            storage: cacheStorage,
            persistenceKey: "gamealgo:v1:event-queue:\(namespace)",
            persistenceKeyPrefix: "gamealgo:v1:event-queue:\(baseURL.absoluteString):\(gameKeyHash):",
            sessionSeqAllocator: { uid in
                userIdentityStore.nextSessionSeq(forKey: seqPrefix + uid)
            },
            logger: logger,
            now: now
        )
        self.tracker = eventTracker
        Task { [weak sdk = self] in
            await eventTracker.setOnIdleSessionRotated { [weak sdk] in
                await sdk?.refreshAfterIdleSessionRotation()
            }
        }
        if _autoStart {
            readyTaskStore.set(makeReadyTask(
                userId: userId,
                sessionId: sessionId,
                platform: platform,
                sdkVersion: sdkVersion,
                appVersion: appVersion,
                accountUserId: accountUserId,
                accountUserCreatedAt: accountUserCreatedAt,
                deviceId: deviceId,
                timezone: timezone,
                device: device,
                preloadConfigFiles: preloadConfigFiles
            ))
        }
    }

    private func recoverLifecycleContext(_ body: Data) async throws -> String {
        let config: GameAlgoConfigResponse = try await requestJSON(GameAlgoHTTPRequest(
            url: try endpoint("/v1/config"), method: .post,
            headers: ["content-type": "application/json"], body: body))
        return config.contextId
    }

    private func refreshAfterIdleSessionRotation() async {
        let activeUserId = await tracker.currentUserId() ?? userIdentityStore.identity(now: now()).userId
        do {
            try await refresh(
                userId: activeUserId,
                sessionId: nil,
                platform: defaultPlatform,
                sdkVersion: defaultSDKVersion,
                appVersion: defaultAppVersion,
                accountUserId: defaultAccountUserId,
                accountUserCreatedAt: defaultAccountUserCreatedAt,
                deviceId: defaultDeviceId,
                timezone: defaultTimezone,
                device: defaultDevice,
                preloadConfigFiles: defaultPreloadConfigFiles
            )
        } catch {
            log("config refresh after session rotation failed: \(error)")
        }
    }

    public nonisolated var userIdentity: GameAlgoUserIdentity {
        userIdentityStore.identity(now: now())
    }

    public nonisolated var userId: String {
        userIdentity.userId
    }

    public nonisolated func configureAdjustServerCallbackParams(_ setCallbackParam: (_ key: String, _ value: String) -> Void) {
        let identity = userIdentity
        setCallbackParam("gamealgo_user_id", identity.userId)
        if !identity.userCreatedAt.isEmpty {
            setCallbackParam("gamealgo_user_created_at", identity.userCreatedAt)
        }
    }

    public nonisolated func executor(_ key: String) -> GameAlgoExperimentExecutor {
        GameAlgoExperimentExecutor(key: key, store: snapshotStore, scriptRuntime: scriptRuntime, logger: logger)
    }

    public nonisolated func dda(_ key: String, recentWindowSize: Int = 10) -> GameAlgoDDAController {
        precondition(!key.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, "DDA strategy key is required")
        return ddaControllerStore.controller(
            key: key,
            executor: executor(key),
            recentWindowSize: recentWindowSize
        )
    }

    public nonisolated func snapshotValue() -> GameAlgoSnapshot {
        snapshotStore.snapshot()
    }

    private nonisolated func makeReadyTask(
        userId: String? = nil,
        sessionId: String? = nil,
        platform: GameAlgoPlatform,
        sdkVersion: String,
        appVersion: String? = nil,
        accountUserId: String? = nil,
        accountUserCreatedAt: String? = nil,
        deviceId: String? = nil,
        timezone: String? = nil,
        device: [String: JSONValue] = [:],
        preloadConfigFiles: GameAlgoConfigFilePreload = .all
    ) -> Task<Void, Error> {
        let identity = userIdentityStore.identity(userId: userId, now: now())
        return Task {
            await self.logUserId(identity.userId)
            await self.tracker.identify(
                userId: identity.userId,
                sessionId: sessionId,
                platform: platform,
                sdkVersion: sdkVersion,
                appVersion: appVersion,
                timezone: timezone,
                userCreatedAt: identity.userCreatedAt,
                accountUserId: accountUserId
            )
            await self.tracker.markSessionStarted()
            await self.tracker.setLifecycleContextRecovery { [weak sdk = self] body in
                guard let sdk else { throw GameAlgoError.networkFailed("SDK closed") }
                return try await sdk.recoverLifecycleContext(body)
            }
            await self.tracker.installLifecycleObservation()
            await self.loadCachedSnapshot()
            do {
                try await self.refresh(
                    userId: identity.userId,
                    sessionId: sessionId,
                    platform: platform,
                    sdkVersion: sdkVersion,
                    appVersion: appVersion,
                    accountUserId: accountUserId,
                    accountUserCreatedAt: accountUserCreatedAt,
                    deviceId: deviceId,
                    timezone: timezone,
                    device: device,
                    preloadConfigFiles: preloadConfigFiles
                )
            } catch {
                if self.snapshotValue().config == nil {
                    await self.log("config fetch failed: \(error)")
                    throw error
                }
                await self.log("config fetch failed, using cached snapshot: \(error)")
            }
            Task {
                await self.reportIdentifierForVendorIfAvailable(platform: platform)
            }
        }
    }

    public nonisolated func waitForReady(timeout: TimeInterval = 5.0) async -> Bool {
        guard let readyTask = readyTaskStore.get() else {
            return snapshotStore.snapshot().config != nil
        }

        return await withTaskGroup(of: Bool.self) { group in
            group.addTask {
                do {
                    try await readyTask.value
                    return true
                } catch {
                    return false
                }
            }
            group.addTask {
                let nanoseconds = UInt64(max(timeout, 0) * 1_000_000_000)
                try? await Task.sleep(nanoseconds: nanoseconds)
                return false
            }

            let result = await group.next() ?? false
            group.cancelAll()
            return result
        }
    }

    public func fetchConfig(
        userId: String? = nil,
        sessionId: String? = nil,
        platform: GameAlgoPlatform? = nil,
        sdkVersion: String? = nil,
        appVersion: String? = nil,
        accountUserId: String? = nil,
        accountUserCreatedAt: String? = nil,
        deviceId: String? = nil,
        timezone: String? = nil,
        device: [String: JSONValue] = [:],
        isDebug: Bool? = nil,
        forceRefresh: Bool = false
    ) async throws -> GameAlgoConfigResponse {
        let identity = userIdentityStore.identity(userId: userId, now: now())
        logUserId(identity.userId)
        let resolvedUserCreatedAt = identity.userCreatedAt
        let resolvedIsOldUser = userIdentityStore.firstBoolean(initialIsOldUser, forKey: oldUserStateKeyPrefix + identity.userId)
        let resolvedPlatform = platform ?? defaultPlatform
        let resolvedSDKVersion = sdkVersion ?? defaultSDKVersion
        let resolvedAppVersion = appVersion ?? defaultAppVersion
        let resolvedAccountUserId = Self.clean(accountUserId) ?? defaultAccountUserId
        let resolvedAccountUserCreatedAt = Self.clean(accountUserCreatedAt) ?? defaultAccountUserCreatedAt
        let resolvedIsDebug = isDebug ?? defaultIsDebug
        await tracker.identify(
            userId: identity.userId,
            sessionId: sessionId,
            platform: resolvedPlatform,
            sdkVersion: resolvedSDKVersion,
            appVersion: resolvedAppVersion,
            timezone: timezone,
            userCreatedAt: identity.userCreatedAt,
            accountUserId: resolvedAccountUserId
        )
        let resolvedSessionId = await tracker.currentSessionId()
        let resolvedTimezone = Self.clean(timezone) ?? TimeZone.current.identifier
        var resolvedDevice = defaultDeviceContext()
        for (key, value) in device {
            resolvedDevice[key] = value
        }
        if let deviceId = Self.clean(deviceId) {
            resolvedDevice["deviceId"] = .string(deviceId)
        }
        let cacheKey = ConfigCacheKey(
            userId: identity.userId,
            isOldUser: resolvedIsOldUser,
            userCreatedAt: resolvedUserCreatedAt,
            accountUserId: resolvedAccountUserId,
            accountUserCreatedAt: resolvedAccountUserCreatedAt,
            sessionId: resolvedSessionId,
            platform: resolvedPlatform,
            sdkVersion: resolvedSDKVersion,
            appVersion: resolvedAppVersion,
            experimentIntegrationVersion: experimentIntegrationVersion,
            timezone: resolvedTimezone,
            device: resolvedDevice,
            isDebug: resolvedIsDebug
        )

        if !forceRefresh,
           let cachedConfig,
           cachedConfig.key == cacheKey,
           cachedConfig.expiresAt > now() {
            log("config cache hit: \(cachedConfig.value.configVersion)")
            return cachedConfig.value
        }

        do {
            log("fetching config: userId=\(identity.userId), platform=\(resolvedPlatform.rawValue)")
            let requestBody = ConfigRequest(
                userId: identity.userId,
                isOldUser: resolvedIsOldUser,
                userCreatedAt: Self.clean(resolvedUserCreatedAt),
                userCreatedLocalAt: Self.clean(identity.userCreatedLocalAt),
                accountUserId: resolvedAccountUserId,
                accountUserCreatedAt: resolvedAccountUserCreatedAt,
                createdLocalAt: GameAlgoEventBatchUploader.localTimestamp(now()),
                sessionId: resolvedSessionId,
                platform: resolvedPlatform,
                sdkVersion: resolvedSDKVersion,
                appVersion: resolvedAppVersion,
                experimentIntegrationVersion: experimentIntegrationVersion,
                timezone: resolvedTimezone,
                device: resolvedDevice,
                isDebug: resolvedIsDebug
            )

            let encodedRequest = try encode(requestBody)
            await tracker.retainLifecycleConfig(sessionId: resolvedSessionId, body: encodedRequest)
            let response: GameAlgoConfigResponse = try await requestJSON(
                GameAlgoHTTPRequest(
                    url: try endpoint("/v1/config"),
                    method: .post,
                    headers: ["content-type": "application/json"],
                    body: encodedRequest
                )
            )
            let calibratedIdentity = userIdentityStore.calibrateRegistration(
                userId: identity.userId,
                serverTime: response.serverTime
            )
            let finalUserCreatedAt = calibratedIdentity.userCreatedAt.isEmpty
                ? resolvedUserCreatedAt
                : calibratedIdentity.userCreatedAt
            if !finalUserCreatedAt.isEmpty && finalUserCreatedAt != resolvedUserCreatedAt {
                await tracker.identify(
                    userId: identity.userId,
                    userCreatedAt: finalUserCreatedAt,
                    accountUserId: resolvedAccountUserId
                )
            }
            await tracker.bindSessionContext(resolvedSessionId, contextId: response.contextId)
            guard resolvedSessionId == (await tracker.currentSessionId()) else { return response }
            let resolvedCacheKey = finalUserCreatedAt == resolvedUserCreatedAt
                ? cacheKey
                : ConfigCacheKey(
                    userId: identity.userId,
                    isOldUser: resolvedIsOldUser,
                    userCreatedAt: finalUserCreatedAt,
                    accountUserId: resolvedAccountUserId,
                    accountUserCreatedAt: resolvedAccountUserCreatedAt,
                    sessionId: resolvedSessionId,
                    platform: resolvedPlatform,
                    sdkVersion: resolvedSDKVersion,
                    appVersion: resolvedAppVersion,
                    experimentIntegrationVersion: experimentIntegrationVersion,
                    timezone: resolvedTimezone,
                    device: resolvedDevice,
                    isDebug: resolvedIsDebug
                )
            cachedConfig = CachedConfig(
                key: resolvedCacheKey,
                value: response,
                expiresAt: now().addingTimeInterval(TimeInterval(max(response.ttlSeconds, 0)))
            )
            snapshotStore.updateConfig(response, updatedAt: now(), userId: identity.userId)
            await tracker.setEventQuota(response.eventQuota)
            await tracker.setAssignments(response.experiments)
            persistSnapshot()
            log("config fetched: version=\(response.configVersion), experiments=\(response.experiments.count), configFiles=\(response.configFiles.count), ttl=\(response.ttlSeconds)s")
            logAssignments(response.experiments, prefix: "config ready")
            return response
        } catch {
            if let cachedConfig, cachedConfig.key == cacheKey {
                log("config fetch failed, using cached config: \(error)")
                return cachedConfig.value
            }
            log("config fetch failed: \(error)")
            throw error
        }
    }

    public func fetchConfigFile(_ name: String) async throws -> GameAlgoConfigFile {
        let safeName = try normalizeFileName(name)
        guard let encodedName = safeName.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) else {
            throw GameAlgoError.invalidConfigFileName(name)
        }

        let response = try await request(
            GameAlgoHTTPRequest(
                url: try endpoint("/v1/config-files/\(encodedName)"),
                method: .get
            )
        )

        guard let content = String(data: response.body, encoding: .utf8) else {
            throw GameAlgoError.decodingFailed("Config file is not valid UTF-8")
        }

        let file = GameAlgoConfigFile(
            name: safeName,
            content: content,
            contentType: response.header("content-type") ?? "application/octet-stream",
            etag: response.header("etag")
        )
        snapshotStore.updateConfigFile(file, updatedAt: now())
        persistSnapshot()
        log("config file loaded: \(file.name) (\(file.contentType))")
        return file
    }

    private func fetchScriptFile(_ script: GameAlgoConfigFileRef) async throws -> GameAlgoConfigFile {
        guard let versionId = Self.clean(script.versionId) else {
            throw GameAlgoError.decodingFailed("script.versionId is required for \(script.name)")
        }
        guard script.hash.range(of: #"^sha256:[a-fA-F0-9]{64}$"#, options: .regularExpression) != nil else {
            throw GameAlgoError.decodingFailed("script.hash is invalid for \(script.name)@\(versionId)")
        }
        guard let scriptURL = URL(string: script.url.relativeString, relativeTo: baseURL)?.absoluteURL else {
            throw GameAlgoError.decodingFailed("script.url is invalid for \(script.name)@\(versionId)")
        }
        let response = try await request(GameAlgoHTTPRequest(url: scriptURL, method: .get))
        guard let content = String(data: response.body, encoding: .utf8) else {
            throw GameAlgoError.decodingFailed("Script file is not valid UTF-8")
        }
        guard GameAlgoSHA256.hash(content).lowercased() == script.hash.lowercased() else {
            throw GameAlgoError.decodingFailed("script.hash does not match downloaded content for \(script.name)@\(versionId)")
        }
        try scriptRuntime.prepare(script: content)
        let file = GameAlgoConfigFile(
            name: scriptCacheKey(script),
            content: content,
            contentType: response.header("content-type") ?? script.contentType ?? "application/octet-stream",
            etag: response.header("etag")
        )
        snapshotStore.updateConfigFile(file, updatedAt: now())
        persistSnapshot()
        log("script loaded: \(script.name)@\(versionId)")
        return file
    }

    public func uploadEvents(_ events: [GameAlgoEvent]) async throws -> GameAlgoEventBatchResponse {
        try await eventUploader.uploadEvents(events)
    }

    public func setAttribution(_ attribution: GameAlgoUserAttribution) async throws -> GameAlgoUserAttributionResponse {
        guard let provider = Self.clean(attribution.provider) else {
            throw GameAlgoError.encodingFailed("provider is required")
        }
        let identity = userIdentityStore.identity(userId: attribution.userId, now: now())
        let platform = attribution.platform ?? defaultPlatform
        let status = normalizeAttributionStatus(
            provider: provider,
            rawStatus: Self.clean(attribution.status),
            attribution: attribution.attribution
        )
        let attributedAt = Self.clean(attribution.attributedAt)
        let attributionHash = Self.clean(attribution.attributionHash) ?? stableAttributionHash(
            platform: platform,
            provider: provider,
            status: status,
            attribution: attribution.attribution,
            attributedAt: attributedAt
        )
        let ackKey = "\(attributionAckCacheKey):\(provider)"
        if userIdentityStore.string(forKey: ackKey) == attributionHash {
            log("attribution already synced: provider=\(provider)")
            return GameAlgoUserAttributionResponse(ok: true, accepted: 0, attributionHash: attributionHash)
        }

        let resolvedSessionId: String
        if let sessionId = Self.clean(attribution.sessionId) {
            resolvedSessionId = sessionId
        } else {
            resolvedSessionId = await tracker.currentSessionId()
        }

        let requestBody = AttributionRequest(
            userId: identity.userId,
            userCreatedAt: Self.clean(attribution.userCreatedAt) ?? Self.clean(identity.userCreatedAt),
            sessionId: resolvedSessionId,
            contextId: Self.clean(attribution.contextId) ?? snapshotStore.snapshot().config?.contextId,
            platform: platform,
            provider: provider,
            status: status,
            attribution: attribution.attribution,
            attributedAt: attributedAt,
            attributionHash: attributionHash
        )
        let response: GameAlgoUserAttributionResponse = try await requestJSON(
            GameAlgoHTTPRequest(
                url: try endpoint("/v1/attribution"),
                method: .post,
                headers: ["content-type": "application/json"],
                body: try encode(requestBody)
            )
        )
        userIdentityStore.setString(response.attributionHash, forKey: ackKey)
        log("attribution synced: provider=\(provider), accepted=\(response.accepted)")
        return response
    }

    public func setAdjustAdid(_ value: String?, observedAt: String? = nil) async throws -> GameAlgoContextIdentifierResponse {
        try await setContextIdentifier(type: "adjust_adid", value: value, observedAt: observedAt)
    }

    public func setFirebaseAppInstanceId(_ value: String?, observedAt: String? = nil) async throws -> GameAlgoContextIdentifierResponse {
        try await setContextIdentifier(type: "firebase_app_instance_id", value: value, observedAt: observedAt)
    }

    public func setGoogleAdvertisingId(_ value: String?, observedAt: String? = nil) async throws -> GameAlgoContextIdentifierResponse {
        try await setContextIdentifier(type: "gaid", value: value, observedAt: observedAt)
    }

    public func setIdfa(_ value: String?, observedAt: String? = nil) async throws -> GameAlgoContextIdentifierResponse {
        try await setContextIdentifier(type: "idfa", value: value, observedAt: observedAt)
    }

    public func setIdfv(_ value: String?, observedAt: String? = nil) async throws -> GameAlgoContextIdentifierResponse {
        try await setContextIdentifier(type: "idfv", value: value, observedAt: observedAt)
    }

    public func setCaid(_ values: [GameAlgoCaid]?, observedAt: String? = nil) async throws -> GameAlgoContextIdentifierResponse {
        guard let values, !values.isEmpty else {
            return try await setContextIdentifier(type: "caid", value: nil, observedAt: observedAt)
        }
        var versions = Set<String>()
        for item in values {
            guard !item.caid.isEmpty, !item.version.isEmpty,
                  item.caid == item.caid.trimmingCharacters(in: .whitespacesAndNewlines),
                  item.version == item.version.trimmingCharacters(in: .whitespacesAndNewlines),
                  versions.insert(item.version).inserted else {
                throw GameAlgoError.encodingFailed("CAID entries require non-empty caid and unique version strings without surrounding whitespace")
            }
        }
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        let data = try encoder.encode(values)
        guard data.count <= 512 else { throw GameAlgoError.encodingFailed("CAID list exceeds 512 UTF-8 bytes") }
        return try await setContextIdentifier(type: "caid", value: String(decoding: data, as: UTF8.self), observedAt: observedAt)
    }

    private func setContextIdentifier(type: String, value: String?, observedAt: String?) async throws -> GameAlgoContextIdentifierResponse {
        if snapshotStore.snapshot().config == nil, let readyTask = readyTaskStore.get() {
            try await readyTask.value
        }
        guard let identity = await tracker.contextIdentifierIdentity() else {
            throw GameAlgoError.encodingFailed("config context is not ready")
        }

        let normalizedValue = normalizeContextIdentifier(type: type, value: value)
        let identifierHash = stableContextIdentifierHash(type: type, value: normalizedValue)

        let requestBody = ContextIdentifierRequest(
            userId: identity.userId,
            sessionId: identity.sessionId,
            contextId: identity.contextId,
            platform: defaultPlatform,
            identifierType: type,
            identifierValue: normalizedValue,
            observedAt: Self.clean(observedAt) ?? GameAlgoEventBatchUploader.isoTimestamp(now()),
            identifierHash: identifierHash
        )
        let response: GameAlgoContextIdentifierResponse = try await requestJSON(
            GameAlgoHTTPRequest(
                url: try endpoint("/v1/context-identifiers"),
                method: .post,
                headers: ["content-type": "application/json"],
                body: try encode(requestBody)
            )
        )
        log("context identifier synced: type=\(type), accepted=\(response.accepted)")
        return response
    }

    private func reportIdentifierForVendorIfAvailable(platform: GameAlgoPlatform) async {
        guard platform == .ios else { return }
        let idfv = await identifierForVendorProvider()
        guard let idfv else { return }
        do {
            _ = try await setIdfv(idfv)
        } catch {
            log("context identifier sync failed: type=idfv, error=\(error)")
        }
    }

    private static func systemIdentifierForVendor() async -> String? {
        #if canImport(UIKit)
        return await MainActor.run { UIDevice.current.identifierForVendor?.uuidString }
        #else
        return nil
        #endif
    }

    public func clearConfigCache() {
        cachedConfig = nil
    }

    private func refresh(
        userId: String,
        sessionId: String?,
        platform: GameAlgoPlatform?,
        sdkVersion: String?,
        appVersion: String?,
        accountUserId: String?,
        accountUserCreatedAt: String?,
        deviceId: String?,
        timezone: String?,
        device: [String: JSONValue],
        preloadConfigFiles: GameAlgoConfigFilePreload
    ) async throws {
        let config = try await fetchConfig(
            userId: userId,
            sessionId: sessionId,
            platform: platform,
            sdkVersion: sdkVersion,
            appVersion: appVersion,
            accountUserId: accountUserId,
            accountUserCreatedAt: accountUserCreatedAt,
            deviceId: deviceId,
            timezone: timezone,
            device: device,
            forceRefresh: true
        )

        let names: [String]
        let scripts: [GameAlgoConfigFileRef]
        switch preloadConfigFiles {
        case .all:
            names = Array(Set(config.configFiles.map(\.name)))
            var byVersion: [String: GameAlgoConfigFileRef] = [:]
            for script in config.experiments.compactMap({ $0.script }) {
                byVersion[scriptCacheKey(script)] = script
            }
            scripts = Array(byVersion.values)
        case .none:
            names = []
            scripts = []
        case let .names(selected):
            names = selected
            scripts = []
        }

        if names.isEmpty {
            log("no config files to preload")
        } else {
            log("preloading config files: \(names.sorted().joined(separator: ", "))")
        }

        try await withThrowingTaskGroup(of: Void.self) { group in
            for name in names {
                group.addTask {
                    _ = try await self.fetchConfigFile(name)
                }
            }
            for script in scripts {
                group.addTask {
                    _ = try await self.fetchScriptFile(script)
                }
            }
            try await group.waitForAll()
        }
        let loadedFiles = Set(snapshotStore.snapshot().configFiles.keys)
        for assignment in config.experiments {
            if let script = assignment.script, loadedFiles.contains(scriptCacheKey(script)) {
                log("script ready: \(assignment.key) -> \(script.name)@\(script.versionId ?? "missing")")
            }
        }
        if !names.isEmpty {
            log("all config files loaded")
        }
        await tracker.setAssignments(config.experiments)
        logAssignments(config.experiments, prefix: "experiment")
    }

    private func loadCachedSnapshot() {
        guard let cacheStorage else { return }
        var snapshot = try? cacheStorage.loadSnapshot(cacheKey: snapshotCacheKey)
        if snapshot == nil, legacySnapshotCacheKey != snapshotCacheKey,
           let legacy = try? cacheStorage.loadSnapshot(cacheKey: legacySnapshotCacheKey) {
            snapshot = legacy
            try? cacheStorage.saveSnapshot(legacy, cacheKey: snapshotCacheKey)
            try? cacheStorage.removeSnapshot(cacheKey: legacySnapshotCacheKey)
        }
        guard let snapshot else { return }
        snapshotStore.replace(snapshot)
        log("cached snapshot loaded")
    }

    private func persistSnapshot() {
        guard let cacheStorage else { return }
        try? cacheStorage.saveSnapshot(snapshotStore.snapshot(), cacheKey: snapshotCacheKey)
    }

    private func requestJSON<T: Decodable>(_ request: GameAlgoHTTPRequest) async throws -> T {
        let response = try await self.request(request)
        do {
            return try decoder.decode(T.self, from: response.body)
        } catch {
            throw GameAlgoError.decodingFailed(error.localizedDescription)
        }
    }

    private func request(_ request: GameAlgoHTTPRequest) async throws -> GameAlgoHTTPResponse {
        var request = request
        request.headers["X-GameAlgo-Key"] = gameKey
        request.headers["Accept"] = "application/json"

        let response = try await httpClient.send(request)
        guard (200..<300).contains(response.statusCode) else {
            throw apiError(from: response)
        }
        return response
    }

    private func encode<T: Encodable>(_ value: T) throws -> Data {
        do {
            return try encoder.encode(value)
        } catch {
            throw GameAlgoError.encodingFailed(error.localizedDescription)
        }
    }

    private func endpoint(_ path: String) throws -> URL {
        guard let url = gameAlgoEndpoint(baseURL: baseURL, path: path) else {
            throw GameAlgoError.invalidURL(path)
        }
        return url
    }

    private func normalizeFileName(_ name: String) throws -> String {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        let fullRange = trimmed.startIndex..<trimmed.endIndex
        let match = trimmed.range(
            of: "^[A-Za-z0-9][A-Za-z0-9_.-]*$",
            options: .regularExpression
        )
        guard match == fullRange, !trimmed.contains("..") else {
            throw GameAlgoError.invalidConfigFileName(name)
        }
        return trimmed
    }

    private func apiError(from response: GameAlgoHTTPResponse) -> GameAlgoError {
        let fallback = "GameAlgo API returned \(response.statusCode)"
        if let payload = try? decoder.decode(APIErrorPayload.self, from: response.body) {
            return .apiError(
                statusCode: response.statusCode,
                code: payload.error,
                message: payload.message ?? payload.error ?? fallback
            )
        }
        return .apiError(statusCode: response.statusCode, code: nil, message: fallback)
    }

    private func logUserId(_ userId: String) {
        guard !didLogUserId else { return }
        didLogUserId = true
        log("userId: \(userId)")
    }

    private func logAssignments(_ assignments: [GameAlgoExperimentAssignment], prefix: String) {
        for assignment in assignments {
            log("\(prefix): \(assignment.key) -> \(assignment.variant)")
        }
    }

    private func log(_ message: String) {
        logger?("[GameAlgoSDK] \(message)")
    }

    private nonisolated static func clean(_ value: String?) -> String? {
        guard let value else { return nil }
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }

    private func defaultDeviceContext() -> [String: JSONValue] {
        var device: [String: JSONValue] = [
            "runtime": .string("ios"),
            "locale": .string(Locale.current.identifier),
        ]
        #if canImport(UIKit)
        let currentDevice = UIDevice.current
        device["osName"] = .string(currentDevice.systemName)
        device["osVersion"] = .string(currentDevice.systemVersion)
        device["model"] = .string(currentDevice.model)
        let screen = UIScreen.main
        device["screenWidth"] = .number(Double(screen.bounds.size.width))
        device["screenHeight"] = .number(Double(screen.bounds.size.height))
        device["screenScale"] = .number(Double(screen.scale))
        #else
        device["osName"] = .string(ProcessInfo.processInfo.operatingSystemVersionString)
        #endif
        return device
    }

}

private struct ConfigCacheKey: Sendable, Equatable {
    let userId: String
    let isOldUser: Bool?
    let userCreatedAt: String
    let accountUserId: String?
    let accountUserCreatedAt: String?
    let sessionId: String
    let platform: GameAlgoPlatform
    let sdkVersion: String
    let appVersion: String?
    let experimentIntegrationVersion: Int
    let timezone: String
    let device: [String: JSONValue]
    let isDebug: Bool
}

private struct ConfigRequest: Encodable {
    let userId: String
    let isOldUser: Bool?
    let userCreatedAt: String?
    let userCreatedLocalAt: String?
    let accountUserId: String?
    let accountUserCreatedAt: String?
    let createdLocalAt: String
    let sessionId: String
    let platform: GameAlgoPlatform
    let sdkVersion: String
    let appVersion: String?
    let experimentIntegrationVersion: Int
    let timezone: String
    let device: [String: JSONValue]
    let isDebug: Bool
}

private struct AttributionRequest: Encodable {
    let userId: String
    let userCreatedAt: String?
    let sessionId: String
    let contextId: String?
    let platform: GameAlgoPlatform
    let provider: String
    let status: String
    let attribution: [String: JSONValue]
    let attributedAt: String?
    let attributionHash: String
}

private struct ContextIdentifierRequest: Encodable {
    let userId: String
    let sessionId: String
    let contextId: String
    let platform: GameAlgoPlatform
    let identifierType: String
    let identifierValue: String?
    let observedAt: String
    let identifierHash: String

    private enum CodingKeys: String, CodingKey {
        case userId
        case sessionId
        case contextId
        case platform
        case identifierType
        case identifierValue
        case observedAt
        case identifierHash
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(userId, forKey: .userId)
        try container.encode(sessionId, forKey: .sessionId)
        try container.encode(contextId, forKey: .contextId)
        try container.encode(platform, forKey: .platform)
        try container.encode(identifierType, forKey: .identifierType)
        if let identifierValue {
            try container.encode(identifierValue, forKey: .identifierValue)
        } else {
            try container.encodeNil(forKey: .identifierValue)
        }
        try container.encode(observedAt, forKey: .observedAt)
        try container.encode(identifierHash, forKey: .identifierHash)
    }
}

private struct CachedConfig: Sendable {
    let key: ConfigCacheKey
    let value: GameAlgoConfigResponse
    let expiresAt: Date
}

// MARK: - Live Ops

extension GameAlgoSDK {
    public func getLiveOpsState(platform: String? = nil, clientBuild: String? = nil,
                                cloudToken: String? = nil) async throws -> [String: JSONValue] {
        var query = [URLQueryItem(name: "platform", value: platform ?? defaultPlatform.rawValue)]
        if let build = clientBuild ?? defaultAppVersion {
            query.append(URLQueryItem(name: "clientBuild", value: build))
        }
        return try await liveOps("state", query: query, cloudToken: cloudToken, playerRequired: false)
    }

    public func syncLiveOpsPlayer(_ profile: [String: JSONValue] = [:], cloudToken: String) async throws -> [String: JSONValue] {
        var body = profile
        if body["platform"] == nil { body["platform"] = .string(defaultPlatform.rawValue) }
        if body["clientBuild"] == nil, let version = defaultAppVersion { body["clientBuild"] = .string(version) }
        return try await liveOps("players/sync", body: body, cloudToken: cloudToken)
    }

    public func listLiveOpsMail(cloudToken: String) async throws -> [String: JSONValue] {
        try await liveOps("mail", cloudToken: cloudToken)
    }

    public func claimLiveOpsMail(_ mailId: String, cloudToken: String) async throws -> [String: JSONValue] {
        let id = mailId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !id.isEmpty, id != ".", id != "..",
              let path = id.addingPercentEncoding(withAllowedCharacters: .alphanumerics) else {
            throw GameAlgoError.encodingFailed("Invalid mailId")
        }
        return try await liveOps("mail/" + path + "/claim", body: [:], cloudToken: cloudToken)
    }

    public func redeemLiveOpsCode(_ code: String, cloudToken: String) async throws -> [String: JSONValue] {
        let value = code.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !value.isEmpty else { throw GameAlgoError.encodingFailed("code is required") }
        return try await liveOps("redeem", body: ["code": .string(value)], cloudToken: cloudToken)
    }

    public func submitLiveOpsFeedback(_ input: [String: JSONValue], cloudToken: String) async throws -> [String: JSONValue] {
        try await liveOps("feedback", body: input, cloudToken: cloudToken)
    }

    public func recordLiveOpsLedger(_ entry: [String: JSONValue], cloudToken: String) async throws -> [String: JSONValue] {
        try await liveOps("ledger", body: entry, cloudToken: cloudToken)
    }

    public func reportLiveOpsCrash(_ crash: [String: JSONValue]) async throws -> [String: JSONValue] {
        try await liveOps("crashes", body: crash, cloudToken: nil, playerRequired: false)
    }

    private func liveOps(_ path: String, query: [URLQueryItem] = [], body: [String: JSONValue]? = nil,
                         cloudToken: String?, playerRequired: Bool = true) async throws -> [String: JSONValue] {
        var url = try endpoint("/v1/liveops/" + path)
        if !query.isEmpty {
            guard var components = URLComponents(url: url, resolvingAgainstBaseURL: false) else {
                throw GameAlgoError.invalidURL(path)
            }
            components.queryItems = query
            // URLSearchParams decodes a literal plus as a space.
            components.percentEncodedQuery = components.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
            guard let resolved = components.url else { throw GameAlgoError.invalidURL(path) }
            url = resolved
        }
        var headers: [String: String] = [:]
        if let token = cloudToken?.trimmingCharacters(in: .whitespacesAndNewlines), !token.isEmpty {
            headers["X-GameAlgo-Cloud-Token"] = token
        } else if playerRequired {
            throw GameAlgoError.apiError(statusCode: 401, code: "unauthorized", message: "Live Ops requires a verified cloud session")
        }
        if let body {
            guard body["cloudToken"] == nil else { throw GameAlgoError.encodingFailed("Pass cloudToken separately") }
            headers["Content-Type"] = "application/json"
        }
        return try await requestJSON(GameAlgoHTTPRequest(url: url, method: body == nil ? .get : .post,
                                                        headers: headers, body: try body.map { try encode($0) }))
    }
}

private final class GameAlgoReadyTaskStore: @unchecked Sendable {
    private let lock = NSLock()
    private var task: Task<Void, Error>?

    func set(_ task: Task<Void, Error>) {
        lock.lock()
        self.task = task
        lock.unlock()
    }

    func get() -> Task<Void, Error>? {
        lock.lock()
        defer { lock.unlock() }
        return task
    }
}

private struct APIErrorPayload: Decodable {
    let error: String?
    let message: String?
}

private func scriptCacheKey(_ script: GameAlgoConfigFileRef) -> String {
    guard let versionId = script.versionId?.trimmingCharacters(in: .whitespacesAndNewlines), !versionId.isEmpty else {
        return "script:missing:\(script.name)"
    }
    return "script:\(versionId)"
}

private func stableAttributionHash(
    platform: GameAlgoPlatform,
    provider: String,
    status: String,
    attribution: [String: JSONValue],
    attributedAt: String?
) -> String {
    struct AttributionHashPayload: Encodable {
        let platform: GameAlgoPlatform
        let provider: String
        let status: String
        let attribution: [String: JSONValue]
        let attributedAt: String
    }
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.sortedKeys]
    let payload = AttributionHashPayload(
        platform: platform,
        provider: provider,
        status: status,
        attribution: attribution,
        attributedAt: attributedAt ?? ""
    )
    let data = (try? encoder.encode(payload)) ?? Data()
    return GameAlgoSHA256.hash(String(data: data, encoding: .utf8) ?? "")
}

private func normalizeContextIdentifier(type: String, value: String?) -> String? {
    guard let value else { return nil }
    let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty { return nil }
    if (type == "gaid" || type == "idfa") && trimmed.lowercased() == "00000000-0000-0000-0000-000000000000" {
        return nil
    }
    return trimmed
}

private func stableContextIdentifierHash(type: String, value: String?) -> String {
    struct ContextIdentifierHashPayload: Encodable {
        let identifierType: String
        let identifierValue: String?

        private enum CodingKeys: String, CodingKey {
            case identifierType
            case identifierValue
        }

        func encode(to encoder: Encoder) throws {
            var container = encoder.container(keyedBy: CodingKeys.self)
            try container.encode(identifierType, forKey: .identifierType)
            if let identifierValue {
                try container.encode(identifierValue, forKey: .identifierValue)
            } else {
                try container.encodeNil(forKey: .identifierValue)
            }
        }
    }
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
    let data = (try? encoder.encode(ContextIdentifierHashPayload(identifierType: type, identifierValue: value))) ?? Data()
    return GameAlgoSHA256.hash(String(data: data, encoding: .utf8) ?? "")
}

private func normalizeAttributionStatus(
    provider: String,
    rawStatus: String?,
    attribution: [String: JSONValue]
) -> String {
    let status = canonicalAttributionValue(rawStatus)
    if status == "organic" { return "organic" }
    if isUnknownAttributionValue(status) { return "unknown" }
    if provider.lowercased() == "adjust" {
        let network = canonicalAttributionField(attribution, "network")
        let trackerName = canonicalAttributionField(attribution, "tracker_name").isEmpty
            ? canonicalAttributionField(attribution, "trackerName")
            : canonicalAttributionField(attribution, "tracker_name")
        let trackerToken = canonicalAttributionField(attribution, "tracker_token").isEmpty
            ? canonicalAttributionField(attribution, "trackerToken")
            : canonicalAttributionField(attribution, "tracker_token")
        if [network, trackerName, trackerToken].contains(where: isUnknownAttributionValue) { return "unknown" }
        if [network, trackerName, trackerToken].contains("organic") { return "organic" }
    }
    return rawStatus ?? "attributed"
}

private func canonicalAttributionField(_ attribution: [String: JSONValue], _ field: String) -> String {
    return canonicalAttributionValue(attribution[field]?.stringValue)
}

private func canonicalAttributionValue(_ value: String?) -> String {
    return (value ?? "")
        .trimmingCharacters(in: .whitespacesAndNewlines)
        .lowercased()
        .replacingOccurrences(of: "[_-]+", with: " ", options: .regularExpression)
        .replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression)
}

private func isUnknownAttributionValue(_ value: String) -> Bool {
    return value == "unknown" || value == "unattr" || value == "unattributed" || value == "no user consent"
}
