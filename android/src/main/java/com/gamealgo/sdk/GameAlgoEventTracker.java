package com.gamealgo.sdk;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collection;
import java.util.Collections;
import java.util.Date;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.TimeZone;
import java.util.UUID;
import java.text.SimpleDateFormat;
import java.util.Locale;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;

public final class GameAlgoEventTracker implements AutoCloseable {
    private static final Set<String> STANDARD_EVENT_TYPES = new HashSet<>(Arrays.asList(
            "_sdk_perf_environment", "_sdk_perf_window", "_sdk_perf_loading", "_sdk_perf_fault",
            "session_end", "level_start", "level_end", "ad_view", "purchase", "milestone"));

    private static final class CustomCountBucket {
        int total;
        final Map<String, Integer> byType = new LinkedHashMap<>();
    }

    private static final class MilestoneDecision {
        final boolean duplicate;
        final String key;
        final boolean durable;

        MilestoneDecision(boolean duplicate, String key, boolean durable) {
            this.duplicate = duplicate;
            this.key = key;
            this.durable = durable;
        }
    }

    private final GameAlgoClient client;
    private final int maxBatchSize;
    private final int queueLimit;
    private final long flushIntervalMillis;
    private final GameAlgoCacheStorage storage;
    private final String persistenceKeyPrefix;
    private String persistenceKey;
    private String milestonePersistenceKey;

    private String userId;
    private String sessionId = UUID.randomUUID().toString();
    private String contextId;
    private String timezone = TimeZone.getDefault().getID();
    private String userCreatedAt;
    private String accountUserId;
    private boolean isDebug;
    private long sessionStartMillis;
    private boolean sessionHasEnd;
    private int sessionSeq = 1;
    private boolean sessionSeqAllocated;
    private int sessionSnapshotSeq;
    private long sessionIdleTimeoutMs = GameAlgoLifecycleJournal.DEFAULT_SESSION_IDLE_TIMEOUT_MS;
    private final List<GameAlgoEvent> queue = new ArrayList<>();
    private final List<GameAlgoEvent> retryBatch = new ArrayList<>();
    private final List<GameAlgoEvent> inflightBatch = new ArrayList<>();
    private ScheduledExecutorService scheduler;
    private boolean flushing;
    private Thread flushingThread;
    private int consecutiveFailures;
    private long nextAutoFlushMillis;
    private boolean hasPersistedQueue;
    private GameAlgoLifecycleJournal lifecycleJournal;
    private AutoCloseable lifecycleRegistration;
    private boolean lifecycleClosed;
    private final Map<String, CustomCountBucket> customCounts = new LinkedHashMap<>();
    private final Map<String, Integer> ordinaryCounts = new LinkedHashMap<>();
    private GameAlgoEventQuotaConfig eventQuota;
    private final Set<String> diagnosticKeys = new HashSet<>();
    private int diagnosticCount;
    private static final long SESSION_STATE_CHECKPOINT_THROTTLE_MS = 1500L;
    private final GameAlgoSessionState sessionState = new GameAlgoSessionState();
    private long sessionStateLastCheckpointMillis;
    private final Set<String> reachedMilestoneKeys = new HashSet<>();
    private final Set<String> pendingMilestoneKeys = new HashSet<>();

    GameAlgoEventTracker(GameAlgoClient client) {
        this(client, 100, 1000, 30000L, null, null);
    }

    GameAlgoEventTracker(GameAlgoClient client, int maxBatchSize, int queueLimit, long flushIntervalMillis) {
        this(client, maxBatchSize, queueLimit, flushIntervalMillis, null, null);
    }

    GameAlgoEventTracker(
            GameAlgoClient client,
            int maxBatchSize,
            int queueLimit,
            long flushIntervalMillis,
            GameAlgoCacheStorage storage,
            String persistenceKey) {
        this(client, maxBatchSize, queueLimit, flushIntervalMillis, storage, null, persistenceKey);
    }

    GameAlgoEventTracker(
            GameAlgoClient client,
            int maxBatchSize,
            int queueLimit,
            long flushIntervalMillis,
            GameAlgoCacheStorage storage,
            String persistenceKeyPrefix,
            String persistenceKeyOrScope) {
        this.client = client;
        this.sessionStartMillis = System.currentTimeMillis();
        this.maxBatchSize = Math.max(1, Math.min(maxBatchSize, 100));
        this.queueLimit = Math.max(queueLimit, this.maxBatchSize);
        this.flushIntervalMillis = flushIntervalMillis;
        this.storage = storage;
        this.persistenceKeyPrefix = isBlank(persistenceKeyPrefix) ? null : persistenceKeyPrefix;
        if (this.persistenceKeyPrefix != null) {
            this.persistenceKey = isBlank(persistenceKeyOrScope) ? null : this.persistenceKeyPrefix + persistenceKeyOrScope.trim();
        } else {
            this.persistenceKey = persistenceKeyOrScope;
        }
        this.milestonePersistenceKey = isBlank(this.persistenceKey) ? null : this.persistenceKey + ":milestones";
        restorePersistedQueue();
        restorePersistedMilestones();
    }

    public synchronized void identify(String userId) {
        if (!isBlank(userId)) {
            boolean userChanged = !userId.equals(this.userId);
            this.userId = userId;
            if (userChanged || !sessionSeqAllocated) {
                allocateNextSessionSeq();
            }
            rebindPersistenceScope(this.userId);
        }
    }

    public synchronized void identify(String userId, String sessionId) {
        identify(userId, sessionId, null);
    }

    public synchronized void identify(String userId, String sessionId, String userCreatedAt) {
        identify(userId, sessionId, userCreatedAt, null);
    }

    public synchronized void identify(String userId, String sessionId, String userCreatedAt, String accountUserId) {
        boolean userChanged = !isBlank(userId) && !userId.equals(this.userId);
        if (!isBlank(userId)) {
            this.userId = userId;
        }
        boolean sessionChanged = !isBlank(sessionId) && !sessionId.equals(this.sessionId);
        if (sessionChanged) {
            this.sessionId = sessionId;
            contextId = null;
            eventQuota = null;
            sessionHasEnd = false;
            sessionSnapshotSeq = 0;
            sessionStartMillis = System.currentTimeMillis();
            sessionState.reset(currentForegroundMillis());
            sessionStateLastCheckpointMillis = 0L;
        }
        if (!isBlank(this.userId) && (userChanged || sessionChanged || !sessionSeqAllocated)) {
            allocateNextSessionSeq();
        }
        if (!isBlank(userCreatedAt)) {
            this.userCreatedAt = userCreatedAt;
        }
        if (!isBlank(accountUserId)) {
            this.accountUserId = accountUserId;
        }
        if (!isBlank(this.userId)) {
            rebindPersistenceScope(this.userId);
        }
        syncLifecycleSession();
    }

    public synchronized void newSession() {
        newSession(UUID.randomUUID().toString());
    }

    public synchronized void newSession(String nextSessionId) {
        rotateSessionInternal(nextSessionId, false);
    }

    private void rotateSessionInternal(String nextSessionId, boolean skipEnd) {
        nextSessionId = isBlank(nextSessionId) ? UUID.randomUUID().toString() : nextSessionId.trim();
        if (nextSessionId.equals(sessionId)) return;
        String previousSessionId = sessionId;
        Date endedAt = new Date();
        if (!isBlank(userId) && !sessionHasEnd && !skipEnd) {
            Map<String, Object> payload = sessionState.snapshot(currentForegroundMillis());
            payload.put("reason", "new_session");
            payload.put("sessionDurationMs", sessionDurationMillis());
            payload.put("snapshotSeq", nextSnapshotSeq());
            payload.put("sessionSeq", currentSessionSeq());
            enqueue(new GameAlgoEvent(isBlank(contextId) ? "" : contextId, userId, previousSessionId, "session_end")
                    .eventId(UUID.randomUUID().toString()).payload(payload).isDebug(isDebug)
                    .timestamp(GameAlgoClient.isoTimestamp(endedAt))
                    .createdLocalAt(GameAlgoClient.localTimestamp(endedAt)).accountUserId(accountUserId));
        }
        sessionId = nextSessionId;
        sessionHasEnd = false;
        sessionSnapshotSeq = 0;
        allocateNextSessionSeq();
        ordinaryCounts.remove("pending:" + previousSessionId);
        diagnosticKeys.clear();
        diagnosticCount = 0;
        pendingMilestoneKeys.clear();
        contextId = null;
        eventQuota = null;
        sessionStartMillis = endedAt.getTime();
        sessionState.reset(currentForegroundMillis());
        sessionStateLastCheckpointMillis = 0L;
        hasPersistedQueue = true;
        persistPendingQueue();
        syncLifecycleSession();
        flushAsync();
    }

    private void allocateNextSessionSeq() {
        if (client != null && !isBlank(userId)) {
            sessionSeq = client.nextSessionSeq(userId);
        } else {
            sessionSeq = sessionSeqAllocated ? sessionSeq + 1 : Math.max(1, sessionSeq);
        }
        sessionSeqAllocated = true;
    }

    private int currentSessionSeq() {
        if (!sessionSeqAllocated && !isBlank(userId)) {
            allocateNextSessionSeq();
        }
        return Math.max(1, sessionSeq);
    }

    private int nextSnapshotSeq() {
        sessionSnapshotSeq += 1;
        if (lifecycleJournal != null) {
            sessionSnapshotSeq = lifecycleJournal.advanceSnapshotSeq(sessionId, sessionSnapshotSeq);
        }
        return sessionSnapshotSeq;
    }

    synchronized void setSessionIdleTimeoutMs(long timeoutMs) {
        this.sessionIdleTimeoutMs = timeoutMs > 0L ? timeoutMs : GameAlgoLifecycleJournal.DEFAULT_SESSION_IDLE_TIMEOUT_MS;
        if (lifecycleJournal != null) {
            lifecycleJournal.setIdleTimeoutMs(this.sessionIdleTimeoutMs);
        }
    }

    /** Pure memory read; neither session rotation nor tracking resets this clock. */
    public synchronized long getForegroundTimeMs() {
        return lifecycleJournal == null ? 0L : lifecycleJournal.getForegroundTimeMs();
    }

    /** Record the current business page name (prefer short, stable Chinese names) for session_end exit analysis. Call BEFORE showing ads. */
    public synchronized void setPage(String pageName) {
        if (sessionState.setPage(pageName, currentForegroundMillis(), null, false)) {
            syncSessionStateToLifecycle(true);
        }
    }

    /** Record the current business page name (prefer short, stable Chinese names) and standardized playerPhase for session_end exit analysis. Call BEFORE showing ads. */
    public synchronized void setPage(String pageName, String phase) {
        if (sessionState.setPage(pageName, currentForegroundMillis(), phase, true)) {
            syncSessionStateToLifecycle(true);
        }
    }

    /** Shallow-merge bounded flat scalar state (String/Number/Boolean; null deletes) into session_end customState. */
    public synchronized void setSessionState(Map<String, Object> patch) {
        if (sessionState.setSessionState(patch)) {
            syncSessionStateToLifecycle(true);
        }
    }

    /** Clear all customState keys for the current session. */
    public synchronized void clearSessionState() {
        clearSessionState(null);
    }

    /** Clear specified customState keys, or all keys when keys is null. */
    public synchronized void clearSessionState(Collection<String> keys) {
        if (sessionState.clearSessionState(keys)) {
            syncSessionStateToLifecycle(true);
        }
    }

    private long currentForegroundMillis() {
        if (lifecycleJournal != null) return lifecycleJournal.getForegroundTimeMs();
        return Math.max(0L, System.currentTimeMillis() - sessionStartMillis);
    }

    private void syncSessionStateToLifecycle(boolean allowPersist) {
        if (lifecycleJournal == null) return;
        long now = System.currentTimeMillis();
        boolean persistNow = false;
        if (allowPersist && !sessionHasEnd
                && (sessionStateLastCheckpointMillis == 0L
                || now - sessionStateLastCheckpointMillis >= SESSION_STATE_CHECKPOINT_THROTTLE_MS)) {
            persistNow = true;
            sessionStateLastCheckpointMillis = now;
        }
        lifecycleJournal.updateSessionState(
                sessionState.snapshot(currentForegroundMillis()),
                sessionState.getPageEnteredForegroundMs(),
                sessionState.hasCurrentPage(),
                persistNow
        );
    }

    public synchronized String currentSessionId() {
        return sessionId;
    }

    synchronized String currentUserId() {
        return userId;
    }

    synchronized String[] contextIdentifierIdentity() {
        if (isBlank(userId) || isBlank(contextId)) return null;
        return new String[] { userId, sessionId, contextId };
    }

    public synchronized void setContextId(String contextId) {
        bindSessionContext(sessionId, contextId);
    }

    public synchronized void bindSessionContext(String sessionId, String contextId) {
        if (isBlank(sessionId)) return;
        String resolved = isBlank(contextId) ? null : contextId.trim();
        if (this.sessionId.equals(sessionId)) this.contextId = resolved;
        if (resolved == null) return;
        mergeCustomCountBucket("pending:" + sessionId, "context:" + resolved);
        mergeOrdinaryCountBucket("pending:" + sessionId, "context:" + resolved);
        bindSession(retryBatch, sessionId, resolved);
        bindSession(queue, sessionId, resolved);
        if (lifecycleJournal != null) lifecycleJournal.bind(sessionId, resolved);
        syncLifecycleSession();
        importLifecycleEvents();
        rememberBoundMilestones(resolved);
        if (hasPersistedQueue) persistPendingQueue();
        List<GameAlgoEvent> pending = new ArrayList<>(retryBatch);
        pending.addAll(queue);
        for (GameAlgoEvent event : pending) {
            if ((sessionId.equals(event.getSessionId()) || lifecycleJournal != null) && "session_end".equals(event.getEventType())) {
                flushAsync();
                break;
            }
        }
    }

    public synchronized void setDebug(boolean isDebug) {
        this.isDebug = isDebug;
        syncLifecycleSession();
    }

    public synchronized boolean isDebug() {
        return isDebug;
    }

    public synchronized void setTimezone(String timezone) {
        this.timezone = isBlank(timezone) ? TimeZone.getDefault().getID() : timezone;
    }

    public synchronized void setAssignments(List<GameAlgoExperimentAssignment> assignments) {
        // Experiment assignments are captured in the SDK context log, not copied onto each event.
    }

    public synchronized void setEventQuota(GameAlgoEventQuotaConfig quota) {
        eventQuota = quota != null
                && "enforce".equals(quota.getMode())
                && quota.getOrdinaryEventLimit() >= 0
                ? quota
                : null;
    }

    public synchronized void markSessionStarted() {
        sessionStartMillis = System.currentTimeMillis();
        syncLifecycleSession();
    }

    synchronized void setLifecycleRegistration(AutoCloseable registration) { lifecycleRegistration = registration; }

    synchronized void enableLifecycle(boolean foreground) {
        if (lifecycleClosed || lifecycleJournal != null) return;
        lifecycleJournal = new GameAlgoLifecycleJournal(storage, persistenceKey == null ? null : persistenceKey + ":lifecycle", foreground, queueLimit);
        lifecycleJournal.setIdleTimeoutMs(sessionIdleTimeoutMs);
        syncLifecycleSession();
        importLifecycleEvents();
    }

    void observeLifecycle(boolean foreground, long nowMillis) {
        observeLifecycle(foreground, nowMillis, nowMillis);
    }

    void observeLifecycle(boolean foreground, long nowMillis, long monotonicNowMillis) {
        boolean shouldRefreshConfig = false;
        synchronized (this) {
            if (lifecycleClosed || lifecycleJournal == null) return;
            if (foreground || !lifecycleJournal.isActivatedFor(sessionId, contextId)) {
                syncLifecycleSession();
            }
            boolean idleExpired = lifecycleJournal.observe(foreground, nowMillis, monotonicNowMillis);
            importLifecycleEvents();
            if (!foreground) {
                flushAsync();
            } else if (idleExpired) {
                rotateSessionInternal(UUID.randomUUID().toString(), true);
                shouldRefreshConfig = true;
            }
        }
        if (shouldRefreshConfig && client != null) {
            client.refreshConfigAfterSessionRotationAsync();
        }
    }

    synchronized void checkpointLifecycle(long nowMillis) {
        if (lifecycleClosed || lifecycleJournal == null) return;
        if (!lifecycleJournal.isActivatedFor(sessionId, contextId)) {
            syncLifecycleSession();
        }
        lifecycleJournal.checkpoint(nowMillis);
        importLifecycleEvents();
    }

    synchronized void sampleSessionDuration(boolean foreground, long nowMillis) {
        if (!lifecycleClosed && lifecycleJournal != null) lifecycleJournal.sample(foreground, nowMillis);
    }

    private long sessionDurationMillis() {
        return lifecycleJournal == null ? 0L : lifecycleJournal.duration(sessionId);
    }

    synchronized void retainLifecycleConfig(String sessionId, String body) {
        if (lifecycleJournal != null) lifecycleJournal.retainConfig(sessionId, body);
    }

    private void syncLifecycleSession() {
        if (lifecycleJournal == null || isBlank(userId)) return;
        Date start = new Date(sessionStartMillis);
        GameAlgoEvent template = new GameAlgoEvent(isBlank(contextId) ? "" : contextId, userId, sessionId, "session_end")
                .eventId(UUID.randomUUID().toString()).isDebug(isDebug).accountUserId(accountUserId)
                .timestamp(GameAlgoClient.isoTimestamp(start)).createdLocalAt(GameAlgoClient.localTimestamp(start));
        List<GameAlgoEvent> pending = new ArrayList<>(retryBatch);
        pending.addAll(inflightBatch);
        pending.addAll(queue);
        lifecycleJournal.activate(template, sessionStartMillis, sessionHasEnd, pending, currentSessionSeq());
        lifecycleJournal.updateSessionState(
                sessionState.snapshot(currentForegroundMillis()),
                sessionState.getPageEnteredForegroundMs(),
                sessionState.hasCurrentPage(),
                false
        );
        if (lifecycleJournal.isDurable() && storage != null && persistenceKey != null) {
            try { storage.removeItem(persistenceKey); } catch (GameAlgoException ignored) { /* Retrying legacy rows is idempotent. */ }
        }
    }

    private void importLifecycleEvents() {
        if (lifecycleJournal == null) return;
        Set<String> known = new HashSet<>();
        for (GameAlgoEvent event : retryBatch) known.add(event.getEventId());
        for (GameAlgoEvent event : inflightBatch) known.add(event.getEventId());
        for (GameAlgoEvent event : queue) known.add(event.getEventId());
        for (GameAlgoEvent event : lifecycleJournal.pending()) if (known.add(event.getEventId())) queue.add(event);
        sessionHasEnd |= lifecycleJournal.hasEnd(sessionId);
        if (!queue.isEmpty()) ensureScheduler();
    }

    public boolean track(String eventType) {
        return track(eventType, new LinkedHashMap<String, Object>());
    }

    public boolean track(String eventType, Map<String, Object> payload) {
        return trackInternal(eventType, payload, null);
    }

    /** Admit only while the collector still owns the current SDK identity. */
    public synchronized boolean trackForIdentity(
            String expectedUserId,
            String expectedSessionId,
            String eventType,
            Map<String, Object> payload) {
        return trackForIdentity(expectedUserId, expectedSessionId, eventType, payload, null);
    }

    /** Admit only while the collector still owns the current SDK identity, preserving event timestamp when valid. */
    public synchronized boolean trackForIdentity(
            String expectedUserId,
            String expectedSessionId,
            String eventType,
            Map<String, Object> payload,
            String occurredAt) {
        if (!java.util.Objects.equals(userId, expectedUserId)
                || !java.util.Objects.equals(sessionId, expectedSessionId)) {
            return false;
        }
        return trackInternal(eventType, payload, occurredAt);
    }

    private boolean trackInternal(String eventType, Map<String, Object> payload) {
        return trackInternal(eventType, payload, null);
    }

    private boolean trackInternal(String eventType, Map<String, Object> payload, String occurredAt) {
        Date parsedOccurredAt = isBlank(occurredAt) ? null : parseIsoTimestamp(occurredAt);
        Date eventDate = parsedOccurredAt != null ? parsedOccurredAt : new Date();
        String eventTimestamp = parsedOccurredAt != null ? occurredAt.trim() : GameAlgoClient.isoTimestamp(eventDate);
        Map<String, Object> normalizedPayload = normalizePayload(payload, eventType);
        String resolvedUserId;
        String resolvedSessionId;
        String resolvedContextId;
        boolean resolvedIsDebug;
        String resolvedAccountUserId;
        MilestoneDecision milestone = null;
        synchronized (this) {
            if (isBlank(userId)) {
                return false;
            }
            resolvedUserId = userId;
            resolvedSessionId = sessionId;
            resolvedContextId = isBlank(contextId) ? "" : contextId;
            resolvedIsDebug = isDebug;
            resolvedAccountUserId = accountUserId;
            if ("milestone".equals(eventType)) {
                milestone = prepareMilestone(
                        resolvedUserId,
                        resolvedContextId,
                        resolvedIsDebug,
                        normalizedPayload,
                        eventDate
                );
                if (milestone.duplicate) return false;
            }
            String quotaContextId = isBlank(resolvedContextId) ? null : resolvedContextId;
            if (!consumeOrdinaryEventQuota(eventType, quotaContextId, resolvedSessionId, false)
                    || !consumeCustomEventQuota(eventType, quotaContextId, resolvedSessionId)) {
                return false;
            }
            consumeOrdinaryEventQuota(eventType, quotaContextId, resolvedSessionId, true);
            if (milestone != null && milestone.key != null) rememberMilestone(milestone.key, milestone.durable);
            if (resolvedSessionId.equals(sessionId) && sessionState.recordStandardEvent(eventType, normalizedPayload)) {
                syncSessionStateToLifecycle(false);
            }
        }

        GameAlgoEvent event = new GameAlgoEvent(resolvedContextId, resolvedUserId, resolvedSessionId, eventType)
                .eventId(UUID.randomUUID().toString())
                .payload(normalizedPayload)
                .isDebug(resolvedIsDebug)
                .timestamp(eventTimestamp)
                .createdLocalAt(GameAlgoClient.localTimestamp(eventDate))
                .accountUserId(resolvedAccountUserId);
        enqueue(event);
        return true;
    }

    private MilestoneDecision prepareMilestone(
            String resolvedUserId,
            String resolvedContextId,
            boolean resolvedIsDebug,
            Map<String, Object> payload,
            Date eventDate) {
        payload.remove("elapsedSinceRegistrationMs");
        Date registeredAt = parseIsoTimestamp(userCreatedAt);
        if (registeredAt != null) {
            payload.put("elapsedSinceRegistrationMs", Math.max(0L, eventDate.getTime() - registeredAt.getTime()));
        }

        String milestoneType = cleanPayloadString(payload.get("milestoneType"));
        String milestonePoint = cleanPayloadString(payload.get("milestonePoint"));
        if (milestoneType == null || milestonePoint == null) {
            return new MilestoneDecision(false, null, false);
        }
        boolean durable = !isBlank(resolvedContextId);
        String key = milestoneKey(resolvedUserId, resolvedIsDebug, milestoneType, milestonePoint);
        boolean duplicate = durable ? reachedMilestoneKeys.contains(key) : pendingMilestoneKeys.contains(key);
        return new MilestoneDecision(duplicate, key, durable);
    }

    private void rememberMilestone(String key, boolean durable) {
        if (!durable) {
            pendingMilestoneKeys.add(key);
            return;
        }
        if (reachedMilestoneKeys.add(key)) persistReachedMilestones();
    }

    private void rememberBoundMilestones(String resolvedContextId) {
        boolean changed = false;
        List<GameAlgoEvent> events = new ArrayList<>(retryBatch.size() + queue.size());
        events.addAll(retryBatch);
        events.addAll(queue);
        for (GameAlgoEvent event : events) {
            if (!resolvedContextId.equals(event.getContextId()) || !"milestone".equals(event.getEventType())) continue;
            String milestoneType = cleanPayloadString(event.getPayload().get("milestoneType"));
            String milestonePoint = cleanPayloadString(event.getPayload().get("milestonePoint"));
            if (milestoneType == null || milestonePoint == null) continue;
            String key = milestoneKey(
                    event.getUserId(),
                    Boolean.TRUE.equals(event.getIsDebug()),
                    milestoneType,
                    milestonePoint
            );
            if (reachedMilestoneKeys.add(key)) changed = true;
        }
        if (changed) persistReachedMilestones();
    }

    private static String milestoneKey(
            String resolvedUserId,
            boolean resolvedIsDebug,
            String milestoneType,
            String milestonePoint) {
        String[] parts = {
                resolvedIsDebug ? "debug" : "live",
                resolvedUserId,
                milestoneType,
                milestonePoint,
        };
        StringBuilder key = new StringBuilder();
        for (String part : parts) key.append(part.length()).append(':').append(part);
        return key.toString();
    }

    private static String cleanPayloadString(Object value) {
        if (!(value instanceof String)) return null;
        String normalized = ((String) value).trim();
        return normalized.length() == 0 ? null : normalized;
    }

    private static Date parseIsoTimestamp(String value) {
        if (isBlank(value)) return null;
        for (String pattern : Arrays.asList("yyyy-MM-dd'T'HH:mm:ss.SSSX", "yyyy-MM-dd'T'HH:mm:ssX")) {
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

    private boolean consumeCustomEventQuota(String eventType, String resolvedContextId, String resolvedSessionId) {
        if (STANDARD_EVENT_TYPES.contains(eventType)) return true;
        String bucketKey = resolvedContextId == null ? "pending:" + resolvedSessionId : "context:" + resolvedContextId;
        CustomCountBucket bucket = customCounts.get(bucketKey);
        if (bucket == null) bucket = new CustomCountBucket();
        int current = bucket.byType.containsKey(eventType) ? bucket.byType.get(eventType) : 0;
        String scope = null;
        int limit = 0;
        if (!bucket.byType.containsKey(eventType) && bucket.byType.size() >= 100) {
            scope = "distinct_event_types";
            limit = 100;
        } else if (current >= 1000) {
            scope = "context_event_type";
            limit = 1000;
        } else if (bucket.total >= 5000) {
            scope = "context_total";
            limit = 5000;
        }
        if (scope != null) {
            int observed = "context_total".equals(scope)
                    ? bucket.total + 1
                    : "distinct_event_types".equals(scope) ? bucket.byType.size() + 1 : current + 1;
            reportQuotaDiagnostic(eventType, resolvedSessionId, resolvedContextId, scope, limit,
                    observed);
            return false;
        }
        bucket.total += 1;
        bucket.byType.put(eventType, current + 1);
        customCounts.put(bucketKey, bucket);
        return true;
    }

    private void mergeCustomCountBucket(String from, String to) {
        CustomCountBucket pending = customCounts.remove(from);
        if (pending == null) return;
        CustomCountBucket target = customCounts.get(to);
        if (target == null) target = new CustomCountBucket();
        target.total += pending.total;
        for (Map.Entry<String, Integer> entry : pending.byType.entrySet()) {
            Integer current = target.byType.get(entry.getKey());
            target.byType.put(entry.getKey(), (current == null ? 0 : current) + entry.getValue());
        }
        customCounts.put(to, target);
    }

    private boolean consumeOrdinaryEventQuota(String eventType, String resolvedContextId, String resolvedSessionId,
                                              boolean consume) {
        GameAlgoEventQuotaConfig quota = eventQuota;
        if ("purchase".equals(eventType) || "ad_view".equals(eventType)
                || (quota != null && quota.getExemptEventTypes().contains(eventType))) {
            return true;
        }
        String bucketKey = resolvedContextId == null ? "pending:" + resolvedSessionId : "context:" + resolvedContextId;
        Integer stored = ordinaryCounts.get(bucketKey);
        int current = stored == null ? 0 : stored;
        if (quota != null && current >= quota.getOrdinaryEventLimit()) {
            reportContextQuotaDiagnostic(eventType, resolvedSessionId, resolvedContextId, quota, current + 1);
            return false;
        }
        if (consume) ordinaryCounts.put(bucketKey, current + 1);
        return true;
    }

    private void mergeOrdinaryCountBucket(String from, String to) {
        Integer pending = ordinaryCounts.remove(from);
        if (pending == null) return;
        Integer current = ordinaryCounts.get(to);
        ordinaryCounts.put(to, (current == null ? 0 : current) + pending);
    }

    private void reportContextQuotaDiagnostic(String eventType, String resolvedSessionId, String resolvedContextId,
                                              GameAlgoEventQuotaConfig quota, int observed) {
        String key = (resolvedContextId == null ? "pending:" + resolvedSessionId : resolvedContextId)
                + "\u0000context_event_quota";
        if (diagnosticKeys.contains(key) || diagnosticCount >= 10) return;
        diagnosticKeys.add(key);
        diagnosticCount += 1;
        String safeEventType = eventType == null ? "" : eventType.replace(';', '_').replace('\n', '_').replace('\r', '_');
        if (safeEventType.length() > 96) safeEventType = safeEventType.substring(0, 96);
        client.reportEventGuardDiagnostic(
                userId, resolvedSessionId, resolvedContextId, isDebug,
                "context_event_quota_exceeded",
                "eventType=" + safeEventType + ";scope=context_total;limit=" + quota.getOrdinaryEventLimit()
                        + ";observed=" + observed + ";policyVersion=" + quota.getPolicyVersion()
                        + ";quotaDate=" + quota.getQuotaDate() + ";dropped=1");
    }

    private void reportQuotaDiagnostic(String eventType, String resolvedSessionId, String resolvedContextId,
                                       String scope, int limit, int observed) {
        String key = resolvedSessionId + "\u0000" + eventType + "\u0000" + scope;
        if (diagnosticKeys.contains(key) || diagnosticCount >= 10) return;
        diagnosticKeys.add(key);
        diagnosticCount += 1;
        String safeEventType = eventType == null ? "" : eventType.replace(';', '_').replace('\n', '_').replace('\r', '_');
        if (safeEventType.length() > 96) safeEventType = safeEventType.substring(0, 96);
        client.reportEventGuardDiagnostic(
                userId, resolvedSessionId, resolvedContextId, isDebug,
                "custom_event_quota_exceeded",
                "eventType=" + safeEventType + ";scope=" + scope + ";limit=" + limit + ";observed=" + observed + ";dropped=1");
    }

    public boolean trackEvent(String type) {
        return trackEvent(type, new LinkedHashMap<String, Object>());
    }

    public boolean trackEvent(String type, Map<String, Object> payload) {
        String eventType = type != null && type.startsWith("_") ? type : "_" + type;
        return trackInternal(eventType, payload);
    }

    public boolean trackSessionEnd() {
        return trackSessionEnd(new LinkedHashMap<String, Object>());
    }

    public boolean trackSessionEnd(Map<String, Object> payload) {
        Map<String, Object> explicit = copyPayload(payload);
        Map<String, Object> merged;
        synchronized (this) {
            if (isBlank(userId)) {
                return false;
            }
            merged = sessionState.snapshot(currentForegroundMillis());
            merged.putAll(explicit);
            if (sessionStartMillis > 0L) {
                merged.put("sessionDurationMs", sessionDurationMillis());
            }
            merged.put("snapshotSeq", nextSnapshotSeq());
            merged.put("sessionSeq", currentSessionSeq());
        }
        return track("session_end", merged);
    }

    public boolean trackLevelStart(Map<String, Object> payload) {
        return track("level_start", payload);
    }

    public boolean trackLevelEnd(Map<String, Object> payload) {
        return track("level_end", payload);
    }

    public boolean trackMilestone(String milestoneType, String milestonePoint) {
        return trackMilestone(milestoneType, milestonePoint, new LinkedHashMap<String, Object>());
    }

    public boolean trackMilestone(String milestoneType, String milestonePoint, Map<String, Object> payload) {
        Map<String, Object> merged = copyPayload(payload);
        merged.put("milestoneType", milestoneType);
        merged.put("milestonePoint", milestonePoint);
        return track("milestone", merged);
    }

    public boolean trackAdPlacement(String adPlacementId, double revenue) {
        return trackAdPlacement(adPlacementId, revenue, null, null);
    }

    public boolean trackAdPlacement(String adPlacementId, double revenue, String network) {
        return trackAdPlacement(adPlacementId, revenue, network, null);
    }

    /** Static placement fields are supplied by the server's registered definition. */
    public boolean trackAdPlacement(String adPlacementId, double revenue, String network, Map<String, Object> payload) {
        if (!Double.isFinite(revenue)) {
            return false;
        }
        Map<String, Object> merged = copyPayload(payload);
        boolean validId = adPlacementId != null && adPlacementId.matches("^gap_[a-f0-9]{32}$");
        if (validId) {
            merged.remove("placement");
            merged.remove("adType");
            merged.remove("currency");
            merged.put("adPlacementId", adPlacementId);
        } else {
            String rawId = adPlacementId == null ? "" : adPlacementId.trim();
            if (rawId.length() > 128) {
                rawId = rawId.substring(0, 128);
            }
            merged.remove("adPlacementId");
            merged.put("adPlacementUnregistered", Boolean.TRUE);
            if (!rawId.isEmpty()) {
                merged.put("invalidAdPlacementId", rawId);
            }
            Object existingPlacement = merged.get("placement");
            if (!(existingPlacement instanceof String) || isBlank((String) existingPlacement)) {
                merged.put("placement", rawId.isEmpty() ? "未登记广告位" : rawId);
            }
            Object existingAdType = merged.get("adType");
            if (!(existingAdType instanceof String) || isBlank((String) existingAdType)) {
                merged.put("adType", "unknown");
            }
        }
        merged.put("revenue", revenue);
        if (!isBlank(network)) {
            merged.put("network", network);
        }
        return track("ad_view", merged);
    }

    public boolean trackPurchase(String productId, Double revenue, String currency, Map<String, Object> payload) {
        Map<String, Object> merged = copyPayload(payload);
        if (!isBlank(productId)) {
            merged.put("productId", productId);
        }
        if (revenue != null) {
            merged.put("revenue", revenue);
        }
        if (!isBlank(currency)) {
            merged.put("currency", currency);
        }
        return track("purchase", merged);
    }

    public void flush() throws GameAlgoException {
        Map<String, String> recovery = null;
        synchronized (this) {
            while (flushing) {
                if (flushingThread == Thread.currentThread()) return;
                try {
                    wait();
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                    return;
                }
            }
            flushing = true;
            flushingThread = Thread.currentThread();
            importLifecycleEvents();
            if (lifecycleJournal != null) {
                boolean bound = false;
                for (GameAlgoEvent event : queue) bound |= !isBlank(event.getContextId());
                for (GameAlgoEvent event : retryBatch) bound |= !isBlank(event.getContextId());
                if (!bound) recovery = lifecycleJournal.unboundConfigs();
            }
        }

        try {
            if (recovery != null) client.recoverLifecycleContexts(recovery);
            while (true) {
                List<GameAlgoEvent> batch;
                synchronized (this) {
                    if (retryBatch.isEmpty() && queue.isEmpty()) {
                        return;
                    }
                    List<GameAlgoEvent> pending = new ArrayList<>(retryBatch.size() + queue.size());
                    pending.addAll(retryBatch);
                    pending.addAll(queue);
                    batch = new ArrayList<>();
                    List<GameAlgoEvent> held = new ArrayList<>();
                    for (GameAlgoEvent event : pending) {
                        if (!isBlank(event.getContextId()) && batch.size() < maxBatchSize) batch.add(event);
                        else held.add(event);
                    }
                    if (batch.isEmpty()) return;
                    retryBatch.clear();
                    queue.clear();
                    queue.addAll(held);
                    inflightBatch.clear();
                    inflightBatch.addAll(batch);
                }

                try {
                    client.uploadEvents(batch);
                    synchronized (this) {
                        if (lifecycleJournal != null) lifecycleJournal.acknowledge(batch);
                        inflightBatch.clear();
                        consecutiveFailures = 0;
                        nextAutoFlushMillis = 0L;
                        if (hasPersistedQueue) persistPendingQueue();
                    }
                } catch (GameAlgoException error) {
                    synchronized (this) {
                        inflightBatch.clear();
                        if (isPermanentBatchError(error)) {
                            if (lifecycleJournal != null) lifecycleJournal.acknowledge(batch);
                            if (hasPersistedQueue) persistPendingQueue();
                        } else {
                            retryBatch.addAll(0, batch);
                            enforceQueueLimit();
                            consecutiveFailures += 1;
                            nextAutoFlushMillis = System.currentTimeMillis() + retryDelayMillis(consecutiveFailures);
                            if (hasPersistedQueue || consecutiveFailures >= 3) {
                                hasPersistedQueue = true;
                                persistPendingQueue();
                            }
                        }
                    }
                    throw error;
                }
            }
        } finally {
            synchronized (this) {
                flushing = false;
                flushingThread = null;
                notifyAll();
                if (hasPersistedQueue && retryBatch.isEmpty() && queue.isEmpty()) {
                    clearPersistedQueue();
                }
            }
        }
    }

    public void flushAsync() {
        ensureScheduler();
        scheduler.execute(() -> {
            try {
                flush();
            } catch (GameAlgoException ignored) {
                // Keep the failed batch for the next flush.
            }
        });
    }

    @Override
    public synchronized void close() {
        lifecycleClosed = true;
        if (lifecycleRegistration != null) {
            try { lifecycleRegistration.close(); } catch (Exception ignored) { /* Already detached. */ }
            lifecycleRegistration = null;
        }
        if (scheduler != null) {
            scheduler.shutdownNow();
            scheduler = null;
        }
    }

    private void enqueue(GameAlgoEvent event) {
        boolean shouldFlush;
        synchronized (this) {
            queue.add(event);
            if ("session_end".equals(event.getEventType()) && sessionId.equals(event.getSessionId())) sessionHasEnd = true;
            if (lifecycleJournal != null) lifecycleJournal.record(event);
            enforceQueueLimit();
            ensureScheduler();
            shouldFlush = queue.size() >= maxBatchSize && System.currentTimeMillis() >= nextAutoFlushMillis;
        }
        if (shouldFlush) {
            flushAsync();
        }
    }

    private void enforceQueueLimit() {
        int overflow = retryBatch.size() + queue.size() - queueLimit;
        if (overflow <= 0) return;
        if (queue.size() >= overflow) {
            queue.subList(0, overflow).clear();
            return;
        }
        int remaining = overflow - queue.size();
        queue.clear();
        retryBatch.subList(0, Math.min(remaining, retryBatch.size())).clear();
    }

    private static boolean isPermanentBatchError(GameAlgoException error) {
        Integer status = error.getStatusCode();
        return status != null && (status == 400 || status == 413 || status == 422);
    }

    private static long retryDelayMillis(int failures) {
        int exponent = Math.min(Math.max(failures - 1, 0), 6);
        return Math.min(60_000L, 1_000L << exponent);
    }

    private synchronized void bindSession(List<GameAlgoEvent> events, String sessionId, String contextId) {
        for (int index = 0; index < events.size(); index += 1) {
            GameAlgoEvent event = events.get(index);
            if (isBlank(event.getContextId()) && sessionId.equals(event.getSessionId())) {
                events.set(index, event.withContextId(contextId));
            }
        }
    }

    private void rebindPersistenceScope(String nextUserId) {
        if (storage == null || isBlank(persistenceKeyPrefix) || isBlank(nextUserId)) return;
        String nextKey = persistenceKeyPrefix + nextUserId.trim();
        if (nextKey.equals(persistenceKey)) return;
        String previousKey = persistenceKey;
        if (lifecycleJournal != null) {
            importLifecycleEvents();
        }
        persistenceKey = nextKey;
        milestonePersistenceKey = nextKey + ":milestones";
        reachedMilestoneKeys.clear();
        pendingMilestoneKeys.clear();
        restorePersistedMilestones();
        restorePersistedQueue();

        boolean migrated = true;
        if (lifecycleJournal != null) {
            List<GameAlgoEvent> pending = new ArrayList<>(retryBatch);
            pending.addAll(inflightBatch);
            pending.addAll(queue);
            lifecycleJournal.mergePending(pending);
            migrated = lifecycleJournal.rebindKey(persistenceKey + ":lifecycle");
            importLifecycleEvents();
        } else if (hasPersistedQueue || !retryBatch.isEmpty() || !inflightBatch.isEmpty() || !queue.isEmpty()) {
            hasPersistedQueue = true;
            migrated = persistPendingQueueInternal();
        }
        if (migrated && !isBlank(previousKey)) {
            try {
                storage.removeItem(previousKey);
            } catch (GameAlgoException ignored) {
                // Retrying legacy rows is idempotent.
            }
        }
    }

    private void restorePersistedQueue() {
        if (storage == null || isBlank(persistenceKey)) return;
        try {
            String raw = storage.getItem(persistenceKey);
            if (isBlank(raw)) return;
            Set<String> known = new HashSet<>();
            for (GameAlgoEvent event : retryBatch) known.add(event.getEventId());
            for (GameAlgoEvent event : inflightBatch) known.add(event.getEventId());
            for (GameAlgoEvent event : queue) known.add(event.getEventId());
            for (String line : raw.split("\\r?\\n")) {
                if (isBlank(line)) continue;
                GameAlgoEvent event = GameAlgoEvent.fromJson(GameAlgoJson.asObject(GameAlgoJson.parse(line), "event"));
                if (known.add(event.getEventId())) {
                    retryBatch.add(event);
                }
            }
            hasPersistedQueue = !retryBatch.isEmpty();
        } catch (GameAlgoException ignored) {
            // A malformed or unavailable persistence file must not block SDK startup.
        }
    }

    private void restorePersistedMilestones() {
        if (storage == null || isBlank(milestonePersistenceKey)) return;
        try {
            String raw = storage.getItem(milestonePersistenceKey);
            if (isBlank(raw)) return;
            for (Object value : GameAlgoJson.asArray(GameAlgoJson.parse(raw), "milestones")) {
                if (value instanceof String && !isBlank((String) value)) {
                    reachedMilestoneKeys.add((String) value);
                }
            }
        } catch (GameAlgoException ignored) {
            try {
                storage.removeItem(milestonePersistenceKey);
            } catch (GameAlgoException ignoredCleanup) {
                // A malformed optional cache must not block SDK startup.
            }
        }
    }

    private synchronized void persistReachedMilestones() {
        if (storage == null || isBlank(milestonePersistenceKey)) return;
        List<String> keys = new ArrayList<>(reachedMilestoneKeys);
        Collections.sort(keys);
        try {
            storage.setItem(milestonePersistenceKey, GameAlgoJson.stringify(keys));
        } catch (GameAlgoException ignored) {
            // Milestone deduplication remains active in memory when persistence is unavailable.
        }
    }

    private synchronized void persistPendingQueue() {
        persistPendingQueueInternal();
    }

    private synchronized boolean persistPendingQueueInternal() {
        if (lifecycleJournal != null) {
            List<GameAlgoEvent> pending = new ArrayList<>(retryBatch);
            pending.addAll(inflightBatch);
            pending.addAll(queue);
            lifecycleJournal.mergePending(pending);
            return lifecycleJournal.isDurable();
        }
        if (storage == null || isBlank(persistenceKey)) return false;
        List<GameAlgoEvent> pending = new ArrayList<>(retryBatch.size() + queue.size());
        pending.addAll(retryBatch);
        pending.addAll(inflightBatch);
        pending.addAll(queue);
        if (pending.isEmpty()) {
            clearPersistedQueue();
            return true;
        }
        List<String> lines = new ArrayList<>(pending.size());
        Date now = new Date();
        for (GameAlgoEvent event : pending) {
            try {
                lines.add(GameAlgoJson.stringify(event.toJson(
                        GameAlgoClient.isoTimestamp(now),
                        GameAlgoClient.localTimestamp(now)
                )));
            } catch (GameAlgoException ignored) {
                // Skip only the malformed record; preserve the rest of the queue.
            }
        }
        try {
            storage.setItem(persistenceKey, String.join("\n", lines));
            return true;
        } catch (GameAlgoException ignored) {
            // Persistence is a fallback and must not replace the transport error.
            return false;
        }
    }

    private synchronized void clearPersistedQueue() {
        if (lifecycleJournal != null) return; // Keep the unfinished-session marker after ACK.
        if (storage != null && !isBlank(persistenceKey)) {
            try {
                storage.removeItem(persistenceKey);
            } catch (GameAlgoException ignored) {
                // The next successful flush will retry cleanup.
            }
        }
        hasPersistedQueue = false;
    }

    private synchronized void ensureScheduler() {
        if (scheduler != null) {
            return;
        }
        scheduler = Executors.newSingleThreadScheduledExecutor(runnable -> {
            Thread thread = new Thread(runnable, "GameAlgoEventTracker");
            thread.setDaemon(true);
            return thread;
        });
        if (flushIntervalMillis > 0) {
            scheduler.scheduleWithFixedDelay(() -> {
                synchronized (this) {
                    if (System.currentTimeMillis() < nextAutoFlushMillis) return;
                }
                try {
                    flush();
                } catch (GameAlgoException ignored) {
                    // Keep the failed batch for the next flush.
                }
            }, flushIntervalMillis, flushIntervalMillis, TimeUnit.MILLISECONDS);
        }
    }

    private static Map<String, Object> copyPayload(Map<String, Object> payload) {
        return payload == null ? new LinkedHashMap<String, Object>() : new LinkedHashMap<>(payload);
    }

    private static Map<String, Object> normalizePayload(Map<String, Object> payload, String eventType) {
        Map<String, Object> normalized = new LinkedHashMap<>();
        Map<String, Object> source = copyPayload(payload);
        boolean isSessionEnd = "session_end".equals(eventType);
        for (Map.Entry<String, Object> entry : source.entrySet()) {
            String key = entry.getKey();
            if (isBlank(key)) {
                continue;
            }
            Object value = entry.getValue();
            if (isSessionEnd) {
                Object structured = GameAlgoSessionState.sanitizeStructuredSessionEndField(key, value);
                if (structured != null) {
                    normalized.put(key, structured);
                    continue;
                }
            }
            Object normalizedValue = payloadValue(value);
            if (normalizedValue != null || value == null) {
                normalized.put(key, normalizedValue);
            }
        }
        return normalized;
    }

    private static Object payloadValue(Object value) {
        if (value == null || value instanceof String || value instanceof Boolean) {
            return value;
        }
        if (value instanceof Number) {
            return isFiniteNumber((Number) value) ? value : null;
        }
        try {
            return GameAlgoJson.stringify(value);
        } catch (GameAlgoException ignored) {
            return null;
        }
    }

    private static boolean isFiniteNumber(Number value) {
        double doubleValue = value.doubleValue();
        return !Double.isNaN(doubleValue) && !Double.isInfinite(doubleValue);
    }

    private static boolean isBlank(String value) {
        return value == null || value.length() == 0;
    }

}
