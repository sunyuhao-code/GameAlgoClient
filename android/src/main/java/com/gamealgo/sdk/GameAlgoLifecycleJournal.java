package com.gamealgo.sdk;

import java.util.ArrayList;
import java.util.Date;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;

/** Incremental durable records share a small unfinished-session marker. */
final class GameAlgoLifecycleJournal {
    static final long FIRST_HEARTBEAT_SNAPSHOT_MS = 30_000L;
    static final long HEARTBEAT_SNAPSHOT_INTERVAL_MS = 60_000L;
    static final long DEFAULT_SESSION_IDLE_TIMEOUT_MS = 30L * 60L * 1000L;

    private final GameAlgoCacheStorage storage;
    private String key;
    private final int queueLimit;
    private final Map<String, GameAlgoEvent> events = new LinkedHashMap<>();
    private final Map<String, String> configRequests = new LinkedHashMap<>();
    private Map<String, Object> session;
    private boolean active;
    private boolean foreground;
    private boolean durable;
    private long sampleAt;
    private boolean sampleForeground;
    private long foregroundTimeMs;
    private long sessionForegroundStartMs;
    private long lastHeartbeatSnapshotDurationMs = -1L;
    private long pageEnteredForegroundMs;
    private boolean hasTrackedPage;
    private String activatedContextId;
    private long idleTimeoutMs = DEFAULT_SESSION_IDLE_TIMEOUT_MS;
    private long backgroundEnteredMonotonicMs = -1L;
    private final java.util.Set<String> dirtyEvents = new java.util.LinkedHashSet<>();
    private final java.util.Set<String> removedEvents = new java.util.LinkedHashSet<>();
    private boolean configsDirty;
    private boolean journalReady = true;
    private long sequence;
    private int operations;
    private long formattedAt = Long.MIN_VALUE;
    private long lastPersistedDurationMs = Long.MIN_VALUE;
    private long lastPersistedLastSeenMs = Long.MIN_VALUE;
    private boolean sessionStateDirty;

    GameAlgoLifecycleJournal(GameAlgoCacheStorage storage, String key, boolean foreground, int queueLimit) {
        this.storage = storage;
        this.key = key;
        this.queueLimit = queueLimit;
        this.foreground = foreground;
        if (storage == null || key == null) return;
        try {
            String raw = storage.getItem(key);
            if (raw != null) restore(GameAlgoJson.asObject(GameAlgoJson.parse(raw), "lifecycle journal"), false);
            if (storage instanceof GameAlgoJournalStorage) {
                for (String record : ((GameAlgoJournalStorage) storage).readJournalRecords(key)) {
                    Map<String,Object> value = GameAlgoJson.asObject(GameAlgoJson.parse(record), "journal record");
                    if (((Number) value.get("journalSequence")).longValue() > sequence) { restore(value, true); operations++; }
                }
            }
        } catch (GameAlgoException | RuntimeException ignored) { journalReady = false; }
    }

    private void restore(Map<String,Object> value, boolean incremental) throws GameAlgoException {
        Object saved = value.get(incremental ? "put" : "events");
        if (saved instanceof List) for (Object row : (List<?>) saved) {
            GameAlgoEvent event = GameAlgoEvent.fromJson(GameAlgoJson.asObject(row, "event"));
            events.put(event.getEventId(), event);
        }
        Object removed = value.get("remove");
        if (removed instanceof List) for (Object id : (List<?>) removed) events.remove(id);
        if (value.get("session") instanceof Map) session = GameAlgoJson.asObject(value.get("session"), "session");
        if (value.get("configRequests") instanceof Map) {
            configRequests.clear();
            for (Map.Entry<String,Object> entry : GameAlgoJson.asObject(value.get("configRequests"), "config requests").entrySet()) {
                if (entry.getValue() instanceof String) configRequests.put(entry.getKey(), (String) entry.getValue());
            }
        }
        if (value.get("journalSequence") instanceof Number) sequence = ((Number)value.get("journalSequence")).longValue();
    }

    synchronized boolean rebindKey(String nextKey) {
        if (storage == null || blank(nextKey) || nextKey.equals(key)) return durable || key == null;
        String previousKey = key;
        Map<String, GameAlgoEvent> currentEvents = new LinkedHashMap<>(events);
        Map<String, String> currentConfigs = new LinkedHashMap<>(configRequests);
        Map<String, Object> currentSession = session;
        long previousSequence = sequence;

        events.clear();
        configRequests.clear();
        session = null;
        sequence = 0L;
        operations = 0;
        boolean loadedTarget = true;
        try {
            String raw = storage.getItem(nextKey);
            if (raw != null) restore(GameAlgoJson.asObject(GameAlgoJson.parse(raw), "lifecycle journal"), false);
            if (storage instanceof GameAlgoJournalStorage) {
                for (String record : ((GameAlgoJournalStorage) storage).readJournalRecords(nextKey)) {
                    Map<String, Object> value = GameAlgoJson.asObject(GameAlgoJson.parse(record), "journal record");
                    if (((Number) value.get("journalSequence")).longValue() > sequence) {
                        restore(value, true);
                        operations++;
                    }
                }
            }
        } catch (GameAlgoException | RuntimeException ignored) {
            loadedTarget = false;
        }

        if (!active && session != null && Boolean.TRUE.equals(session.get("open"))) {
            GameAlgoEvent recovered = end("process_restart", number("lastSeenMs"), true);
            if (recovered != null) events.put(recovered.getEventId(), recovered);
        }
        events.putAll(currentEvents);
        configRequests.putAll(currentConfigs);
        if (currentSession != null) {
            session = currentSession;
        }
        sequence = Math.max(sequence, previousSequence) + 1L;
        key = nextKey;
        journalReady = loadedTarget;
        dirtyEvents.clear();
        dirtyEvents.addAll(events.keySet());
        removedEvents.clear();
        configsDirty = true;

        durable = false;
        if (journalReady) {
            try {
                if (storage instanceof GameAlgoJournalStorage) {
                    ((GameAlgoJournalStorage) storage).compactJournal(nextKey, GameAlgoJson.stringify(snapshot()));
                } else {
                    storage.setItem(nextKey, GameAlgoJson.stringify(snapshot()));
                }
                operations = 0;
                dirtyEvents.clear();
                removedEvents.clear();
                configsDirty = false;
                durable = true;
            } catch (GameAlgoException ignored) {
                // Keep previousKey intact until nextKey commits durably.
            }
        }
        if (durable && !blank(previousKey)) {
            try {
                storage.removeItem(previousKey);
            } catch (GameAlgoException ignored) {
                // Retrying legacy rows is idempotent.
            }
        }
        return durable;
    }

    synchronized void setIdleTimeoutMs(long timeoutMs) {
        this.idleTimeoutMs = timeoutMs > 0L ? timeoutMs : DEFAULT_SESSION_IDLE_TIMEOUT_MS;
    }

    synchronized void activate(GameAlgoEvent template, long startedAt, boolean hasEnd, List<GameAlgoEvent> pending) {
        activate(template, startedAt, hasEnd, pending, 1);
    }

    synchronized void activate(GameAlgoEvent template, long startedAt, boolean hasEnd, List<GameAlgoEvent> pending, int sessionSeq) {
        merge(pending);
        if (!active && session != null && Boolean.TRUE.equals(session.get("open"))) {
            GameAlgoEvent recovered = end("process_restart", number("lastSeenMs"), true);
            if (recovered != null) put(recovered);
        }
        int safeSessionSeq = Math.max(1, sessionSeq);
        if (!active || session == null || !template.getSessionId().equals(session.get("sessionId"))) {
            session = new LinkedHashMap<>();
            session.put("sessionId", template.getSessionId());
            session.put("startedAtMs", startedAt);
            session.put("durationMs", 0L);
            session.put("snapshotSeq", 0);
            session.put("sessionSeq", safeSessionSeq);
            sessionForegroundStartMs = foregroundTimeMs;
            lastHeartbeatSnapshotDurationMs = -1L;
            sampleAt = startedAt;
            if (!active) sampleForeground = foreground;
            session.put("lastSeenMs", startedAt);
            session.put("open", foreground);
            session.put("hasEnd", hasEnd);
            session.put("eventId", UUID.randomUUID().toString());
            session.put("timestamp", GameAlgoClient.isoTimestamp(new Date(startedAt)));
            session.put("createdLocalAt", GameAlgoClient.localTimestamp(new Date(startedAt)));
        } else if (number("sessionSeq") <= 0L) {
            session.put("sessionSeq", safeSessionSeq);
        }
        if (number("startedAtMs") != startedAt) {
            session.put("durationMs", 0L);
            sessionForegroundStartMs = foregroundTimeMs;
            lastHeartbeatSnapshotDurationMs = -1L;
            sampleAt = startedAt;
        }
        session.put("startedAtMs", startedAt);
        Date start = new Date(startedAt);
        session.put("event", template.toJson(GameAlgoClient.isoTimestamp(start), GameAlgoClient.localTimestamp(start)));
        activatedContextId = template.getContextId();
        active = true;
        persist();
    }

    synchronized int advanceSnapshotSeq(String targetSessionId, int minSeq) {
        int safeMin = Math.max(1, minSeq);
        if (session == null || targetSessionId == null || !targetSessionId.equals(session.get("sessionId"))) {
            return safeMin;
        }
        int current = (int) Math.max(0L, number("snapshotSeq"));
        int next = Math.max(current + 1, safeMin);
        session.put("snapshotSeq", next);
        return next;
    }

    synchronized boolean isActivatedFor(String sessionId, String contextId) {
        if (!active || !durable || session == null) return false;
        if (sessionId == null || !sessionId.equals(session.get("sessionId"))) return false;
        String expectedContext = contextId == null ? "" : contextId;
        String currentContext = activatedContextId == null ? "" : activatedContextId;
        return expectedContext.equals(currentContext);
    }

    synchronized void record(GameAlgoEvent event) {
        put(event);
        if (session != null && event.getSessionId().equals(session.get("sessionId")) && "session_end".equals(event.getEventType())) {
            session.put("open", false);
            session.put("hasEnd", true);
            Object rawSeq = event.getPayload().get("snapshotSeq");
            if (rawSeq instanceof Number) {
                int recordedSeq = ((Number) rawSeq).intValue();
                if (recordedSeq > number("snapshotSeq")) {
                    session.put("snapshotSeq", recordedSeq);
                }
            }
        }
        persist();
    }

    synchronized void observe(boolean nextForeground, long now) {
        observe(nextForeground, now, now);
    }

    synchronized boolean observe(boolean nextForeground, long now, long monotonicNowMs) {
        sample(nextForeground, now);
        boolean changed = foreground != nextForeground;
        foreground = nextForeground;
        if (changed && !nextForeground) {
            backgroundEnteredMonotonicMs = monotonicNowMs;
        }
        boolean idleExpired = false;
        if (changed && nextForeground) {
            if (backgroundEnteredMonotonicMs >= 0L && idleTimeoutMs > 0L) {
                long elapsed = monotonicNowMs - backgroundEnteredMonotonicMs;
                idleExpired = elapsed >= idleTimeoutMs;
            }
            backgroundEnteredMonotonicMs = -1L;
        }
        if (!active || session == null) return idleExpired;
        session.put("lastSeenMs", Math.max(now, number("startedAtMs")));
        session.put("timestamp", GameAlgoClient.isoTimestamp(new Date(now)));
        session.put("createdLocalAt", GameAlgoClient.localTimestamp(new Date(now)));
        if (changed && nextForeground) {
            if (!idleExpired) {
                session.put("open", true);
                session.put("eventId", UUID.randomUUID().toString());
            }
        } else if (changed) {
            GameAlgoEvent ended = end("background", now, false);
            if (ended != null) put(ended);
            session.put("open", false);
            session.put("hasEnd", true);
        }
        persist();
        return idleExpired;
    }

    /** Foreground-only periodic checkpoint; never reopens a backgrounded session. */
    synchronized boolean checkpoint(long now) {
        if (!active || session == null || !foreground) return false;
        sample(true, now);
        session.put("lastSeenMs", Math.max(now, number("startedAtMs")));
        session.put("timestamp", GameAlgoClient.isoTimestamp(new Date(now)));
        session.put("createdLocalAt", GameAlgoClient.localTimestamp(new Date(now)));
        long durationMs = Math.max(0L, foregroundTimeMs - sessionForegroundStartMs);
        boolean emittedSnapshot = false;
        boolean due = durationMs >= FIRST_HEARTBEAT_SNAPSHOT_MS
                && (lastHeartbeatSnapshotDurationMs < 0L
                || durationMs - lastHeartbeatSnapshotDurationMs >= HEARTBEAT_SNAPSHOT_INTERVAL_MS);
        if (due) {
            GameAlgoEvent snapshot = snapshotEnd("heartbeat", now);
            if (snapshot != null) {
                put(snapshot);
                lastHeartbeatSnapshotDurationMs = durationMs;
                emittedSnapshot = true;
            }
        }
        long lastSeenMs = number("lastSeenMs");
        if (!emittedSnapshot && durable && dirtyEvents.isEmpty() && removedEvents.isEmpty()
                && !configsDirty && !sessionStateDirty
                && lastPersistedDurationMs == durationMs && lastPersistedLastSeenMs == lastSeenMs) {
            return false;
        }
        persist();
        return emittedSnapshot;
    }

    synchronized void updateSessionState(Map<String, Object> snapshot, long pageEnteredForegroundMs, boolean hasTrackedPage, boolean persistNow) {
        this.pageEnteredForegroundMs = Math.max(0L, pageEnteredForegroundMs);
        this.hasTrackedPage = hasTrackedPage;
        if (!active || session == null) return;
        if (snapshot == null || snapshot.isEmpty()) {
            session.remove("sessionState");
        } else {
            session.put("sessionState", new LinkedHashMap<>(snapshot));
        }
        sessionStateDirty = true;
        if (persistNow) persist();
    }

    @SuppressWarnings("unchecked")
    private void refreshSessionStateDwellLocked() {
        if (session == null || !hasTrackedPage) return;
        Object raw = session.get("sessionState");
        if (raw instanceof Map) {
            Map<String, Object> state = (Map<String, Object>) raw;
            if (state.containsKey("currentPage")) {
                state.put("currentPageDurationMs", Math.max(0L, foregroundTimeMs - pageEnteredForegroundMs));
            }
        }
    }

    /** Memory only; the caller reads current OS visibility on every tick. */
    synchronized void sample(boolean currentForeground, long now) {
        if (!active || session == null) return;
        if (currentForeground && sampleForeground) {
            foregroundTimeMs += Math.min(1000L, Math.max(0L, now - sampleAt));
        }
        session.put("durationMs", Math.max(0L, foregroundTimeMs - sessionForegroundStartMs));
        refreshSessionStateDwellLocked();
        if (currentForeground) session.put("lastSeenMs", Math.max(now, number("startedAtMs")));
        sampleAt = now;
        sampleForeground = currentForeground;
    }

    synchronized long duration(String sessionId) {
        return active && session != null && sessionId.equals(session.get("sessionId")) ? Math.max(0L, foregroundTimeMs - sessionForegroundStartMs) : 0L;
    }

    synchronized long getForegroundTimeMs() { return foregroundTimeMs; }

    synchronized void bind(String sessionId, String contextId) {
        for (Map.Entry<String, GameAlgoEvent> entry : events.entrySet()) {
            GameAlgoEvent event = entry.getValue();
            if (sessionId.equals(event.getSessionId()) && blank(event.getContextId())) { entry.setValue(event.withContextId(contextId)); dirtyEvents.add(event.getEventId()); }
        }
        configsDirty |= configRequests.remove(sessionId) != null;
        persist();
    }

    synchronized void retainConfig(String sessionId, String body) { configRequests.put(sessionId, body); configsDirty = true; persist(); }
    synchronized Map<String, String> unboundConfigs() {
        Map<String, String> result = new LinkedHashMap<>();
        for (GameAlgoEvent event : events.values()) {
            if (blank(event.getContextId()) && configRequests.containsKey(event.getSessionId())) result.put(event.getSessionId(), configRequests.get(event.getSessionId()));
        }
        return result;
    }

    synchronized List<GameAlgoEvent> pending() { return new ArrayList<>(events.values()); }
    synchronized boolean isDurable() { return durable; }

    synchronized boolean hasEnd(String sessionId) {
        return session != null && sessionId.equals(session.get("sessionId")) && Boolean.TRUE.equals(session.get("hasEnd"));
    }

    synchronized void mergePending(List<GameAlgoEvent> pending) { merge(pending); persist(); }

    synchronized void acknowledge(List<GameAlgoEvent> batch) {
        for (GameAlgoEvent event : batch) remove(event.getEventId());
        persist();
    }

    private void merge(List<GameAlgoEvent> pending) {
        for (GameAlgoEvent event : pending) if (events.get(event.getEventId()) != event) put(event);
    }

    private GameAlgoEvent snapshotEnd(String reason, long at) {
        try {
            refreshSessionStateDwellLocked();
            GameAlgoEvent template = GameAlgoEvent.fromJson(GameAlgoJson.asObject(session.get("event"), "session event"));
            Map<String, Object> payload = new LinkedHashMap<>();
            Map<String, Object> state = GameAlgoSessionState.sanitizeRestoredSnapshot(session.get("sessionState"));
            if (state != null) payload.putAll(state);
            int nextSeq = (int) Math.max(0L, number("snapshotSeq")) + 1;
            session.put("snapshotSeq", nextSeq);
            payload.put("reason", reason);
            payload.put("recovered", false);
            payload.put("endTimeEstimated", false);
            payload.put("sessionDurationMs", session.containsKey("durationMs") ? number("durationMs") : Math.max(0L, number("lastSeenMs") - number("startedAtMs")));
            payload.put("snapshotSeq", nextSeq);
            long sessSeq = number("sessionSeq");
            if (sessSeq >= 1L) payload.put("sessionSeq", (int) sessSeq);
            Date date = new Date(at);
            return template.eventId(UUID.randomUUID().toString()).payload(payload)
                    .timestamp(GameAlgoClient.isoTimestamp(date))
                    .createdLocalAt(GameAlgoClient.localTimestamp(date));
        } catch (GameAlgoException ignored) { return null; }
    }

    private GameAlgoEvent end(String reason, long at, boolean recovered) {
        try {
            if (!recovered) refreshSessionStateDwellLocked();
            GameAlgoEvent template = GameAlgoEvent.fromJson(GameAlgoJson.asObject(session.get("event"), "session event"));
            Map<String, Object> payload = new LinkedHashMap<>();
            Map<String, Object> state = GameAlgoSessionState.sanitizeRestoredSnapshot(session.get("sessionState"));
            if (state != null) payload.putAll(state);
            int nextSeq = (int) Math.max(0L, number("snapshotSeq")) + 1;
            if (!recovered) session.put("snapshotSeq", nextSeq);
            payload.put("reason", reason);
            payload.put("recovered", recovered);
            payload.put("endTimeEstimated", recovered);
            payload.put("sessionDurationMs", session.containsKey("durationMs") ? number("durationMs") : Math.max(0L, number("lastSeenMs") - number("startedAtMs")));
            payload.put("snapshotSeq", nextSeq);
            long sessSeq = number("sessionSeq");
            if (sessSeq >= 1L) payload.put("sessionSeq", (int) sessSeq);
            Date date = new Date(at);
            return template.eventId((String) session.get("eventId")).payload(payload)
                    .timestamp(recovered && session.get("timestamp") instanceof String ? (String) session.get("timestamp") : GameAlgoClient.isoTimestamp(date))
                    .createdLocalAt(recovered && session.get("createdLocalAt") instanceof String ? (String) session.get("createdLocalAt") : GameAlgoClient.localTimestamp(date));
        } catch (GameAlgoException ignored) { return null; }
    }

    private long number(String name) { Object value = session.get(name); return value instanceof Number ? ((Number) value).longValue() : 0L; }
    private static boolean blank(String value) { return value == null || value.trim().isEmpty(); }

    private void put(GameAlgoEvent event) {
        events.put(event.getEventId(), event);
        dirtyEvents.add(event.getEventId());
        removedEvents.remove(event.getEventId());
    }

    private void remove(String id) {
        if (events.remove(id) != null) removedEvents.add(id);
        dirtyEvents.remove(id);
    }

    private Map<String,Object> eventJson(GameAlgoEvent event) {
        Date now = new Date();
        return event.toJson(event.getTimestamp() == null ? GameAlgoClient.isoTimestamp(now) : event.getTimestamp(),
                event.getCreatedLocalAt() == null ? GameAlgoClient.localTimestamp(now) : event.getCreatedLocalAt());
    }

    private Map<String,Object> snapshot() {
        Map<String,Object> value = new LinkedHashMap<>();
        value.put("version", 2); value.put("journalSequence", sequence);
        List<Object> rows = new ArrayList<>();
        for (GameAlgoEvent event : events.values()) rows.add(eventJson(event));
        value.put("events", rows); value.put("session", session); value.put("configRequests", configRequests);
        return value;
    }

    private void persist() {
        while (events.size() > queueLimit) remove(events.keySet().iterator().next());
        if (!removedEvents.isEmpty()) {
            java.util.Set<String> sessions = new java.util.HashSet<>();
            for (GameAlgoEvent event : events.values()) sessions.add(event.getSessionId());
            if (session != null) sessions.add((String)session.get("sessionId"));
            configsDirty |= configRequests.keySet().retainAll(sessions);
        }
        durable = false;
        if (storage == null || key == null || !journalReady) return;
        try {
            if (active && session != null && formattedAt != number("lastSeenMs")) {
                Date observed = new Date(number("lastSeenMs"));
                session.put("timestamp", GameAlgoClient.isoTimestamp(observed));
                session.put("createdLocalAt", GameAlgoClient.localTimestamp(observed));
                formattedAt = number("lastSeenMs");
            }
            if (storage instanceof GameAlgoJournalStorage) {
                Map<String,Object> value = new LinkedHashMap<>();
                value.put("version", 2); value.put("journalSequence", ++sequence);
                List<Object> rows = new ArrayList<>();
                for (String id : dirtyEvents) if (events.containsKey(id)) rows.add(eventJson(events.get(id)));
                value.put("put", rows); value.put("remove", new ArrayList<>(removedEvents));
                value.put("session", session);
                if (configsDirty) value.put("configRequests", configRequests);
                GameAlgoJournalStorage journal = (GameAlgoJournalStorage)storage;
                journal.appendJournalRecord(key, sequence, GameAlgoJson.stringify(value));
                if (++operations >= 256) {
                    operations = 0;
                    try { journal.compactJournal(key, GameAlgoJson.stringify(snapshot())); }
                    catch (GameAlgoException ignored) { /* The incremental record is already committed. */ }
                }
            } else storage.setItem(key, GameAlgoJson.stringify(snapshot()));
            dirtyEvents.clear(); removedEvents.clear(); configsDirty = false; sessionStateDirty = false;
            if (session != null) {
                lastPersistedDurationMs = number("durationMs");
                lastPersistedLastSeenMs = number("lastSeenMs");
            } else {
                lastPersistedDurationMs = Long.MIN_VALUE;
                lastPersistedLastSeenMs = Long.MIN_VALUE;
            }
            durable = true;
        } catch (GameAlgoException ignored) { /* Retry all uncommitted changes on the next write. */ }
    }
}
