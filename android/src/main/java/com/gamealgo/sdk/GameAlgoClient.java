package com.gamealgo.sdk;

import java.io.IOException;
import java.io.UnsupportedEncodingException;
import java.net.MalformedURLException;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Date;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.TimeZone;
import java.util.TreeMap;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import java.util.concurrent.TimeUnit;

public final class GameAlgoClient {
    public static final String DEFAULT_SDK_VERSION = "2.7.0";
    private static final String USER_ID_KEY = "gamealgo_user_id";
    private static final String USER_CREATED_AT_KEY = "gamealgo_user_created_at";
    private static final String USER_CREATED_LOCAL_AT_KEY = "gamealgo_user_created_local_at";

    private final String gameKey;
    private final String baseUrl;
    private final String defaultPlatform;
    private final String defaultSDKVersion;
    private final String defaultAppVersion;
    private final int defaultExperimentIntegrationVersion;
    private final GameAlgoHttpClient httpClient;
    private final GameAlgoScriptRuntime scriptRuntime;
    private final GameAlgoCacheStorage cacheStorage;
    private final String snapshotCacheKey;
    private final String legacySnapshotCacheKey;
    private final String attributionAckCacheKey;
    private final GameAlgoLogger logger;
    private final GameAlgoSnapshotStore snapshotStore;
    private final GameAlgoConfigReader configReader;
    private final GameAlgoEventTracker tracker;
    private final Map<String, GameAlgoDDAController> ddaControllers = new LinkedHashMap<>();
    private final CompletableFuture<Void> readyFuture;
    private CachedConfig cachedConfig;
    private GameAlgoUserIdentity userIdentity;
    private final Boolean initialIsOldUser;
    private final String oldUserStateKeyPrefix;
    private final String sessionSeqKeyPrefix;
    private final Map<String, Boolean> oldUserStates = new LinkedHashMap<>();
    private final Map<String, Integer> sessionSeqs = new LinkedHashMap<>();
    private GameAlgoFetchConfigRequest lastConfigTemplate;
    private boolean didLogUserId;

    public GameAlgoClient(String gameKey, String baseUrl, int experimentIntegrationVersion) {
        this(gameKey, baseUrl, DEFAULT_SDK_VERSION, null, experimentIntegrationVersion, "android", new UrlConnectionGameAlgoHttpClient());
    }

    public GameAlgoClient(
            String gameKey,
            String baseUrl,
            String sdkVersion,
            String appVersion,
            int experimentIntegrationVersion,
            String platform,
            GameAlgoHttpClient httpClient) {
        this(gameKey, baseUrl, sdkVersion, appVersion, experimentIntegrationVersion, platform, httpClient, new RustGameAlgoScriptRuntime(), null, null);
    }

    public GameAlgoClient(
            String gameKey,
            String baseUrl,
            String sdkVersion,
            String appVersion,
            int experimentIntegrationVersion,
            String platform,
            GameAlgoHttpClient httpClient,
            GameAlgoScriptRuntime scriptRuntime,
            GameAlgoCacheStorage cacheStorage,
            String cacheKey) {
        this(gameKey, baseUrl, sdkVersion, appVersion, experimentIntegrationVersion, platform, httpClient, scriptRuntime, cacheStorage, cacheKey, GameAlgoLogger.console());
    }

    public GameAlgoClient(
            String gameKey,
            String baseUrl,
            String sdkVersion,
            String appVersion,
            int experimentIntegrationVersion,
            String platform,
            GameAlgoHttpClient httpClient,
            GameAlgoScriptRuntime scriptRuntime,
            GameAlgoCacheStorage cacheStorage,
            String cacheKey,
            GameAlgoLogger logger) {
        this(gameKey, baseUrl, sdkVersion, appVersion, platform, httpClient, scriptRuntime, cacheStorage, cacheKey, logger,
                new GameAlgoFetchConfigRequest(null).experimentIntegrationVersion(experimentIntegrationVersion), true);
    }

    GameAlgoClient(
            String gameKey,
            String baseUrl,
            String sdkVersion,
            String appVersion,
            int experimentIntegrationVersion,
            String platform,
            GameAlgoHttpClient httpClient,
            GameAlgoScriptRuntime scriptRuntime,
            GameAlgoCacheStorage cacheStorage,
            String cacheKey,
            GameAlgoLogger logger,
            boolean autoStart) {
        this(gameKey, baseUrl, sdkVersion, appVersion, platform, httpClient, scriptRuntime, cacheStorage, cacheKey, logger,
                new GameAlgoFetchConfigRequest(null).experimentIntegrationVersion(experimentIntegrationVersion), autoStart);
    }

    public GameAlgoClient(
            String gameKey,
            String baseUrl,
            String sdkVersion,
            String appVersion,
            String platform,
            GameAlgoHttpClient httpClient,
            GameAlgoScriptRuntime scriptRuntime,
            GameAlgoCacheStorage cacheStorage,
            String cacheKey,
            GameAlgoLogger logger,
            GameAlgoFetchConfigRequest initialRequest) {
        this(gameKey, baseUrl, sdkVersion, appVersion, platform, httpClient, scriptRuntime, cacheStorage, cacheKey, logger, initialRequest, true);
    }

    GameAlgoClient(
            String gameKey,
            String baseUrl,
            String sdkVersion,
            String appVersion,
            String platform,
            GameAlgoHttpClient httpClient,
            GameAlgoScriptRuntime scriptRuntime,
            GameAlgoCacheStorage cacheStorage,
            String cacheKey,
            GameAlgoLogger logger,
            GameAlgoFetchConfigRequest initialRequest,
            boolean autoStart) {
        if (isBlank(gameKey)) {
            throw new IllegalArgumentException("gameKey is required");
        }
        if (isBlank(baseUrl)) {
            throw new IllegalArgumentException("baseUrl is required");
        }
        if (initialRequest == null
                || initialRequest.getExperimentIntegrationVersion() == null
                || initialRequest.getExperimentIntegrationVersion() <= 0) {
            throw new IllegalArgumentException("experimentIntegrationVersion must be a positive integer");
        }
        this.gameKey = gameKey;
        this.baseUrl = trimTrailingSlash(baseUrl);
        this.defaultSDKVersion = isBlank(sdkVersion) ? DEFAULT_SDK_VERSION : sdkVersion;
        this.defaultAppVersion = appVersion;
        this.initialIsOldUser = initialRequest.getIsOldUser();
        this.defaultPlatform = isBlank(platform) ? "android" : platform;
        this.defaultExperimentIntegrationVersion = initialRequest.getExperimentIntegrationVersion();
        this.httpClient = httpClient == null ? new UrlConnectionGameAlgoHttpClient() : httpClient;
        this.scriptRuntime = scriptRuntime == null ? new RustGameAlgoScriptRuntime() : scriptRuntime;
        cacheStorage = cacheStorage == null ? GameAlgoPlatformServices.defaultStorage() : cacheStorage;
        this.cacheStorage = cacheStorage;
        String explicitUserId = initialRequest == null ? null : initialRequest.getUserId();
        String userScope = resolveInitialUserScope(cacheStorage, explicitUserId);
        String gameKeyHash = sha256Unchecked(gameKey).substring("sha256:".length());
        this.oldUserStateKeyPrefix = "gamealgo:v1:old-user:" + this.baseUrl + ":" + gameKeyHash + ":";
        this.sessionSeqKeyPrefix = "gamealgo:v1:session-seq:" + this.baseUrl + ":" + gameKeyHash + ":";
        String namespace = this.baseUrl + ":" + gameKeyHash + ":" + userScope;
        String eventQueueKeyPrefix = "gamealgo:v1:event-queue:" + this.baseUrl + ":" + gameKeyHash + ":";
        this.legacySnapshotCacheKey = "gamealgo:v1:snapshot:" + this.baseUrl + ":" + gameKey.substring(0, Math.min(16, gameKey.length()));
        this.snapshotCacheKey = cacheKey == null ? "gamealgo:v1:snapshot:" + namespace : cacheKey;
        this.attributionAckCacheKey = "gamealgo:v1:attribution:" + namespace;
        this.logger = logger;
        this.snapshotStore = new GameAlgoSnapshotStore();
        this.configReader = new GameAlgoConfigReader(snapshotStore);
        this.tracker = new GameAlgoEventTracker(
                this,
                100,
                1000,
                30000L,
                cacheStorage,
                eventQueueKeyPrefix,
                userScope
        );
        this.readyFuture = autoStart ? initializeAsync(initialRequest == null ? new GameAlgoFetchConfigRequest(null) : initialRequest) : CompletableFuture.completedFuture(null);
        GameAlgoPlatformServices.attach(tracker);
    }

    /** Cumulative sampled foreground milliseconds since SDK initialization. */
    public long getForegroundTimeMs() { return tracker.getForegroundTimeMs(); }

    public void setPage(String pageName) { tracker.setPage(pageName); }
    public void setPage(String pageName, String phase) { tracker.setPage(pageName, phase); }
    public void setSessionState(Map<String, Object> patch) { tracker.setSessionState(patch); }
    public void clearSessionState() { tracker.clearSessionState(); }
    public void clearSessionState(java.util.Collection<String> keys) { tracker.clearSessionState(keys); }
    public void setSessionIdleTimeoutMs(long timeoutMs) { tracker.setSessionIdleTimeoutMs(timeoutMs); }

    public CompletableFuture<Void> ready() {
        return readyFuture;
    }

    public boolean waitForReady(long timeoutMillis) {
        try {
            readyFuture.get(Math.max(timeoutMillis, 0L), TimeUnit.MILLISECONDS);
            return true;
        } catch (Exception ignored) {
            return false;
        }
    }

    private CompletableFuture<Void> initializeAsync(GameAlgoFetchConfigRequest request) {
        return CompletableFuture.runAsync(() -> {
            try {
                GameAlgoFetchConfigRequest resolvedRequest = requestWithResolvedUser(request);
                tracker.markSessionStarted();
                loadCachedSnapshot();
                try {
                    refresh(resolvedRequest);
                } catch (GameAlgoException error) {
                    if (snapshotStore.snapshot().getConfig() == null) {
                        log("config fetch failed: " + error.getMessage());
                        throw error;
                    }
                    log("config fetch failed, using cached snapshot: " + error.getMessage());
                }
            } catch (GameAlgoException error) {
                throw new CompletionException(error);
            }
        });
    }

    public GameAlgoExperimentExecutor executor(String key) {
        return new GameAlgoExperimentExecutor(key, snapshotStore, scriptRuntime, logger);
    }

    public synchronized GameAlgoDDAController dda(String key) {
        return dda(key, 10);
    }

    public synchronized GameAlgoDDAController dda(String key, int recentWindowSize) {
        String strategy = key == null ? "" : key.trim();
        if (strategy.length() == 0) throw new IllegalArgumentException("DDA strategy key is required");
        GameAlgoDDAController existing = ddaControllers.get(strategy);
        if (existing != null) return existing;
        GameAlgoDDAController controller = new GameAlgoDDAController(
                executor(strategy),
                cacheStorage,
                snapshotCacheKey + ":dda:" + strategy,
                recentWindowSize,
                logger
        );
        ddaControllers.put(strategy, controller);
        return controller;
    }

    public GameAlgoConfigReader config() {
        return configReader;
    }

    public GameAlgoEventTracker tracker() {
        return tracker;
    }

    public GameAlgoSnapshot snapshot() {
        return snapshotStore.snapshot();
    }

    public synchronized String userId() throws GameAlgoException {
        return userIdentity(null).getUserId();
    }

    public synchronized GameAlgoUserIdentity userIdentity() throws GameAlgoException {
        return userIdentity(null);
    }

    public void configureAdjustServerCallbackParams(GameAlgoCallbackParameterSetter setter) throws GameAlgoException {
        if (setter == null) {
            throw new GameAlgoException("callback parameter setter is required");
        }
        GameAlgoUserIdentity identity = userIdentity(null);
        setter.set("gamealgo_user_id", identity.getUserId());
        if (!isBlank(identity.getUserCreatedAt())) {
            setter.set("gamealgo_user_created_at", identity.getUserCreatedAt());
        }
    }

    public synchronized GameAlgoConfigResponse fetchConfig() throws GameAlgoException {
        return fetchConfig(new GameAlgoFetchConfigRequest(null));
    }

    public synchronized GameAlgoConfigResponse fetchConfig(String userId) throws GameAlgoException {
        return fetchConfig(new GameAlgoFetchConfigRequest(userId));
    }

    public synchronized GameAlgoConfigResponse fetchConfig(GameAlgoFetchConfigRequest request) throws GameAlgoException {
        GameAlgoFetchConfigRequest resolvedRequest = requestWithResolvedUser(request);
        Boolean isOldUser = oldUserState(resolvedRequest.getUserId());
        String platform = isBlank(request.getPlatform()) ? defaultPlatform : request.getPlatform();
        String sdkVersion = isBlank(request.getSdkVersion()) ? defaultSDKVersion : request.getSdkVersion();
        String appVersion = request.getAppVersion() == null ? defaultAppVersion : request.getAppVersion();
        int experimentIntegrationVersion = request.getExperimentIntegrationVersion() == null
                ? defaultExperimentIntegrationVersion
                : request.getExperimentIntegrationVersion();
        String sessionId = isBlank(resolvedRequest.getSessionId()) ? tracker.currentSessionId() : resolvedRequest.getSessionId();
        String timezone = isBlank(request.getTimezone()) ? TimeZone.getDefault().getID() : request.getTimezone();
        Boolean isDebug = resolvedRequest.getIsDebug() == null ? tracker.isDebug() : resolvedRequest.getIsDebug();
        Map<String, Object> device = defaultDeviceContext();
        device.putAll(request.getDevice());
        if (!isBlank(request.getDeviceId())) {
            device.put("deviceId", request.getDeviceId());
        }
        ConfigCacheKey cacheKey = new ConfigCacheKey(
                resolvedRequest.getUserId(),
                resolvedRequest.getUserCreatedAt(),
                resolvedRequest.getAccountUserId(),
                resolvedRequest.getAccountUserCreatedAt(),
                sessionId,
                platform,
                sdkVersion,
                appVersion,
                experimentIntegrationVersion,
                timezone,
                device,
                isDebug
        );

        long nowMillis = System.currentTimeMillis();
        if (!request.isForceRefresh()
                && cachedConfig != null
                && cachedConfig.key.equals(cacheKey)
                && cachedConfig.expiresAtMillis > nowMillis) {
            log("config cache hit: " + cachedConfig.value.getConfigVersion());
            return cachedConfig.value;
        }

        try {
            log("fetching config: userId=" + resolvedRequest.getUserId() + ", platform=" + platform);
            Map<String, Object> body = new LinkedHashMap<>();
            body.put("userId", resolvedRequest.getUserId());
            if (isOldUser != null) body.put("isOldUser", isOldUser);
            boolean hasExplicitUserCreatedAt = !isBlank(request.getUserCreatedAt());
            if (!isBlank(resolvedRequest.getUserCreatedAt())) {
                body.put("userCreatedAt", resolvedRequest.getUserCreatedAt());
                String createdLocalAt = hasExplicitUserCreatedAt
                        ? localTimestamp(parseTimestamp(resolvedRequest.getUserCreatedAt(), new Date()))
                        : userIdentity.getUserCreatedLocalAt();
                if (!isBlank(createdLocalAt)) {
                    body.put("userCreatedLocalAt", createdLocalAt);
                }
            }
            if (!isBlank(resolvedRequest.getAccountUserId())) {
                body.put("accountUserId", resolvedRequest.getAccountUserId());
            }
            if (!isBlank(resolvedRequest.getAccountUserCreatedAt())) {
                body.put("accountUserCreatedAt", resolvedRequest.getAccountUserCreatedAt());
            }
            body.put("createdLocalAt", localTimestamp(new Date()));
            body.put("sessionId", sessionId);
            body.put("platform", platform);
            body.put("sdkVersion", sdkVersion);
            if (appVersion != null) {
                body.put("appVersion", appVersion);
            }
            body.put("experimentIntegrationVersion", experimentIntegrationVersion);
            body.put("timezone", timezone);
            body.put("device", device);
            body.put("isDebug", isDebug);
            tracker.retainLifecycleConfig(sessionId, GameAlgoJson.stringify(body));

            GameAlgoConfigResponse response = parseConfigResponse(
                    requestJson(
                            endpoint("/v1/config", null),
                            GameAlgoHttpMethod.POST,
                            GameAlgoJson.stringify(body).getBytes(StandardCharsets.UTF_8)
                    )
            );
            String resolvedUserCreatedAt = resolvedRequest.getUserCreatedAt();
            if (!hasExplicitUserCreatedAt) {
                GameAlgoUserIdentity calibrated = calibrateIdentityFromServerTime(resolvedRequest.getUserId(), response.getServerTime());
                if (calibrated != null && !isBlank(calibrated.getUserCreatedAt())
                        && !calibrated.getUserCreatedAt().equals(resolvedUserCreatedAt)) {
                    resolvedUserCreatedAt = calibrated.getUserCreatedAt();
                    tracker.identify(calibrated.getUserId(), null, resolvedUserCreatedAt, resolvedRequest.getAccountUserId());
                }
            }
            tracker.bindSessionContext(sessionId, response.getContextId());
            if (!sessionId.equals(tracker.currentSessionId())) return response;
            ConfigCacheKey resolvedCacheKey = ConfigCacheKey.equalsNullable(resolvedUserCreatedAt, resolvedRequest.getUserCreatedAt())
                    ? cacheKey
                    : new ConfigCacheKey(
                            resolvedRequest.getUserId(),
                            resolvedUserCreatedAt,
                            resolvedRequest.getAccountUserId(),
                            resolvedRequest.getAccountUserCreatedAt(),
                            sessionId,
                            platform,
                            sdkVersion,
                            appVersion,
                            experimentIntegrationVersion,
                            timezone,
                            device,
                            isDebug
                    );
            cachedConfig = new CachedConfig(
                    resolvedCacheKey,
                    response,
                    System.currentTimeMillis() + Math.max(response.getTtlSeconds(), 0) * 1000L
            );
            snapshotStore.updateConfig(response, System.currentTimeMillis(), resolvedRequest.getUserId());
            tracker.setEventQuota(response.getEventQuota());
            tracker.setAssignments(response.getExperiments());
            persistSnapshot();
            log("config fetched: version=" + response.getConfigVersion()
                    + ", experiments=" + response.getExperiments().size()
                    + ", configFiles=" + response.getConfigFiles().size()
                    + ", ttl=" + response.getTtlSeconds() + "s");
            logAssignments(response.getExperiments(), "config ready");
            return response;
        } catch (GameAlgoException error) {
            if (cachedConfig != null && cachedConfig.key.equals(cacheKey)) {
                log("config fetch failed, using cached config: " + error.getMessage());
                return cachedConfig.value;
            }
            log("config fetch failed: " + error.getMessage());
            throw error;
        }
    }

    // Network methods, like fetchConfigFile. The server derives the player from the session.
    public Map<String, Object> getLiveOpsState(String platform, String clientBuild, String cloudToken) throws GameAlgoException {
        Map<String, String> query = new LinkedHashMap<>();
        query.put("platform", platform == null ? defaultPlatform : platform);
        query.put("clientBuild", clientBuild == null ? defaultAppVersion : clientBuild);
        return liveOps("state", query, null, cloudToken, false);
    }

    public Map<String, Object> syncLiveOpsPlayer(Map<String, Object> profile, String cloudToken) throws GameAlgoException {
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("platform", defaultPlatform);
        if (defaultAppVersion != null) body.put("clientBuild", defaultAppVersion);
        if (profile != null) body.putAll(profile);
        return liveOps("players/sync", null, body, cloudToken, true);
    }

    public Map<String, Object> listLiveOpsMail(String cloudToken) throws GameAlgoException {
        return liveOps("mail", null, null, cloudToken, true);
    }

    public Map<String, Object> claimLiveOpsMail(String mailId, String cloudToken) throws GameAlgoException {
        String id = mailId == null ? "" : mailId.trim();
        if (id.isEmpty() || id.equals(".") || id.equals("..")) throw new GameAlgoException("Invalid mailId");
        return liveOps("mail/" + urlEncodePath(id) + "/claim", null, new LinkedHashMap<>(), cloudToken, true);
    }

    public Map<String, Object> redeemLiveOpsCode(String code, String cloudToken) throws GameAlgoException {
        if (code == null || code.trim().isEmpty()) throw new GameAlgoException("code is required");
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("code", code.trim());
        return liveOps("redeem", null, body, cloudToken, true);
    }

    public Map<String, Object> submitLiveOpsFeedback(Map<String, Object> body, String cloudToken) throws GameAlgoException {
        return liveOps("feedback", null, body, cloudToken, true);
    }

    public Map<String, Object> recordLiveOpsLedger(Map<String, Object> body, String cloudToken) throws GameAlgoException {
        return liveOps("ledger", null, body, cloudToken, true);
    }

    public Map<String, Object> reportLiveOpsCrash(Map<String, Object> body) throws GameAlgoException {
        return liveOps("crashes", null, body, null, false);
    }

    private Map<String, Object> liveOps(String path, Map<String, String> query, Map<String, Object> body,
                                        String cloudToken, boolean playerRequired) throws GameAlgoException {
        String token = cloudToken == null ? "" : cloudToken.trim();
        if (playerRequired && token.isEmpty()) {
            throw new GameAlgoException(401, "unauthorized", "Live Ops requires a verified cloud session");
        }
        boolean get = path.equals("state") || path.equals("mail");
        if (!get && body == null) throw new GameAlgoException("Live Ops body is required");
        if (body != null && body.containsKey("cloudToken")) throw new GameAlgoException("Pass cloudToken separately");
        byte[] data = get ? null : GameAlgoJson.stringify(body).getBytes(StandardCharsets.UTF_8);
        return parseJsonObject(request(endpoint("/v1/liveops/" + path, query),
                get ? GameAlgoHttpMethod.GET : GameAlgoHttpMethod.POST, data, token));
    }

    public synchronized GameAlgoConfigFile fetchConfigFile(String name) throws GameAlgoException {
        String safeName = normalizeFileName(name);
        GameAlgoHttpResponse response = request(
                endpoint("/v1/config-files/" + urlEncodePath(safeName), null),
                GameAlgoHttpMethod.GET,
                null
        );
        String content = new String(response.getBody(), StandardCharsets.UTF_8);
        String contentType = response.getHeader("content-type");
        GameAlgoConfigFile file = new GameAlgoConfigFile(
                safeName,
                content,
                contentType == null ? "application/octet-stream" : contentType,
                response.getHeader("etag")
        );
        snapshotStore.updateConfigFile(file, System.currentTimeMillis());
        persistSnapshot();
        log("config file loaded: " + file.getName() + " (" + file.getContentType() + ")");
        return file;
    }

    private synchronized GameAlgoConfigFile fetchScriptFile(GameAlgoConfigFileRef script) throws GameAlgoException {
        if (isBlank(script.getVersionId())) {
            throw new GameAlgoException("script.versionId is required for " + script.getName());
        }
        if (isBlank(script.getUrl())) {
            throw new GameAlgoException("script.url is required for " + script.getName() + "@" + script.getVersionId());
        }
        if (script.getHash() == null || !script.getHash().matches("(?i)^sha256:[a-f0-9]{64}$")) {
            throw new GameAlgoException("script.hash is invalid for " + script.getName() + "@" + script.getVersionId());
        }
        final URL scriptUrl;
        try {
            scriptUrl = new URL(new URL(baseUrl + "/"), script.getUrl());
        } catch (MalformedURLException error) {
            throw new GameAlgoException("script.url is invalid for " + script.getName() + "@" + script.getVersionId(), error);
        }
        GameAlgoHttpResponse response = request(scriptUrl, GameAlgoHttpMethod.GET, null);
        String contentType = response.getHeader("content-type");
        String content = new String(response.getBody(), StandardCharsets.UTF_8);
        if (!script.getHash().equalsIgnoreCase(sha256(content))) {
            throw new GameAlgoException("script.hash does not match downloaded content for "
                    + script.getName() + "@" + script.getVersionId());
        }
        scriptRuntime.prepare(content);
        GameAlgoConfigFile file = new GameAlgoConfigFile(
                scriptCacheKey(script),
                content,
                contentType == null ? (script.getContentType() == null ? "application/octet-stream" : script.getContentType()) : contentType,
                response.getHeader("etag")
        );
        snapshotStore.updateConfigFile(file, System.currentTimeMillis());
        persistSnapshot();
        log("script loaded: " + script.getName() + "@" + script.getVersionId());
        return file;
    }

    public synchronized GameAlgoEventBatchResponse uploadEvents(List<GameAlgoEvent> events) throws GameAlgoException {
        if (events == null || events.isEmpty()) {
            throw new GameAlgoException("events must be a non-empty array");
        }
        if (events.size() > 100) {
            throw new GameAlgoException("Maximum 100 events per batch");
        }

        Date uploadDate = new Date();
        String timestamp = isoTimestamp(uploadDate);
        String createdLocalAt = localTimestamp(uploadDate);
        List<Object> normalizedEvents = new ArrayList<>();
        for (GameAlgoEvent event : events) {
            String defaultCreatedLocalAt = isBlank(event.getTimestamp())
                    ? createdLocalAt
                    : localTimestamp(parseTimestamp(event.getTimestamp(), uploadDate));
            normalizedEvents.add(event.toJson(timestamp, defaultCreatedLocalAt));
        }
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("events", normalizedEvents);

        GameAlgoHttpResponse response = request(
                endpoint("/v1/events/batch", null),
                GameAlgoHttpMethod.POST,
                GameAlgoJson.stringify(body).getBytes(StandardCharsets.UTF_8)
        );
        return parseEventBatchResponse(parseJsonObject(response));
    }

    void reportEventGuardDiagnostic(String userId, String sessionId, String contextId, boolean isDebug,
                                    String reasonCode, String reasonDetail) {
        CompletableFuture.runAsync(() -> {
            try {
                Date created = new Date();
                Map<String, Object> body = new LinkedHashMap<>();
                body.put("diagnosticId", java.util.UUID.randomUUID().toString());
                if (!isBlank(userId)) body.put("userId", userId);
                body.put("sessionId", sessionId);
                if (!isBlank(contextId)) body.put("contextId", contextId);
                body.put("platform", defaultPlatform);
                body.put("sdkVersion", defaultSDKVersion);
                if (!isBlank(defaultAppVersion)) body.put("appVersion", defaultAppVersion);
                body.put("stage", "event_guard");
                body.put("status", "degraded");
                body.put("reasonCode", reasonCode);
                body.put("reasonDetail", reasonDetail);
                body.put("createdAt", isoTimestamp(created));
                body.put("createdLocalAt", localTimestamp(created));
                body.put("isDebug", isDebug);
                request(endpoint("/v1/diagnostics/sdk", null), GameAlgoHttpMethod.POST,
                        GameAlgoJson.stringify(body).getBytes(StandardCharsets.UTF_8));
            } catch (Exception error) {
                log("event guard diagnostic failed: " + error.getMessage());
            }
        });
    }

    public synchronized GameAlgoUserAttributionResponse setAttribution(String provider, Map<String, Object> attribution) throws GameAlgoException {
        return setAttribution(new GameAlgoUserAttribution(provider, attribution));
    }

    public synchronized GameAlgoUserAttributionResponse setAttribution(GameAlgoUserAttribution attribution) throws GameAlgoException {
        if (attribution == null) {
            throw new GameAlgoException("attribution is required");
        }
        String provider = clean(attribution.getProvider());
        if (provider == null) {
            throw new GameAlgoException("provider is required");
        }
        GameAlgoUserIdentity identity = userIdentity(attribution.getUserId());
        String platform = clean(attribution.getPlatform());
        if (platform == null) {
            platform = defaultPlatform;
        }
        Map<String, Object> attributionPayload = new LinkedHashMap<>(attribution.getAttribution());
        String status = normalizeAttributionStatus(provider, clean(attribution.getStatus()), attributionPayload);
        String attributedAt = clean(attribution.getAttributedAt());
        String attributionHash = clean(attribution.getAttributionHash());
        if (attributionHash == null) {
            Map<String, Object> hashPayload = new LinkedHashMap<>();
            hashPayload.put("platform", platform);
            hashPayload.put("provider", provider);
            hashPayload.put("status", status);
            hashPayload.put("attribution", attributionPayload);
            hashPayload.put("attributedAt", attributedAt == null ? "" : attributedAt);
            attributionHash = sha256(GameAlgoJson.stringify(stableJsonValue(hashPayload)));
        }

        String ackKey = attributionAckCacheKey + ":" + provider;
        if (cacheStorage != null && attributionHash.equals(cacheStorage.getItem(ackKey))) {
            log("attribution already synced: provider=" + provider);
            return new GameAlgoUserAttributionResponse(true, 0, attributionHash);
        }

        Map<String, Object> body = new LinkedHashMap<>();
        body.put("userId", identity.getUserId());
        String userCreatedAt = clean(attribution.getUserCreatedAt());
        if (userCreatedAt == null) {
            userCreatedAt = clean(identity.getUserCreatedAt());
        }
        if (userCreatedAt != null) {
            body.put("userCreatedAt", userCreatedAt);
        }
        String sessionId = clean(attribution.getSessionId());
        body.put("sessionId", sessionId == null ? tracker.currentSessionId() : sessionId);
        String contextId = clean(attribution.getContextId());
        if (contextId == null && snapshotStore.snapshot().getConfig() != null) {
            contextId = snapshotStore.snapshot().getConfig().getContextId();
        }
        if (contextId != null) {
            body.put("contextId", contextId);
        }
        body.put("platform", platform);
        body.put("provider", provider);
        body.put("status", status);
        body.put("attribution", attributionPayload);
        if (attributedAt != null) {
            body.put("attributedAt", attributedAt);
        }
        body.put("attributionHash", attributionHash);

        GameAlgoUserAttributionResponse response = parseUserAttributionResponse(parseJsonObject(request(
                endpoint("/v1/attribution", null),
                GameAlgoHttpMethod.POST,
                GameAlgoJson.stringify(body).getBytes(StandardCharsets.UTF_8)
        )));
        if (cacheStorage != null) {
            cacheStorage.setItem(ackKey, response.getAttributionHash());
        }
        log("attribution synced: provider=" + provider + ", accepted=" + response.getAccepted());
        return response;
    }

    public GameAlgoContextIdentifierResponse setAdjustAdid(String value) throws GameAlgoException {
        return setContextIdentifierAfterReady("adjust_adid", value, null);
    }

    public GameAlgoContextIdentifierResponse setAdjustAdid(String value, String observedAt) throws GameAlgoException {
        return setContextIdentifierAfterReady("adjust_adid", value, observedAt);
    }

    public GameAlgoContextIdentifierResponse setFirebaseAppInstanceId(String value) throws GameAlgoException {
        return setContextIdentifierAfterReady("firebase_app_instance_id", value, null);
    }

    public GameAlgoContextIdentifierResponse setFirebaseAppInstanceId(String value, String observedAt) throws GameAlgoException {
        return setContextIdentifierAfterReady("firebase_app_instance_id", value, observedAt);
    }

    public GameAlgoContextIdentifierResponse setGoogleAdvertisingId(String value) throws GameAlgoException {
        return setContextIdentifierAfterReady("gaid", value, null);
    }

    public GameAlgoContextIdentifierResponse setGoogleAdvertisingId(String value, String observedAt) throws GameAlgoException {
        return setContextIdentifierAfterReady("gaid", value, observedAt);
    }

    public GameAlgoContextIdentifierResponse setOaid(String value) throws GameAlgoException {
        return setContextIdentifierAfterReady("oaid", value, null);
    }

    public GameAlgoContextIdentifierResponse setOaid(String value, String observedAt) throws GameAlgoException {
        return setContextIdentifierAfterReady("oaid", value, observedAt);
    }

    private GameAlgoContextIdentifierResponse setContextIdentifierAfterReady(String type, String value, String observedAt) throws GameAlgoException {
        try {
            readyFuture.get();
        } catch (Exception error) {
            Throwable cause = error instanceof java.util.concurrent.ExecutionException && error.getCause() != null
                    ? error.getCause()
                    : error;
            if (cause instanceof GameAlgoException) {
                throw (GameAlgoException) cause;
            }
            throw new GameAlgoException("config context is not ready", cause);
        }
        return setContextIdentifier(type, value, observedAt);
    }

    private synchronized GameAlgoContextIdentifierResponse setContextIdentifier(String type, String value, String observedAt) throws GameAlgoException {
        String[] identity = tracker.contextIdentifierIdentity();
        if (identity == null) {
            throw new GameAlgoException("config context is not ready");
        }

        String normalizedValue = normalizeContextIdentifier(type, value);
        Map<String, Object> hashPayload = new LinkedHashMap<>();
        hashPayload.put("identifierType", type);
        hashPayload.put("identifierValue", normalizedValue);
        String identifierHash = sha256(GameAlgoJson.stringify(stableJsonValue(hashPayload)));
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("userId", identity[0]);
        body.put("sessionId", identity[1]);
        body.put("contextId", identity[2]);
        body.put("platform", defaultPlatform);
        body.put("identifierType", type);
        body.put("identifierValue", normalizedValue);
        body.put("observedAt", isBlank(observedAt) ? isoTimestamp(new Date()) : observedAt.trim());
        body.put("identifierHash", identifierHash);

        GameAlgoContextIdentifierResponse response = parseContextIdentifierResponse(parseJsonObject(request(
                endpoint("/v1/context-identifiers", null),
                GameAlgoHttpMethod.POST,
                GameAlgoJson.stringify(body).getBytes(StandardCharsets.UTF_8)
        )));
        log("context identifier synced: type=" + type + ", accepted=" + response.getAccepted());
        return response;
    }

    private static String normalizeContextIdentifier(String type, String value) {
        String normalized = clean(value);
        if ("gaid".equals(type) && "00000000-0000-0000-0000-000000000000".equalsIgnoreCase(normalized)) {
            return null;
        }
        if ("oaid".equals(type) && ("00000000-0000-0000-0000-000000000000".equals(normalized)
                || "00000000000000000000000000000000".equals(normalized))) return null;
        return normalized;
    }

    private static String normalizeAttributionStatus(String provider, String rawStatus, Map<String, Object> attribution) {
        String status = canonicalAttributionValue(rawStatus);
        if ("organic".equals(status)) {
            return "organic";
        }
        if (isUnknownAttributionValue(status)) {
            return "unknown";
        }
        if ("adjust".equals(provider.toLowerCase())) {
            String network = canonicalAttributionField(attribution, "network");
            String trackerName = canonicalAttributionField(attribution, "tracker_name");
            if (trackerName.isEmpty()) {
                trackerName = canonicalAttributionField(attribution, "trackerName");
            }
            String trackerToken = canonicalAttributionField(attribution, "tracker_token");
            if (trackerToken.isEmpty()) {
                trackerToken = canonicalAttributionField(attribution, "trackerToken");
            }
            if (isUnknownAttributionValue(network) || isUnknownAttributionValue(trackerName) || isUnknownAttributionValue(trackerToken)) {
                return "unknown";
            }
            if ("organic".equals(network) || "organic".equals(trackerName) || "organic".equals(trackerToken)) {
                return "organic";
            }
        }
        return rawStatus == null ? "attributed" : rawStatus;
    }

    private static String canonicalAttributionField(Map<String, Object> attribution, String field) {
        Object value = attribution.get(field);
        return value instanceof String ? canonicalAttributionValue((String) value) : "";
    }

    private static String canonicalAttributionValue(String value) {
        if (value == null) {
            return "";
        }
        return value.trim().toLowerCase().replaceAll("[_-]+", " ").replaceAll("\\s+", " ");
    }

    private static boolean isUnknownAttributionValue(String value) {
        return "unknown".equals(value) || "unattr".equals(value) || "unattributed".equals(value) || "no user consent".equals(value);
    }

    public synchronized void clearConfigCache() {
        cachedConfig = null;
    }

    private synchronized void refresh(GameAlgoFetchConfigRequest request) throws GameAlgoException {
        GameAlgoConfigResponse config = fetchConfig(request.forceRefresh(true));
        List<String> loadedNames = new ArrayList<>();
        int preloadCount = config.getConfigFiles().size();
        for (GameAlgoExperimentAssignment assignment : config.getExperiments()) {
            if (assignment.getScript() != null) {
                preloadCount += 1;
            }
        }
        if (preloadCount == 0) {
            log("no config files to preload");
        } else {
            log("preloading config files: " + preloadCount);
        }
        for (GameAlgoConfigFileRef file : config.getConfigFiles()) {
            fetchConfigFile(file.getName());
            loadedNames.add(file.getName());
        }
        for (GameAlgoExperimentAssignment assignment : config.getExperiments()) {
            if (assignment.getScript() != null) {
                fetchScriptFile(assignment.getScript());
                loadedNames.add(scriptCacheKey(assignment.getScript()));
            }
        }
        if (!loadedNames.isEmpty()) {
            log("all config files loaded");
        }
        for (GameAlgoExperimentAssignment assignment : config.getExperiments()) {
            if (assignment.getScript() != null && snapshotStore.snapshot().getConfigFiles().containsKey(scriptCacheKey(assignment.getScript()))) {
                log("script ready: " + assignment.getKey() + " -> " + assignment.getScript().getName() + "@" + assignment.getScript().getVersionId());
            }
        }
        tracker.setAssignments(config.getExperiments());
        logAssignments(config.getExperiments(), "experiment");
    }

    void recoverLifecycleContexts(Map<String, String> requests) {
        for (Map.Entry<String, String> request : requests.entrySet()) {
            try {
                GameAlgoConfigResponse config = parseConfigResponse(requestJson(endpoint("/v1/config", null),
                        GameAlgoHttpMethod.POST, request.getValue().getBytes(StandardCharsets.UTF_8)));
                tracker.bindSessionContext(request.getKey(), config.getContextId());
            } catch (GameAlgoException error) { log("session context recovery failed: " + error.getMessage()); }
        }
    }

    private Boolean oldUserState(String userId) throws GameAlgoException {
        if (oldUserStates.containsKey(userId)) return oldUserStates.get(userId);
        String key = oldUserStateKeyPrefix + userId;
        String stored = cacheStorage == null ? null : cacheStorage.getItem(key);
        Boolean value = "true".equals(stored) || "false".equals(stored) ? Boolean.valueOf(stored) : initialIsOldUser;
        if (!"true".equals(stored) && !"false".equals(stored) && value != null && cacheStorage != null) cacheStorage.setItem(key, value.toString());
        oldUserStates.put(userId, value);
        return value;
    }

    synchronized int nextSessionSeq(String userId) {
        if (isBlank(userId)) return 1;
        int previous = sessionSeqs.containsKey(userId) ? sessionSeqs.get(userId) : 0;
        if (previous <= 0 && cacheStorage != null) {
            try {
                String stored = cacheStorage.getItem(sessionSeqKeyPrefix + userId);
                if (!isBlank(stored)) {
                    int parsed = Integer.parseInt(stored.trim());
                    if (parsed > 0) previous = parsed;
                }
            } catch (Exception ignored) {
                // Treat malformed or unavailable sessionSeq as 0 and start cleanly at 1.
            }
        }
        int next = previous + 1;
        sessionSeqs.put(userId, next);
        if (cacheStorage != null) {
            try {
                cacheStorage.setItem(sessionSeqKeyPrefix + userId, Integer.toString(next));
            } catch (GameAlgoException ignored) {
                // Keep in-memory sequence when storage write fails.
            }
        }
        return next;
    }

    void refreshConfigAfterSessionRotationAsync() {
        CompletableFuture.runAsync(() -> {
            try {
                GameAlgoFetchConfigRequest template;
                synchronized (this) {
                    if (lastConfigTemplate != null) {
                        template = copyRequestWithoutSession(lastConfigTemplate);
                    } else {
                        String activeUserId = userIdentity != null ? userIdentity.getUserId() : tracker.currentUserId();
                        template = new GameAlgoFetchConfigRequest(activeUserId);
                    }
                }
                refresh(template);
            } catch (GameAlgoException error) {
                log("config refresh after session rotation failed: " + error.getMessage());
            }
        });
    }

    private static GameAlgoFetchConfigRequest copyRequestWithoutSession(GameAlgoFetchConfigRequest source) {
        GameAlgoFetchConfigRequest copy = new GameAlgoFetchConfigRequest(source.getUserId())
                .userCreatedAt(source.getUserCreatedAt())
                .accountUserId(source.getAccountUserId())
                .accountUserCreatedAt(source.getAccountUserCreatedAt())
                .platform(source.getPlatform())
                .sdkVersion(source.getSdkVersion())
                .appVersion(source.getAppVersion())
                .deviceId(source.getDeviceId())
                .timezone(source.getTimezone())
                .device(source.getDevice())
                .isDebug(source.getIsDebug())
                .forceRefresh(true);
        if (source.getExperimentIntegrationVersion() != null) {
            copy.experimentIntegrationVersion(source.getExperimentIntegrationVersion());
        }
        return copy;
    }

    private synchronized GameAlgoFetchConfigRequest requestWithResolvedUser(GameAlgoFetchConfigRequest request) throws GameAlgoException {
        GameAlgoUserIdentity identity = userIdentity(request.getUserId());
        String resolvedUserCreatedAt = clean(request.getUserCreatedAt());
        if (resolvedUserCreatedAt == null) {
            resolvedUserCreatedAt = clean(identity.getUserCreatedAt());
        }
        logUserId(identity.getUserId());
        tracker.identify(identity.getUserId(), request.getSessionId(), resolvedUserCreatedAt, request.getAccountUserId());
        GameAlgoFetchConfigRequest resolved = new GameAlgoFetchConfigRequest(identity.getUserId())
                .userCreatedAt(resolvedUserCreatedAt)
                .accountUserId(request.getAccountUserId())
                .accountUserCreatedAt(request.getAccountUserCreatedAt())
                .sessionId(request.getSessionId())
                .platform(request.getPlatform())
                .sdkVersion(request.getSdkVersion())
                .appVersion(request.getAppVersion())
                .deviceId(request.getDeviceId())
                .timezone(request.getTimezone())
                .device(request.getDevice())
                .isDebug(request.getIsDebug())
                .forceRefresh(request.isForceRefresh());
        if (request.getExperimentIntegrationVersion() != null) {
            resolved.experimentIntegrationVersion(request.getExperimentIntegrationVersion());
        }
        lastConfigTemplate = copyRequestWithoutSession(resolved);
        return resolved;
    }

    private synchronized GameAlgoUserIdentity calibrateIdentityFromServerTime(String expectedUserId, String serverTime) throws GameAlgoException {
        if (userIdentity == null || !expectedUserId.equals(userIdentity.getUserId()) || !isBlank(userIdentity.getUserCreatedAt())) {
            return userIdentity;
        }
        String cleanServerTime = clean(serverTime);
        Date parsed = parseIsoTimestamp(cleanServerTime);
        if (cleanServerTime == null || parsed == null) {
            return userIdentity;
        }
        String createdLocalAt = localTimestamp(parsed);
        userIdentity = new GameAlgoUserIdentity(expectedUserId, cleanServerTime, createdLocalAt);
        if (cacheStorage != null) {
            cacheStorage.setItem(USER_ID_KEY, expectedUserId);
            cacheStorage.setItem(USER_CREATED_AT_KEY, cleanServerTime);
            cacheStorage.setItem(USER_CREATED_LOCAL_AT_KEY, createdLocalAt);
        }
        return userIdentity;
    }

    private synchronized GameAlgoUserIdentity userIdentity(String explicitUserId) throws GameAlgoException {
        if (!isBlank(explicitUserId)) {
            if (userIdentity != null && explicitUserId.equals(userIdentity.getUserId())) {
                return userIdentity;
            }

            boolean sameUser = false;
            String createdAt = null;
            String createdLocalAt = null;
            if (cacheStorage != null) {
                String existing = cacheStorage.getItem(USER_ID_KEY);
                if (explicitUserId.equals(existing)) {
                    sameUser = true;
                    createdAt = clean(cacheStorage.getItem(USER_CREATED_AT_KEY));
                    createdLocalAt = clean(cacheStorage.getItem(USER_CREATED_LOCAL_AT_KEY));
                }
            }
            if (createdAt != null) {
                if (createdLocalAt == null) {
                    createdLocalAt = localTimestamp(parseTimestamp(createdAt, new Date()));
                }
                userIdentity = new GameAlgoUserIdentity(explicitUserId, createdAt, createdLocalAt);
                if (cacheStorage != null) {
                    cacheStorage.setItem(USER_ID_KEY, userIdentity.getUserId());
                    cacheStorage.setItem(USER_CREATED_AT_KEY, createdAt);
                    cacheStorage.setItem(USER_CREATED_LOCAL_AT_KEY, createdLocalAt);
                }
                return userIdentity;
            }

            userIdentity = new GameAlgoUserIdentity(explicitUserId, "", "");
            if (cacheStorage != null) {
                cacheStorage.setItem(USER_ID_KEY, userIdentity.getUserId());
                if (!sameUser) {
                    cacheStorage.removeItem(USER_CREATED_AT_KEY);
                    cacheStorage.removeItem(USER_CREATED_LOCAL_AT_KEY);
                }
            }
            return userIdentity;
        }
        if (userIdentity != null) {
            return userIdentity;
        }

        if (cacheStorage != null) {
            String existing = cacheStorage.getItem(USER_ID_KEY);
            if (!isBlank(existing)) {
                String createdAt = clean(cacheStorage.getItem(USER_CREATED_AT_KEY));
                if (createdAt != null) {
                    String createdLocalAt = clean(cacheStorage.getItem(USER_CREATED_LOCAL_AT_KEY));
                    if (createdLocalAt == null) {
                        createdLocalAt = localTimestamp(parseTimestamp(createdAt, new Date()));
                        cacheStorage.setItem(USER_CREATED_LOCAL_AT_KEY, createdLocalAt);
                    }
                    userIdentity = new GameAlgoUserIdentity(existing, createdAt, createdLocalAt);
                    return userIdentity;
                }
                userIdentity = new GameAlgoUserIdentity(existing, "", "");
                return userIdentity;
            }
        }

        userIdentity = new GameAlgoUserIdentity(java.util.UUID.randomUUID().toString(), "", "");
        if (cacheStorage != null) {
            cacheStorage.setItem(USER_ID_KEY, userIdentity.getUserId());
        }
        return userIdentity;
    }

    private void loadCachedSnapshot() throws GameAlgoException {
        if (cacheStorage == null) {
            return;
        }
        String raw = cacheStorage.getItem(snapshotCacheKey);
        if (isBlank(raw) && !snapshotCacheKey.equals(legacySnapshotCacheKey)) {
            raw = cacheStorage.getItem(legacySnapshotCacheKey);
            if (!isBlank(raw)) {
                cacheStorage.setItem(snapshotCacheKey, raw);
                cacheStorage.removeItem(legacySnapshotCacheKey);
            }
        }
        if (raw == null || raw.length() == 0) {
            return;
        }
        try {
            snapshotStore.replace(snapshotFromJson(GameAlgoJson.asObject(GameAlgoJson.parse(raw), "snapshot")));
            log("cached snapshot loaded");
        } catch (GameAlgoException error) {
            cacheStorage.removeItem(snapshotCacheKey);
        }
    }

    private void persistSnapshot() throws GameAlgoException {
        if (cacheStorage == null) {
            return;
        }
        cacheStorage.setItem(snapshotCacheKey, GameAlgoJson.stringify(snapshotToJson(snapshotStore.snapshot())));
    }

    private GameAlgoHttpResponse requestJson(URL url, GameAlgoHttpMethod method, byte[] body) throws GameAlgoException {
        return request(url, method, body);
    }

    private GameAlgoHttpResponse request(URL url, GameAlgoHttpMethod method, byte[] body) throws GameAlgoException {
        return request(url, method, body, "");
    }

    private GameAlgoHttpResponse request(URL url, GameAlgoHttpMethod method, byte[] body, String cloudToken) throws GameAlgoException {
        Map<String, String> headers = new LinkedHashMap<>();
        headers.put("X-GameAlgo-Key", gameKey);
        if (!cloudToken.isEmpty()) headers.put("X-GameAlgo-Cloud-Token", cloudToken);
        headers.put("Accept", "application/json");
        if (body != null) {
            headers.put("Content-Type", "application/json");
        }

        try {
            GameAlgoHttpResponse response = httpClient.send(new GameAlgoHttpRequest(url, method, headers, body));
            if (response.getStatusCode() < 200 || response.getStatusCode() >= 300) {
                throw apiError(response);
            }
            return response;
        } catch (IOException error) {
            throw new GameAlgoException("Network request failed: " + error.getMessage(), error);
        }
    }

    private GameAlgoException apiError(GameAlgoHttpResponse response) {
        String fallback = "GameAlgo API returned " + response.getStatusCode();
        try {
            Map<String, Object> payload = parseJsonObject(response);
            String code = GameAlgoJson.stringValue(payload, "error", false);
            String message = GameAlgoJson.stringValue(payload, "message", false);
            return new GameAlgoException(response.getStatusCode(), code, message == null ? fallback : message);
        } catch (GameAlgoException ignored) {
            return new GameAlgoException(response.getStatusCode(), null, fallback);
        }
    }

    private Map<String, Object> parseJsonObject(GameAlgoHttpResponse response) throws GameAlgoException {
        String body = new String(response.getBody(), StandardCharsets.UTF_8);
        return GameAlgoJson.asObject(GameAlgoJson.parse(body), "response");
    }

    private GameAlgoConfigResponse parseConfigResponse(GameAlgoHttpResponse response) throws GameAlgoException {
        Map<String, Object> object = parseJsonObject(response);
        List<GameAlgoExperimentAssignment> experiments = new ArrayList<>();
        for (Object item : GameAlgoJson.asArray(object.get("experiments"), "experiments")) {
            Map<String, Object> experiment = GameAlgoJson.asObject(item, "experiments[]");
            experiments.add(new GameAlgoExperimentAssignment(
                    GameAlgoJson.stringValue(experiment, "key", true),
                    GameAlgoJson.stringValue(experiment, "experimentId", true),
                    GameAlgoJson.stringValue(experiment, "variant", true),
                    experiment.get("config"),
                    parseConfigFileRef(experiment.get("script"), "script", false)
            ));
        }

        List<GameAlgoConfigFileRef> configFiles = new ArrayList<>();
        for (Object item : GameAlgoJson.asArray(object.get("configFiles"), "configFiles")) {
            Map<String, Object> file = GameAlgoJson.asObject(item, "configFiles[]");
            configFiles.add(parseConfigFileRef(file, "configFiles[]", true));
        }

        return new GameAlgoConfigResponse(
                GameAlgoJson.stringValue(object, "contextId", true),
                GameAlgoJson.stringValue(object, "gameId", true),
                GameAlgoJson.stringValue(object, "environment", true),
                GameAlgoJson.stringValue(object, "configVersion", true),
                GameAlgoJson.intValue(object, "ttlSeconds", true),
                GameAlgoJson.stringValue(object, "serverTime", true),
                parseEventQuotaConfig(object.get("eventQuota")),
                experiments,
                configFiles
        );
    }

    private GameAlgoEventQuotaConfig parseEventQuotaConfig(Object value) throws GameAlgoException {
        if (value == null) return null;
        Map<String, Object> quota = GameAlgoJson.asObject(value, "eventQuota");
        List<String> exemptEventTypes = new ArrayList<>();
        Object rawExempt = quota.get("exemptEventTypes");
        if (rawExempt != null) {
            for (Object item : GameAlgoJson.asArray(rawExempt, "eventQuota.exemptEventTypes")) {
                if (!(item instanceof String)) {
                    throw new GameAlgoException("Expected string entries for eventQuota.exemptEventTypes");
                }
                exemptEventTypes.add((String) item);
            }
        }
        return new GameAlgoEventQuotaConfig(
                GameAlgoJson.stringValue(quota, "mode", true),
                GameAlgoJson.intValue(quota, "policyVersion", true),
                GameAlgoJson.intValue(quota, "ordinaryEventLimit", true),
                GameAlgoJson.stringValue(quota, "quotaDate", true),
                GameAlgoJson.stringValue(quota, "resetAt", true),
                exemptEventTypes
        );
    }

    private GameAlgoConfigFileRef parseConfigFileRef(Object value, String fieldName, boolean required) throws GameAlgoException {
        if (value == null) {
            if (required) {
                throw new GameAlgoException("Missing required field: " + fieldName);
            }
            return null;
        }
        Map<String, Object> file = GameAlgoJson.asObject(value, fieldName);
        return new GameAlgoConfigFileRef(
                GameAlgoJson.stringValue(file, "versionId", false),
                GameAlgoJson.stringValue(file, "name", true),
                GameAlgoJson.stringValue(file, "url", true),
                GameAlgoJson.stringValue(file, "hash", true),
                GameAlgoJson.stringValue(file, "contentType", false),
                GameAlgoJson.stringValue(file, "updatedAt", false)
        );
    }

    private GameAlgoEventBatchResponse parseEventBatchResponse(Map<String, Object> object) throws GameAlgoException {
        return new GameAlgoEventBatchResponse(
                GameAlgoJson.boolValue(object, "ok", false),
                GameAlgoJson.intValue(object, "accepted", true)
        );
    }

    private GameAlgoUserAttributionResponse parseUserAttributionResponse(Map<String, Object> object) throws GameAlgoException {
        return new GameAlgoUserAttributionResponse(
                GameAlgoJson.boolValue(object, "ok", false),
                GameAlgoJson.intValue(object, "accepted", true),
                GameAlgoJson.stringValue(object, "attributionHash", true)
        );
    }

    private GameAlgoContextIdentifierResponse parseContextIdentifierResponse(Map<String, Object> object) throws GameAlgoException {
        return new GameAlgoContextIdentifierResponse(
                GameAlgoJson.boolValue(object, "ok", false),
                GameAlgoJson.intValue(object, "accepted", true),
                GameAlgoJson.stringValue(object, "identifierHash", true)
        );
    }

    private Map<String, Object> snapshotToJson(GameAlgoSnapshot snapshot) {
        Map<String, Object> object = new LinkedHashMap<>();
        object.put("updatedAt", snapshot.getUpdatedAtMillis());
        object.put("userId", snapshot.getUserId());
        if (snapshot.getConfig() != null) {
            object.put("config", configToJson(snapshot.getConfig()));
        }
        List<Object> files = new ArrayList<>();
        for (GameAlgoConfigFile file : snapshot.getConfigFiles().values()) {
            Map<String, Object> item = new LinkedHashMap<>();
            item.put("name", file.getName());
            item.put("content", file.getContent());
            item.put("contentType", file.getContentType());
            item.put("etag", file.getEtag());
            files.add(item);
        }
        object.put("configFiles", files);
        return object;
    }

    private GameAlgoSnapshot snapshotFromJson(Map<String, Object> object) throws GameAlgoException {
        GameAlgoConfigResponse config = object.get("config") == null
                ? null
                : configFromJson(GameAlgoJson.asObject(object.get("config"), "config"));
        Map<String, GameAlgoConfigFile> files = new LinkedHashMap<>();
        Object rawFiles = object.get("configFiles");
        if (rawFiles != null) {
            for (Object item : GameAlgoJson.asArray(rawFiles, "configFiles")) {
                Map<String, Object> file = GameAlgoJson.asObject(item, "configFiles[]");
                GameAlgoConfigFile parsed = new GameAlgoConfigFile(
                        GameAlgoJson.stringValue(file, "name", true),
                        GameAlgoJson.stringValue(file, "content", true),
                        GameAlgoJson.stringValue(file, "contentType", true),
                        GameAlgoJson.stringValue(file, "etag", false)
                );
                files.put(parsed.getName(), parsed);
            }
        }
        Object updatedAt = object.get("updatedAt");
        long updatedAtMillis = updatedAt instanceof Number ? ((Number) updatedAt).longValue() : 0;
        return new GameAlgoSnapshot(config, files, updatedAtMillis, GameAlgoJson.stringValue(object, "userId", false));
    }

    private Map<String, Object> configToJson(GameAlgoConfigResponse config) {
        Map<String, Object> object = new LinkedHashMap<>();
        object.put("contextId", config.getContextId());
        object.put("gameId", config.getGameId());
        object.put("environment", config.getEnvironment());
        object.put("configVersion", config.getConfigVersion());
        object.put("ttlSeconds", config.getTtlSeconds());
        object.put("serverTime", config.getServerTime());
        if (config.getEventQuota() != null) {
            GameAlgoEventQuotaConfig quota = config.getEventQuota();
            Map<String, Object> quotaJson = new LinkedHashMap<>();
            quotaJson.put("mode", quota.getMode());
            quotaJson.put("policyVersion", quota.getPolicyVersion());
            quotaJson.put("ordinaryEventLimit", quota.getOrdinaryEventLimit());
            quotaJson.put("quotaDate", quota.getQuotaDate());
            quotaJson.put("resetAt", quota.getResetAt());
            quotaJson.put("exemptEventTypes", quota.getExemptEventTypes());
            object.put("eventQuota", quotaJson);
        }

        List<Object> experiments = new ArrayList<>();
        for (GameAlgoExperimentAssignment assignment : config.getExperiments()) {
            Map<String, Object> experiment = new LinkedHashMap<>();
            experiment.put("key", assignment.getKey());
            experiment.put("experimentId", assignment.getExperimentId());
            experiment.put("variant", assignment.getVariant());
            experiment.put("config", assignment.getConfig());
            if (assignment.getScript() != null) {
                experiment.put("script", configFileRefToJson(assignment.getScript()));
            }
            experiments.add(experiment);
        }
        object.put("experiments", experiments);

        List<Object> configFiles = new ArrayList<>();
        for (GameAlgoConfigFileRef file : config.getConfigFiles()) {
            configFiles.add(configFileRefToJson(file));
        }
        object.put("configFiles", configFiles);
        return object;
    }

    private GameAlgoConfigResponse configFromJson(Map<String, Object> object) throws GameAlgoException {
        List<GameAlgoExperimentAssignment> experiments = new ArrayList<>();
        for (Object item : GameAlgoJson.asArray(object.get("experiments"), "experiments")) {
            Map<String, Object> experiment = GameAlgoJson.asObject(item, "experiments[]");
            experiments.add(new GameAlgoExperimentAssignment(
                    GameAlgoJson.stringValue(experiment, "key", true),
                    GameAlgoJson.stringValue(experiment, "experimentId", true),
                    GameAlgoJson.stringValue(experiment, "variant", true),
                    experiment.get("config"),
                    parseConfigFileRef(experiment.get("script"), "script", false)
            ));
        }

        List<GameAlgoConfigFileRef> configFiles = new ArrayList<>();
        for (Object item : GameAlgoJson.asArray(object.get("configFiles"), "configFiles")) {
            configFiles.add(parseConfigFileRef(item, "configFiles[]", true));
        }

        return new GameAlgoConfigResponse(
                GameAlgoJson.stringValue(object, "contextId", true),
                GameAlgoJson.stringValue(object, "gameId", true),
                GameAlgoJson.stringValue(object, "environment", true),
                GameAlgoJson.stringValue(object, "configVersion", true),
                GameAlgoJson.intValue(object, "ttlSeconds", true),
                GameAlgoJson.stringValue(object, "serverTime", true),
                parseEventQuotaConfig(object.get("eventQuota")),
                experiments,
                configFiles
        );
    }

    private Map<String, Object> configFileRefToJson(GameAlgoConfigFileRef file) {
        Map<String, Object> object = new LinkedHashMap<>();
        object.put("versionId", file.getVersionId());
        object.put("name", file.getName());
        object.put("url", file.getUrl());
        object.put("hash", file.getHash());
        object.put("contentType", file.getContentType());
        object.put("updatedAt", file.getUpdatedAt());
        return object;
    }

    static String scriptCacheKey(GameAlgoConfigFileRef script) {
        if (script == null || isBlank(script.getVersionId())) {
            return "script:missing:" + (script == null ? "unknown" : script.getName());
        }
        return "script:" + script.getVersionId();
    }

    private URL endpoint(String path, Map<String, String> query) throws GameAlgoException {
        StringBuilder builder = new StringBuilder(baseUrl).append(path);
        if (query != null && !query.isEmpty()) {
            boolean first = true;
            for (Map.Entry<String, String> entry : query.entrySet()) {
                if (entry.getValue() == null) {
                    continue;
                }
                builder.append(first ? '?' : '&');
                builder.append(urlEncodeQuery(entry.getKey()));
                builder.append('=');
                builder.append(urlEncodeQuery(entry.getValue()));
                first = false;
            }
        }
        try {
            return new URL(builder.toString());
        } catch (MalformedURLException error) {
            throw new GameAlgoException("Invalid URL: " + builder, error);
        }
    }

    private String normalizeFileName(String name) throws GameAlgoException {
        String trimmed = name == null ? "" : name.trim();
        if (!trimmed.matches("^[A-Za-z0-9][A-Za-z0-9_.-]*$") || trimmed.contains("..")) {
            throw new GameAlgoException("Invalid config file name: " + name);
        }
        return trimmed;
    }

    private static String urlEncodePath(String value) throws GameAlgoException {
        return urlEncodeQuery(value).replace("+", "%20");
    }

    private static String urlEncodeQuery(String value) throws GameAlgoException {
        try {
            return URLEncoder.encode(value, "UTF-8");
        } catch (UnsupportedEncodingException error) {
            throw new GameAlgoException("UTF-8 encoding is unavailable", error);
        }
    }

    static String isoTimestamp(Date date) {
        SimpleDateFormat formatter = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US);
        formatter.setTimeZone(TimeZone.getTimeZone("UTC"));
        return formatter.format(date);
    }

    static String localTimestamp(Date date) {
        SimpleDateFormat formatter = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSSXXX", Locale.US);
        formatter.setTimeZone(TimeZone.getDefault());
        return formatter.format(date);
    }

    private static Date parseIsoTimestamp(String value) {
        if (isBlank(value)) return null;
        for (String pattern : new String[] { "yyyy-MM-dd'T'HH:mm:ss.SSSX", "yyyy-MM-dd'T'HH:mm:ssX" }) {
            try {
                SimpleDateFormat formatter = new SimpleDateFormat(pattern, Locale.US);
                formatter.setLenient(false);
                return formatter.parse(value);
            } catch (Exception ignored) {
                // Try the next supported ISO-8601 shape.
            }
        }
        return null;
    }

    private static Date parseTimestamp(String value, Date fallback) {
        Date parsed = parseIsoTimestamp(value);
        return parsed == null ? fallback : parsed;
    }

    private static String trimTrailingSlash(String value) {
        String result = value;
        while (result.endsWith("/")) {
            result = result.substring(0, result.length() - 1);
        }
        return result;
    }

    private static Map<String, Object> defaultDeviceContext() {
        Map<String, Object> device = new LinkedHashMap<>();
        device.put("locale", Locale.getDefault().toLanguageTag());
        if (putAndroidDeviceContext(device)) {
            device.put("runtime", "android");
            return device;
        }

        device.put("runtime", "java");
        putSystemProperty(device, "javaVersion", "java.version");
        putSystemProperty(device, "osName", "os.name");
        putSystemProperty(device, "osVersion", "os.version");
        putSystemProperty(device, "osArch", "os.arch");
        return device;
    }

    private static boolean putAndroidDeviceContext(Map<String, Object> device) {
        try {
            Class<?> buildClass = Class.forName("android.os.Build");
            putStaticStringField(device, buildClass, "manufacturer", "MANUFACTURER");
            putStaticStringField(device, buildClass, "brand", "BRAND");
            putStaticStringField(device, buildClass, "model", "MODEL");
            putStaticStringField(device, buildClass, "device", "DEVICE");
            putStaticStringField(device, buildClass, "product", "PRODUCT");

            Class<?> versionClass = Class.forName("android.os.Build$VERSION");
            putStaticStringField(device, versionClass, "osVersion", "RELEASE");
            Object sdkInt = versionClass.getField("SDK_INT").get(null);
            if (sdkInt instanceof Number) {
                device.put("sdkInt", ((Number) sdkInt).intValue());
            }
            return device.containsKey("model") || device.containsKey("osVersion") || device.containsKey("sdkInt");
        } catch (Exception | LinkageError error) {
            return false;
        }
    }

    private static void putStaticStringField(Map<String, Object> device, Class<?> source, String key, String fieldName) throws IllegalAccessException, NoSuchFieldException {
        Object value = source.getField(fieldName).get(null);
        if (value instanceof String && !isBlank((String) value)) {
            device.put(key, value);
        }
    }

    private static void putSystemProperty(Map<String, Object> device, String key, String propertyName) {
        String value = System.getProperty(propertyName);
        if (!isBlank(value)) {
            device.put(key, value);
        }
    }

    private static boolean isBlank(String value) {
        return value == null || value.trim().length() == 0;
    }

    private static String clean(String value) {
        if (value == null) {
            return null;
        }
        String trimmed = value.trim();
        return trimmed.length() == 0 ? null : trimmed;
    }

    @SuppressWarnings("unchecked")
    private static Object stableJsonValue(Object value) {
        if (value instanceof Map) {
            Map<String, Object> sorted = new TreeMap<>();
            for (Map.Entry<?, ?> entry : ((Map<?, ?>) value).entrySet()) {
                if (entry.getKey() instanceof String) {
                    sorted.put((String) entry.getKey(), stableJsonValue(entry.getValue()));
                }
            }
            return new LinkedHashMap<>(sorted);
        }
        if (value instanceof List) {
            List<Object> result = new ArrayList<>();
            for (Object item : (List<Object>) value) {
                result.add(stableJsonValue(item));
            }
            return result;
        }
        return value;
    }

    private static String sha256(String input) throws GameAlgoException {
        try {
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            byte[] bytes = digest.digest(input.getBytes(StandardCharsets.UTF_8));
            StringBuilder builder = new StringBuilder("sha256:");
            for (byte value : bytes) {
                builder.append(String.format("%02x", value));
            }
            return builder.toString();
        } catch (Exception error) {
            throw new GameAlgoException("SHA-256 is unavailable", error);
        }
    }

    private static String sha256Unchecked(String input) {
        try {
            return sha256(input);
        } catch (GameAlgoException error) {
            throw new IllegalStateException(error.getMessage(), error);
        }
    }

    private static String resolveInitialUserScope(GameAlgoCacheStorage storage, String explicitUserId) {
        if (!isBlank(explicitUserId)) return explicitUserId.trim();
        if (storage == null) return "anonymous";
        try {
            String existing = storage.getItem(USER_ID_KEY);
            if (!isBlank(existing)) return existing;
            String generated = java.util.UUID.randomUUID().toString();
            storage.setItem(USER_ID_KEY, generated);
            return generated;
        } catch (GameAlgoException error) {
            throw new IllegalStateException("Unable to initialize GameAlgo user identity", error);
        }
    }

    private void logUserId(String userId) {
        if (didLogUserId) {
            return;
        }
        didLogUserId = true;
        log("userId: " + userId);
    }

    private void logAssignments(List<GameAlgoExperimentAssignment> assignments, String prefix) {
        for (GameAlgoExperimentAssignment assignment : assignments) {
            log(prefix + ": " + assignment.getKey() + " -> " + assignment.getVariant());
        }
    }

    private void log(String message) {
        if (logger != null) {
            logger.log("[GameAlgoSDK] " + message);
        }
    }

    private static final class CachedConfig {
        private final ConfigCacheKey key;
        private final GameAlgoConfigResponse value;
        private final long expiresAtMillis;

        private CachedConfig(ConfigCacheKey key, GameAlgoConfigResponse value, long expiresAtMillis) {
            this.key = key;
            this.value = value;
            this.expiresAtMillis = expiresAtMillis;
        }
    }

    private static final class ConfigCacheKey {
        private final String userId;
        private final String userCreatedAt;
        private final String accountUserId;
        private final String accountUserCreatedAt;
        private final String sessionId;
        private final String platform;
        private final String sdkVersion;
        private final String appVersion;
        private final int experimentIntegrationVersion;
        private final String timezone;
        private final Map<String, Object> device;
        private final Boolean isDebug;

        private ConfigCacheKey(String userId, String userCreatedAt, String accountUserId, String accountUserCreatedAt, String sessionId, String platform, String sdkVersion, String appVersion, int experimentIntegrationVersion, String timezone, Map<String, Object> device, Boolean isDebug) {
            this.userId = userId;
            this.userCreatedAt = userCreatedAt;
            this.accountUserId = accountUserId;
            this.accountUserCreatedAt = accountUserCreatedAt;
            this.sessionId = sessionId;
            this.platform = platform;
            this.sdkVersion = sdkVersion;
            this.appVersion = appVersion;
            this.experimentIntegrationVersion = experimentIntegrationVersion;
            this.timezone = timezone;
            this.device = device == null ? new LinkedHashMap<String, Object>() : new LinkedHashMap<>(device);
            this.isDebug = isDebug;
        }

        @Override
        public boolean equals(Object other) {
            if (this == other) {
                return true;
            }
            if (!(other instanceof ConfigCacheKey)) {
                return false;
            }
            ConfigCacheKey that = (ConfigCacheKey) other;
            return equalsNullable(userId, that.userId)
                    && equalsNullable(userCreatedAt, that.userCreatedAt)
                    && equalsNullable(accountUserId, that.accountUserId)
                    && equalsNullable(accountUserCreatedAt, that.accountUserCreatedAt)
                    && equalsNullable(sessionId, that.sessionId)
                    && equalsNullable(platform, that.platform)
                    && equalsNullable(sdkVersion, that.sdkVersion)
                    && equalsNullable(appVersion, that.appVersion)
                    && experimentIntegrationVersion == that.experimentIntegrationVersion
                    && equalsNullable(timezone, that.timezone)
                    && equalsNullable(device, that.device)
                    && equalsNullable(isDebug, that.isDebug);
        }

        @Override
        public int hashCode() {
            int result = hashNullable(userId);
            result = 31 * result + hashNullable(userCreatedAt);
            result = 31 * result + hashNullable(accountUserId);
            result = 31 * result + hashNullable(accountUserCreatedAt);
            result = 31 * result + hashNullable(sessionId);
            result = 31 * result + hashNullable(platform);
            result = 31 * result + hashNullable(sdkVersion);
            result = 31 * result + hashNullable(appVersion);
            result = 31 * result + experimentIntegrationVersion;
            result = 31 * result + hashNullable(timezone);
            result = 31 * result + hashNullable(device);
            result = 31 * result + hashNullable(isDebug);
            return result;
        }

        private static boolean equalsNullable(Object left, Object right) {
            return left == null ? right == null : left.equals(right);
        }

        private static int hashNullable(Object value) {
            return value == null ? 0 : value.hashCode();
        }
    }
}
