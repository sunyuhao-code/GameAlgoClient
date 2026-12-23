package com.gamealgo.sdk;

import java.io.IOException;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Date;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArrayList;

final class GameAlgoLifecycleTest {
    static void runAll() throws Exception {
        incrementalStorageKeepsOnlyChangedEventsAndRecoversCompaction();
        failedIncrementalWritesRetryEveryPendingMutation();
        recoveryUsesLastObservationAndKeepsEventIds();
        backgroundPersistsBeforeTransportAndKeepsSession();
        historicalConfigKeepsItsOriginalSession();
        trackerRecoversHistoricalConfigWithoutSwitchingCurrentSession();
        processVisibilityIncludesAdvertisingActivities();
        processVisibilityDestroyedImmediatelyBackgrounds();
        sampledDurationDoesNotDependOnResumeCallbacks();
        foregroundClockOutlivesSessions();
        heartbeatCheckpointNeverReopensBackgroundedSession();
        GameAlgoSessionStateTest.runAll();
        foregroundCheckpointEmitsPeriodicHeartbeatSnapshotsWithoutClosingSession();
        backgroundSkipsRedundantSyncWrite();
        anonymousToExplicitUserOfflineRecoveryAcrossRestart();
        performanceTruncationPreservesCoreFieldsAndOccurredAt();
        androidLifecycleDispatcherNeverBlocksCallerThreadAndPreservesOrder();
        androidLifecycleDispatcherCoalescesCheckpointsAndSkipsStaleAfterBackground();
        unchangedForegroundCheckpointSkipsRedundantJournalWrite();
    }
    private static void incrementalStorageKeepsOnlyChangedEventsAndRecoversCompaction() throws Exception {
        java.io.File directory = java.nio.file.Files.createTempDirectory("gamealgo-incremental-test").toFile();
        try {
            GameAlgoFileCacheStorage storage = new GameAlgoFileCacheStorage(directory);
            GameAlgoLifecycleJournal journal = new GameAlgoLifecycleJournal(storage, "journal", true, 1000);
            journal.activate(template("session", "ctx", 1000), 1000, false, Collections.emptyList());
            List<GameAlgoEvent> events = new ArrayList<>();
            for (int i = 0; i < 300; i++) {
                GameAlgoEvent event = new GameAlgoEvent("ctx", "user", "session", "level_end").eventId("incremental-" + i);
                events.add(event); journal.record(event);
            }
            String base = storage.getItem("journal");
            check(base != null, "a bounded log is periodically compacted");
            journal.record(new GameAlgoEvent("ctx", "user", "session", "level_end").eventId("tail"));
            check(base.equals(storage.getItem("journal")), "ordinary tracking must not rewrite the full snapshot");
            List<String> operations = storage.readJournalRecords("journal");
            Map<String,Object> last = GameAlgoJson.asObject(GameAlgoJson.parse(operations.get(operations.size() - 1)), "operation");
            check(((List<?>)last.get("put")).size() == 1, "one event writes one incremental row");
            check(new GameAlgoLifecycleJournal(storage, "journal", true, 1000).pending().size() == 301, "cold start replays snapshot plus newer records");
            journal.acknowledge(events.subList(0, 100));
            check(new GameAlgoLifecycleJournal(storage, "journal", true, 1000).pending().size() == 201, "ACKs are durable without replaying old rows");
        } finally { delete(directory); }
    }
    private static void delete(java.io.File directory) {
        java.io.File[] children = directory.listFiles();
        if (children != null) for (java.io.File child : children) delete(child);
        directory.delete();
    }
    private static void failedIncrementalWritesRetryEveryPendingMutation() {
        JournalMemory storage = new JournalMemory();
        GameAlgoLifecycleJournal journal = new GameAlgoLifecycleJournal(storage, "journal", true, 1000);
        journal.activate(template("session", "ctx", 1000), 1000, false, Collections.emptyList());
        storage.fail = true;
        journal.record(new GameAlgoEvent("ctx", "user", "session", "level_end").eventId("failed-a"));
        journal.record(new GameAlgoEvent("ctx", "user", "session", "level_end").eventId("failed-b"));
        check(!journal.isDurable(), "failed appends cannot claim durability");
        storage.fail = false;
        journal.record(new GameAlgoEvent("ctx", "user", "session", "level_end").eventId("success"));
        check(new GameAlgoLifecycleJournal(storage, "journal", true, 1000).pending().size() == 3, "retry includes all earlier uncommitted changes");
        storage.retainCompacted = true;
        for (int i = 0; i < 260; i++) journal.record(new GameAlgoEvent("ctx", "user", "session", "level_end").eventId("retained-" + i));
        check(new GameAlgoLifecycleJournal(storage, "journal", true, 1000).pending().size() == 263, "compaction interrupted before cleanup does not duplicate records");
    }
    private static final class JournalMemory implements GameAlgoJournalStorage {
        final Map<String,String> values = new LinkedHashMap<>();
        final List<String> operations = new ArrayList<>();
        boolean fail, retainCompacted;
        public String getItem(String key) { return values.get(key); }
        public void setItem(String key, String value) { values.put(key, value); }
        public void removeItem(String key) { values.remove(key); }
        public List<String> readJournalRecords(String key) { return new ArrayList<>(operations); }
        public void appendJournalRecord(String key, long sequence, String value) throws GameAlgoException {
            if (fail) throw new GameAlgoException("simulated journal failure");
            operations.add(value);
        }
        public void compactJournal(String key, String value) {
            values.put(key, value);
            if (!retainCompacted) operations.clear();
        }
    }
    private static void check(boolean value, String message) { if (!value) throw new AssertionError(message); }
    private static GameAlgoEvent template(String session, String context, long start) {
        return new GameAlgoEvent(context, "user", session, "session_end").eventId("template")
                .timestamp(GameAlgoClient.isoTimestamp(new Date(start))).createdLocalAt(GameAlgoClient.localTimestamp(new Date(start)));
    }
    private static void foregroundClockOutlivesSessions() throws Exception {
        Memory storage = new Memory();
        GameAlgoLifecycleJournal journal = new GameAlgoLifecycleJournal(storage, "journal", true, 1000);
        check(journal.getForegroundTimeMs() == 0, "new clock starts at zero");
        journal.activate(template("old", "ctx", 1000), 1000, false, Collections.emptyList());
        journal.sample(true, 2000);
        long start = journal.getForegroundTimeMs();
        String saved = storage.getItem("journal");
        for (int i = 0; i < 100; i++) check(journal.getForegroundTimeMs() == 1000, "reads do not sample");
        check(saved.equals(storage.getItem("journal")), "reads do not write storage");
        journal.activate(template("next", "ctx", 2000), 2000, false, Collections.emptyList());
        check(journal.getForegroundTimeMs() == start, "new session does not reset cumulative time");
        journal.sample(true, 3000);
        check(journal.getForegroundTimeMs() - start == 1000, "business elapsed time spans sessions");
        check(journal.duration("next") == 1000, "session duration uses its clock offset");
        journal.observe(false, 3000); journal.sample(false, 90_000);
        check(journal.getForegroundTimeMs() == 2000, "background does not accrue time");
        journal.sample(true, 91_000); journal.sample(true, 92_000); // no resume notification
        long before = journal.getForegroundTimeMs();
        journal.activate(template("third", "ctx", 92_000), 92_000, false, Collections.emptyList());
        journal.sample(true, 93_000);
        check(journal.getForegroundTimeMs() == before + 1000, "rotation preserves live sample state");
        GameAlgoLifecycleJournal restarted = new GameAlgoLifecycleJournal(storage, "journal", true, 1000);
        check(restarted.getForegroundTimeMs() == 0, "new initialization does not restore old totals");
    }
    private static void recoveryUsesLastObservationAndKeepsEventIds() throws Exception {
        Memory storage = new Memory();
        GameAlgoLifecycleJournal first = new GameAlgoLifecycleJournal(storage, "journal", true, 1000);
        first.activate(template("old", "ctx-old", 1000), 1000, false, Collections.emptyList());
        first.observe(true, 4000);
        GameAlgoLifecycleJournal second = new GameAlgoLifecycleJournal(storage, "journal", true, 1000);
        second.activate(template("new", "ctx-new", 100_000), 100_000, false, Collections.emptyList());
        GameAlgoEvent recovered = second.pending().get(0);
        check(recovered.getSessionId().equals("old") && recovered.getContextId().equals("ctx-old"), "recovery keeps ownership");
        check(recovered.getPayload().get("reason").equals("process_restart"), "recover an unfinished session");
        check(((Number) recovered.getPayload().get("sessionDurationMs")).longValue() == 1000, "delayed ticks never catch up offline time");
        check(Boolean.TRUE.equals(recovered.getPayload().get("endTimeEstimated")), "recovered duration is estimated");
        check(recovered.getTimestamp().equals(GameAlgoClient.isoTimestamp(new Date(4000))), "use the last observed time");
        GameAlgoLifecycleJournal third = new GameAlgoLifecycleJournal(storage, "journal", true, 1000);
        third.activate(template("third", "ctx-third", 200_000), 200_000, false, Collections.emptyList());
        List<GameAlgoEvent> old = new ArrayList<>();
        for (GameAlgoEvent event : third.pending()) if (event.getSessionId().equals("old")) old.add(event);
        check(old.size() == 1 && old.get(0).getEventId().equals(recovered.getEventId()), "restarting again retries the same recovery ID");
        third.acknowledge(old);
        GameAlgoLifecycleJournal fourth = new GameAlgoLifecycleJournal(storage, "journal", true, 1000);
        fourth.activate(template("fourth", "ctx-fourth", 300_000), 300_000, false, Collections.emptyList());
        for (GameAlgoEvent event : fourth.pending()) check(!event.getSessionId().equals("old"), "ACK is durable");
    }
    private static void sampledDurationDoesNotDependOnResumeCallbacks() throws Exception {
        Memory storage = new Memory();
        GameAlgoLifecycleJournal journal = new GameAlgoLifecycleJournal(storage, "journal", true, 1000);
        journal.activate(template("same", "ctx", 1000), 1000, false, Collections.emptyList());
        String initial = storage.getItem("journal");
        journal.sample(true, 2000); journal.sample(true, 43_000);
        check(journal.duration("same") == 2000, "each observation adds at most one second");
        check(storage.getItem("journal").equals(initial), "sampling does not perform storage writes");
        journal.observe(false, 43_000);
        journal.sample(false, 100_000);
        check(journal.duration("same") == 2000, "background handler ticks cannot inflate duration");
        journal.sample(true, 200_000); // deliberately omit the resume notification
        journal.sample(true, 201_000);
        check(journal.duration("same") == 3000, "live foreground sampling recovers without resume");
        journal.observe(true, 201_000); // ten-second checkpoint persists the accumulator
        journal.sample(true, 202_000);
        GameAlgoLifecycleJournal restored = new GameAlgoLifecycleJournal(storage, "journal", true, 1000);
        restored.activate(template("next", "ctx", 900_000), 900_000, false, Collections.emptyList());
        GameAlgoEvent recovered = restored.pending().stream().filter(e -> "process_restart".equals(e.getPayload().get("reason"))).findFirst().get();
        check(((Number) recovered.getPayload().get("sessionDurationMs")).longValue() == 3000, "recovery uses only the persisted duration");
        journal.activate(template("same", "ctx-new", 1000), 1000, false, Collections.emptyList());
        check(journal.duration("same") == 4000, "metadata refresh does not reset duration");
        journal.activate(template("next", "ctx", 202_000), 202_000, false, Collections.emptyList());
        check(journal.duration("next") == 0, "session rotation resets duration");
    }
    private static void backgroundPersistsBeforeTransportAndKeepsSession() throws Exception {
        Memory storage = new Memory();
        List<GameAlgoEvent> sent = new CopyOnWriteArrayList<>();
        GameAlgoHttpClient http = request -> {
            try {
                Map<String, Object> body = GameAlgoJson.asObject(GameAlgoJson.parse(new String(request.getBody(), java.nio.charset.StandardCharsets.UTF_8)), "batch");
                String journal = storage.getItem("queue:lifecycle");
                List<?> rows = (List<?>) body.get("events");
                for (Object row : rows) {
                    GameAlgoEvent event = GameAlgoEvent.fromJson(GameAlgoJson.asObject(row, "event"));
                    check(journal.contains(event.getEventId()), "every in-flight event is already durable");
                    sent.add(event);
                }
                return new GameAlgoHttpResponse(200, Collections.emptyMap(), ("{\"ok\":true,\"accepted\":" + rows.size() + "}").getBytes(java.nio.charset.StandardCharsets.UTF_8));
            } catch (GameAlgoException error) { throw new IOException(error); }
        };
        GameAlgoClient client = new GameAlgoClient("ga_live_local_lifecycle", "https://local.test", "test", null, 1, "android",
                http, (script, input) -> null, null, null, null, false);
        GameAlgoEventTracker tracker = new GameAlgoEventTracker(client, 100, 1000, 0, storage, "queue");
        try {
            tracker.identify("user", "same-session"); tracker.setContextId("ctx"); tracker.enableLifecycle(true);
            tracker.trackLevelStart(Collections.emptyMap());
            tracker.observeLifecycle(false, System.currentTimeMillis()); tracker.flush();
            check(sent.stream().anyMatch(e -> e.getEventType().equals("session_end")), "background generates an end without gameplay code");
            tracker.observeLifecycle(true, System.currentTimeMillis());
            tracker.observeLifecycle(false, System.currentTimeMillis()); tracker.flush();
            check(sent.stream().filter(e -> e.getEventType().equals("session_end")).count() == 2, "another background can end the same session again");
            check(tracker.currentSessionId().equals("same-session"), "resume does not rotate identity");
            for (GameAlgoEvent event : sent) check(event.getSessionId().equals("same-session"), "all events keep the original session");
            GameAlgoLifecycleJournal restart = new GameAlgoLifecycleJournal(storage, "queue:lifecycle", true, 1000);
            restart.activate(template("next", "next-context", 500_000), 500_000, false, Collections.emptyList());
            check(restart.pending().isEmpty(), "normal background + ACK must not be recovered again");
        } finally { tracker.close(); client.tracker().close(); }
    }
    private static void historicalConfigKeepsItsOriginalSession() {
        Memory storage = new Memory();
        GameAlgoLifecycleJournal old = new GameAlgoLifecycleJournal(storage, "journal", true, 1000);
        old.activate(template("old", "", 1000), 1000, false, Collections.emptyList());
        old.retainConfig("old", "{\"sessionId\":\"old\",\"userId\":\"user\"}"); old.observe(true, 3000);
        GameAlgoLifecycleJournal current = new GameAlgoLifecycleJournal(storage, "journal", true, 1000);
        current.activate(template("current", "current-context", 50_000), 50_000, false, Collections.emptyList());
        check(current.unboundConfigs().get("old").contains("\"old\""), "retain the exact old config request");
        current.bind("old", "old-context");
        check(current.pending().get(0).getContextId().equals("old-context"), "new context cannot claim the recovered old event");
        check(current.unboundConfigs().isEmpty(), "stop recovering a context once it is bound");
    }
    private static void trackerRecoversHistoricalConfigWithoutSwitchingCurrentSession() throws Exception {
        Memory storage = new Memory();
        String gameKey = "ga_live_lifecycle_recovery";
        StringBuilder hash = new StringBuilder();
        for (byte value : java.security.MessageDigest.getInstance("SHA-256").digest(gameKey.getBytes(java.nio.charset.StandardCharsets.UTF_8))) hash.append(String.format("%02x", value & 255));
        String key = "gamealgo:v1:event-queue:https://native.test:" + hash + ":user:lifecycle";
        String originalBody = "{\"sessionId\":\"old\",\"userId\":\"user\",\"device\":{\"marker\":\"original\"}}";
        GameAlgoLifecycleJournal original = new GameAlgoLifecycleJournal(storage, key, true, 1000);
        original.activate(template("old", "", 1000), 1000, false, Collections.emptyList());
        original.retainConfig("old", originalBody); original.observe(true, 2000);
        List<GameAlgoEvent> sent = new CopyOnWriteArrayList<>();
        GameAlgoHttpClient http = request -> {
            try {
                String body = new String(request.getBody(), java.nio.charset.StandardCharsets.UTF_8);
                if (request.getUrl().getPath().endsWith("/config")) {
                    check(body.equals(originalBody), "historical config request is replayed unchanged");
                    String response = "{\"contextId\":\"old-context\",\"gameId\":\"test\",\"environment\":\"live\",\"configVersion\":\"1\",\"ttlSeconds\":60,\"serverTime\":\"2026-10-26T00:00:00Z\",\"experiments\":[],\"configFiles\":[]}";
                    return new GameAlgoHttpResponse(200, Collections.emptyMap(), response.getBytes(java.nio.charset.StandardCharsets.UTF_8));
                }
                List<?> rows = (List<?>) GameAlgoJson.asObject(GameAlgoJson.parse(body), "batch").get("events");
                for (Object row : rows) sent.add(GameAlgoEvent.fromJson(GameAlgoJson.asObject(row, "event")));
                return new GameAlgoHttpResponse(200, Collections.emptyMap(), ("{\"ok\":true,\"accepted\":"+rows.size()+"}").getBytes(java.nio.charset.StandardCharsets.UTF_8));
            } catch (GameAlgoException error) { throw new IOException(error); }
        };
        GameAlgoClient client = new GameAlgoClient(gameKey, "https://native.test", "test", null, "android", http,
                (script,input)->null, storage, null, null, new GameAlgoFetchConfigRequest("user").experimentIntegrationVersion(1), false);
        GameAlgoEventTracker tracker = client.tracker();
        try {
            tracker.identify("user", "new"); tracker.setContextId("new-context"); tracker.enableLifecycle(true); tracker.flush();
            check(sent.size() == 1, "recovered old end uploads after historical context resolution");
            check(sent.get(0).getSessionId().equals("old") && sent.get(0).getContextId().equals("old-context"), "recovered event retains old context ownership");
            check(tracker.currentSessionId().equals("new"), "config replay cannot rotate the live session");
        } finally { tracker.close(); }
    }

    private static void processVisibilityIncludesAdvertisingActivities() {
        List<Runnable> scheduled = new ArrayList<>(); List<Boolean> transitions = new ArrayList<>();
        GameAlgoProcessVisibility visibility = new GameAlgoProcessVisibility(new GameAlgoProcessVisibility.Scheduler() {
            public void later(Runnable task, long delay) { check(delay == 100, "same stop grace as Godot"); scheduled.add(task); }
            public void cancel(Runnable task) { scheduled.remove(task); }
        }, transitions::add);
        Object game = new Object(), ad = new Object();
        visibility.started(game); visibility.resumed(game, true); visibility.paused(game);
        visibility.started(ad); visibility.stopped(game, false); visibility.resumed(ad, true);
        check(transitions.equals(Collections.singletonList(true)), "normal ads keep the process foreground");
        visibility.uiHidden(); visibility.stopped(ad, false);
        check(transitions.size() == 2 && !transitions.get(1), "UI hidden immediately backgrounds the whole process");
        visibility.screenOff(); visibility.screenOn(true);
        check(!visibility.isForeground(), "screen-on at the launcher does not reopen a session");
        visibility.started(game); visibility.resumed(game, true); visibility.screenOff();
        check(transitions.size() == 4 && !transitions.get(3), "screen-off is an independent background boundary");
    }

    private static void processVisibilityDestroyedImmediatelyBackgrounds() {
        List<Runnable> scheduled = new ArrayList<>(); List<Boolean> transitions = new ArrayList<>();
        GameAlgoProcessVisibility visibility = new GameAlgoProcessVisibility(new GameAlgoProcessVisibility.Scheduler() {
            public void later(Runnable task, long delay) { scheduled.add(task); }
            public void cancel(Runnable task) { scheduled.remove(task); }
        }, transitions::add);
        Object game = new Object(), ad = new Object();
        visibility.started(game); visibility.resumed(game, true);
        visibility.paused(game); visibility.stopped(game, false);
        check(scheduled.size() == 1 && visibility.isForeground(), "stop waits 100ms before backgrounding");
        visibility.destroyed(game, false);
        check(scheduled.isEmpty() && !visibility.isForeground() && transitions.size() == 2 && !transitions.get(1),
                "destroying last activity cancels delay and backgrounds immediately");
        // Configuration change must not trigger background on destroy.
        visibility.started(game); visibility.resumed(game, true);
        visibility.paused(game); visibility.stopped(game, true); visibility.destroyed(game, true);
        check(visibility.isForeground(), "config-change destroy keeps session foreground");
        // Destroying one activity while an ad activity is still started keeps foreground.
        visibility.started(ad); visibility.resumed(ad, true);
        visibility.destroyed(game, false);
        check(visibility.isForeground(), "remaining started activity keeps process foreground");
    }

    private static void heartbeatCheckpointNeverReopensBackgroundedSession() throws Exception {
        Memory storage = new Memory();
        GameAlgoLifecycleJournal journal = new GameAlgoLifecycleJournal(storage, "journal", true, 1000);
        journal.activate(template("s1", "ctx1", 1000), 1000, false, Collections.emptyList());
        journal.sample(true, 2000);
        journal.observe(false, 2000);
        check(!journal.checkpoint(12_000), "checkpoint while backgrounded is a no-op");
        List<GameAlgoEvent> bgEnds = journal.pending();
        check(bgEnds.size() == 1 && "background".equals(bgEnds.get(0).getPayload().get("reason")), "only background end exists");
        journal.acknowledge(bgEnds);
        GameAlgoLifecycleJournal restarted = new GameAlgoLifecycleJournal(storage, "journal", true, 1000);
        restarted.activate(template("s2", "ctx2", 50_000), 50_000, false, Collections.emptyList());
        check(restarted.pending().isEmpty(), "backgrounded session must stay closed and never emit fake process_restart");
    }

    private static void foregroundCheckpointEmitsPeriodicHeartbeatSnapshotsWithoutClosingSession() throws Exception {
        Memory storage = new Memory();
        GameAlgoLifecycleJournal journal = new GameAlgoLifecycleJournal(storage, "journal", true, 1000);
        journal.activate(template("s1", "ctx1", 1000), 1000, false, Collections.emptyList());
        long now = 1000;
        for (int sec = 1; sec <= 29; sec++) {
            now += 1000;
            journal.sample(true, now);
        }
        check(!journal.checkpoint(now), "no heartbeat snapshot before 30s foreground duration");
        check(journal.pending().isEmpty(), "queue remains empty before 30s");

        now += 1000; // 30s
        journal.sample(true, now);
        check(journal.checkpoint(now), "first heartbeat snapshot emits at 30s");
        check(!journal.hasEnd("s1"), "heartbeat snapshot does not mark session ended");
        List<GameAlgoEvent> after30 = journal.pending();
        check(after30.size() == 1, "one heartbeat snapshot enqueued");
        check("heartbeat".equals(after30.get(0).getPayload().get("reason")), "reason is heartbeat");
        check(Boolean.FALSE.equals(after30.get(0).getPayload().get("recovered")), "heartbeat is not recovered");
        check(((Number) after30.get(0).getPayload().get("sessionDurationMs")).longValue() == 30_000L, "heartbeat records 30s duration");

        // Another 30s (total 60s, +30s since last heartbeat) should not emit yet
        for (int sec = 1; sec <= 30; sec++) { now += 1000; journal.sample(true, now); }
        check(!journal.checkpoint(now), "no second heartbeat before +60s interval");

        // Another 30s (total 90s, +60s since last heartbeat) emits second snapshot
        for (int sec = 1; sec <= 30; sec++) { now += 1000; journal.sample(true, now); }
        check(journal.checkpoint(now), "second heartbeat snapshot emits at 90s");
        List<GameAlgoEvent> after90 = journal.pending();
        check(after90.size() == 2, "two distinct heartbeat snapshots present");
        check(!after90.get(0).getEventId().equals(after90.get(1).getEventId()), "heartbeat snapshots use distinct eventIds");
        check(((Number) after90.get(1).getPayload().get("sessionDurationMs")).longValue() == 90_000L, "second heartbeat records 90s");

        // Backgrounding still emits final background session_end
        now += 1000;
        journal.observe(false, now);
        List<GameAlgoEvent> afterBg = journal.pending();
        check(afterBg.size() == 3 && "background".equals(afterBg.get(2).getPayload().get("reason")), "background still emits after heartbeat");
        check(journal.hasEnd("s1"), "background marks session ended");
    }

    private static void backgroundSkipsRedundantSyncWrite() throws Exception {
        final int[] writes = { 0 };
        GameAlgoJournalStorage countingStorage = new GameAlgoJournalStorage() {
            final Map<String, String> values = new LinkedHashMap<>();
            final List<String> ops = new ArrayList<>();
            public String getItem(String key) { return values.get(key); }
            public void setItem(String key, String value) { writes[0]++; values.put(key, value); }
            public void removeItem(String key) { values.remove(key); ops.clear(); }
            public List<String> readJournalRecords(String key) { return new ArrayList<>(ops); }
            public void appendJournalRecord(String key, long sequence, String value) { writes[0]++; ops.add(value); }
            public void compactJournal(String key, String value) { writes[0]++; values.put(key, value); ops.clear(); }
        };
        GameAlgoClient client = new GameAlgoClient("ga_live_local_writes", "https://local.test", "test", null, 1, "android",
                req -> new GameAlgoHttpResponse(200, Collections.emptyMap(), "{\"ok\":true,\"accepted\":1}".getBytes(java.nio.charset.StandardCharsets.UTF_8)),
                (script, input) -> null, null, null, null, false);
        GameAlgoEventTracker tracker = new GameAlgoEventTracker(client, 100, 1000, 0, countingStorage, "queue");
        try {
            tracker.identify("user", "s1"); tracker.setContextId("ctx1"); tracker.enableLifecycle(true);
            int beforeBackground = writes[0];
            tracker.observeLifecycle(false, System.currentTimeMillis());
            check(writes[0] - beforeBackground == 1, "background transition performs one journal write, not two");
        } finally { tracker.close(); client.tracker().close(); }
    }

    private static void anonymousToExplicitUserOfflineRecoveryAcrossRestart() throws Exception {
        java.io.File directory = java.nio.file.Files.createTempDirectory("gamealgo-anon-switch-test").toFile();
        try {
            GameAlgoFileCacheStorage storage = new GameAlgoFileCacheStorage(directory);
            final boolean[] offline = { false };
            final List<Map<String, Object>> uploadedEvents = new CopyOnWriteArrayList<>();
            GameAlgoHttpClient transport = req -> {
                if (req.getUrl().getPath().endsWith("/v1/config")) {
                    String body = "{\"contextId\":\"ctx-explicit-1\",\"gameId\":\"g1\",\"environment\":\"test\",\"configVersion\":\"v1\",\"ttlSeconds\":60,\"serverTime\":\"2026-12-14T00:00:00.000Z\",\"experiments\":[],\"configFiles\":[]}";
                    return new GameAlgoHttpResponse(200, Collections.emptyMap(), body.getBytes(java.nio.charset.StandardCharsets.UTF_8));
                }
                if (req.getUrl().getPath().endsWith("/v1/events/batch")) {
                    if (offline[0]) throw new IOException("simulated offline");
                    try {
                        Map<String, Object> parsed = GameAlgoJson.asObject(GameAlgoJson.parse(new String(req.getBody(), java.nio.charset.StandardCharsets.UTF_8)), "batch");
                        List<Object> rows = GameAlgoJson.asArray(parsed.get("events"), "events");
                        for (Object row : rows) {
                            uploadedEvents.add(GameAlgoJson.asObject(row, "event"));
                        }
                        String body = "{\"ok\":true,\"accepted\":" + rows.size() + "}";
                        return new GameAlgoHttpResponse(200, Collections.emptyMap(), body.getBytes(java.nio.charset.StandardCharsets.UTF_8));
                    } catch (GameAlgoException error) {
                        throw new IOException(error.getMessage(), error);
                    }
                }
                throw new IOException("unexpected url: " + req.getUrl());
            };

            GameAlgoClient first = new GameAlgoClient("ga_live_anon_switch", "https://local.test", "test", null, 1, "android",
                    transport, (script, input) -> null, storage, null, null, false);
            try {
                first.fetchConfig(new GameAlgoFetchConfigRequest("explicit-user-1").sessionId("session-1").experimentIntegrationVersion(1));
                offline[0] = true;
                for (int i = 0; i < 3; i++) {
                    Map<String, Object> payload = new LinkedHashMap<>();
                    payload.put("fault_kind", "error");
                    payload.put("error_message", "offline-" + i);
                    check(first.tracker().trackForIdentity("explicit-user-1", "session-1", "_sdk_perf_fault", payload), "tracked offline event " + i);
                }
                for (int attempt = 0; attempt < 3; attempt++) {
                    try { first.tracker().flush(); } catch (GameAlgoException ignored) { }
                }
            } finally {
                first.tracker().close();
            }

            offline[0] = false;
            GameAlgoClient second = new GameAlgoClient("ga_live_anon_switch", "https://local.test", "test", null, 1, "android",
                    transport, (script, input) -> null, storage, null, null, false);
            try {
                second.fetchConfig(new GameAlgoFetchConfigRequest("explicit-user-1").sessionId("session-2").experimentIntegrationVersion(1));
                second.tracker().flush();
            } finally {
                second.tracker().close();
            }

            List<String> recoveredMessages = new ArrayList<>();
            for (Map<String, Object> event : uploadedEvents) {
                if ("_sdk_perf_fault".equals(event.get("eventType"))) {
                    check("explicit-user-1".equals(event.get("userId")), "preserved explicit userId across restart");
                    check("session-1".equals(event.get("sessionId")), "preserved original sessionId across restart");
                    check("ctx-explicit-1".equals(event.get("contextId")), "preserved original contextId across restart");
                    Map<String, Object> payload = GameAlgoJson.asObject(event.get("payload"), "payload");
                    recoveredMessages.add(String.valueOf(payload.get("error_message")));
                }
            }
            check(recoveredMessages.size() == 3, "recovered all 3 offline events after anonymous-to-explicit user switch, got " + recoveredMessages.size());
        } finally {
            deleteTree(directory);
        }
    }

    private static void performanceTruncationPreservesCoreFieldsAndOccurredAt() throws Exception {
        java.io.File directory = java.nio.file.Files.createTempDirectory("gamealgo-perf-trunc-test").toFile();
        try {
            long fixedWallMs = 1_765_000_000_123L;
            GameAlgoPerformance.Options options = new GameAlgoPerformance.Options();
            options.enabled = true;
            options.sampleRate = 1;
            options.sessionId = "perf-session-1";
            options.buildId = "build-core-preserved";
            options.wallNow = () -> fixedWallMs;
            options.snapshot = () -> {
                Map<String, Object> m = new LinkedHashMap<>();
                for (int i = 0; i < 16; i++) {
                    m.put("snap_" + i, repeat("x", 150));
                }
                return m;
            };
            options.context = () -> {
                Map<String, Object> m = new LinkedHashMap<>();
                for (int i = 0; i < 16; i++) {
                    m.put("ctx_" + i, repeat("y", 150));
                }
                return m;
            };

            GameAlgoPerformance perf = new GameAlgoPerformance(options);
            for (int i = 0; i < 8; i++) perf.breadcrumb(repeat("b", 60));
            perf.reportError("HugeError", repeat("m", 280), repeat("s", 1100));
            GameAlgoPerformance.Event fault = null;
            for (GameAlgoPerformance.Event event : perf.pendingEvents()) {
                if ("_sdk_perf_fault".equals(event.type)) fault = event;
            }
            check(fault != null, "oversized fault event should truncate instead of dropping");
            check("build-core-preserved".equals(fault.payload.get("build_id")), "build_id must survive truncation");
            check("error".equals(fault.payload.get("fault_kind")), "fault_kind must survive truncation");
            check(fault.payload.get("fingerprint") != null && !String.valueOf(fault.payload.get("fingerprint")).isEmpty(), "fingerprint must survive truncation");
            check("2025-12-06T05:46:40.123Z".equals(fault.occurredAt), "occurredAt should honor wallNow, got " + fault.occurredAt);
            check(fault.toJson().getBytes(java.nio.charset.StandardCharsets.UTF_8).length <= 4096, "event must fit within 4096 UTF-8 bytes");

            final List<Map<String, Object>> uploaded = new CopyOnWriteArrayList<>();
            GameAlgoHttpClient transport = req -> {
                if (req.getUrl().getPath().endsWith("/v1/events/batch")) {
                    try {
                        Map<String, Object> parsed = GameAlgoJson.asObject(GameAlgoJson.parse(new String(req.getBody(), java.nio.charset.StandardCharsets.UTF_8)), "batch");
                        for (Object row : GameAlgoJson.asArray(parsed.get("events"), "events")) {
                            uploaded.add(GameAlgoJson.asObject(row, "event"));
                        }
                        return new GameAlgoHttpResponse(200, Collections.emptyMap(), "{\"ok\":true,\"accepted\":1}".getBytes(java.nio.charset.StandardCharsets.UTF_8));
                    } catch (GameAlgoException error) {
                        throw new IOException(error.getMessage(), error);
                    }
                }
                throw new IOException("unexpected url: " + req.getUrl());
            };
            GameAlgoClient client = new GameAlgoClient("ga_live_perf_ts", "https://local.test", "test", null, 1, "android",
                    transport, (script, input) -> null, new Memory(), null, null, false);
            client.tracker().identify("u1", "perf-session-1");
            client.tracker().setContextId("ctx-ts");
            try (GameAlgoPerformanceDelivery delivery = GameAlgoPerformanceDelivery.forEvents(
                    directory,
                    "g1/u1",
                    "perf-session-1",
                    event -> client.tracker().trackForIdentity("u1", "perf-session-1", event.type, event.payload, event.occurredAt),
                    () -> true,
                    () -> fixedWallMs)) {
                delivery.accept(fault);
                long deadline = System.nanoTime() + 5_000_000_000L;
                while (delivery.pending() > 0 && System.nanoTime() < deadline) Thread.sleep(2);
                check(delivery.acceptedByTracker() == 1, "forEvents bridge should admit fault");
            }
            client.tracker().flush();
            client.tracker().close();
            check(uploaded.size() == 1, "uploaded 1 perf fault event");
            check(fault.occurredAt.equals(uploaded.get(0).get("timestamp")), "tracker should preserve occurredAt timestamp");
        } finally {
            deleteTree(directory);
        }
    }

    private static String repeat(String value, int count) {
        StringBuilder builder = new StringBuilder(value.length() * count);
        for (int i = 0; i < count; i++) builder.append(value);
        return builder.toString();
    }

    private static void deleteTree(java.io.File file) {
        java.io.File[] children = file.listFiles();
        if (children != null) for (java.io.File child : children) deleteTree(child);
        file.delete();
    }

    private static void androidLifecycleDispatcherNeverBlocksCallerThreadAndPreservesOrder() throws Exception {
        long callerThreadId = Thread.currentThread().getId();
        java.util.concurrent.CountDownLatch writeEntered = new java.util.concurrent.CountDownLatch(1);
        java.util.concurrent.CountDownLatch releaseWrite = new java.util.concurrent.CountDownLatch(1);
        java.util.concurrent.atomic.AtomicBoolean sawCallerThreadIo = new java.util.concurrent.atomic.AtomicBoolean(false);
        java.util.concurrent.atomic.AtomicInteger writes = new java.util.concurrent.atomic.AtomicInteger(0);
        Map<String, String> values = new ConcurrentHashMap<>();

        GameAlgoCacheStorage blockingStorage = new GameAlgoCacheStorage() {
            @Override public String getItem(String key) {
                if (Thread.currentThread().getId() == callerThreadId) sawCallerThreadIo.set(true);
                return values.get(key);
            }
            @Override public void setItem(String key, String value) {
                if (Thread.currentThread().getId() == callerThreadId) sawCallerThreadIo.set(true);
                if (writes.incrementAndGet() == 1) {
                    writeEntered.countDown();
                    try {
                        releaseWrite.await(5, java.util.concurrent.TimeUnit.SECONDS);
                    } catch (InterruptedException ignored) {
                        Thread.currentThread().interrupt();
                    }
                }
                values.put(key, value);
            }
            @Override public void removeItem(String key) {
                if (Thread.currentThread().getId() == callerThreadId) sawCallerThreadIo.set(true);
                values.remove(key);
            }
        };

        List<GameAlgoEvent> uploaded = new CopyOnWriteArrayList<>();
        java.util.concurrent.atomic.AtomicBoolean sawDurableBeforeUpload = new java.util.concurrent.atomic.AtomicBoolean(false);
        GameAlgoHttpClient http = req -> {
            try {
                Map<String, Object> parsed = GameAlgoJson.asObject(
                        GameAlgoJson.parse(new String(req.getBody(), java.nio.charset.StandardCharsets.UTF_8)), "batch");
                String journal = values.get("queue:lifecycle");
                List<?> rows = (List<?>) parsed.get("events");
                for (Object row : rows) {
                    GameAlgoEvent event = GameAlgoEvent.fromJson(GameAlgoJson.asObject(row, "event"));
                    if (journal != null && journal.contains(event.getEventId())) {
                        sawDurableBeforeUpload.set(true);
                    }
                    uploaded.add(event);
                }
                return new GameAlgoHttpResponse(200, Collections.emptyMap(),
                        ("{\"ok\":true,\"accepted\":" + rows.size() + "}").getBytes(java.nio.charset.StandardCharsets.UTF_8));
            } catch (GameAlgoException error) {
                throw new IOException(error);
            }
        };

        GameAlgoClient client = new GameAlgoClient("ga_live_local_dispatcher", "https://local.test", "test", null, 1, "android",
                http, (script, input) -> null, null, null, null, false);
        GameAlgoEventTracker tracker = new GameAlgoEventTracker(client, 100, 1000, 0, blockingStorage, "queue");
        try {
            tracker.identify("user", "s-async");
            tracker.setContextId("ctx-async");
            sawCallerThreadIo.set(false);

            GameAlgoLifecycleDispatcher dispatcher = new GameAlgoLifecycleDispatcher(() -> true);
            java.lang.ref.WeakReference<GameAlgoEventTracker> ref = new java.lang.ref.WeakReference<>(tracker);
            java.util.concurrent.atomic.AtomicBoolean detached = new java.util.concurrent.atomic.AtomicBoolean(false);

            long startedNanos = System.nanoTime();
            dispatcher.attach(tracker, ref, true, detached);
            check(writeEntered.await(5, java.util.concurrent.TimeUnit.SECONDS), "attach should start disk persistence on background thread");

            // While the worker is blocked inside storage.setItem, caller-thread lifecycle
            // dispatches MUST return immediately without blocking on I/O or tracker locks.
            long dispatchStart = System.nanoTime();
            dispatcher.dispatchHeartbeatSample(true, 11_000L);
            dispatcher.dispatchCheckpoint(20_000L);
            dispatcher.dispatchImmediateSample(true, 21_000L);
            dispatcher.dispatchTransition(false, 22_000L, 22_000L);
            long dispatchElapsedMs = (System.nanoTime() - dispatchStart) / 1_000_000L;
            check(dispatchElapsedMs < 200L, "main-thread lifecycle dispatches must not block on slow disk I/O, took " + dispatchElapsedMs + "ms");

            releaseWrite.countDown();
            long deadline = System.nanoTime() + java.util.concurrent.TimeUnit.SECONDS.toNanos(5);
            while (System.nanoTime() < deadline) {
                boolean hasBg = false;
                for (GameAlgoEvent event : uploaded) {
                    if ("session_end".equals(event.getEventType()) && "background".equals(event.getPayload().get("reason"))) {
                        hasBg = true;
                        break;
                    }
                }
                if (hasBg) break;
                Thread.sleep(5);
            }
            check(uploaded.stream().anyMatch(e -> "session_end".equals(e.getEventType()) && "background".equals(e.getPayload().get("reason"))),
                    "background session_end must persist durably and flush in FIFO order after attach");
            check(sawDurableBeforeUpload.get(), "background session_end must be durable before upload");
            check(!sawCallerThreadIo.get(), "lifecycle dispatcher must never perform storage I/O on caller thread");
            long totalMs = (System.nanoTime() - startedNanos) / 1_000_000L;
            check(totalMs < 5_000L, "async lifecycle flow completed cleanly");
        } finally {
            tracker.close();
            client.tracker().close();
        }
    }

    private static void androidLifecycleDispatcherCoalescesCheckpointsAndSkipsStaleAfterBackground() throws Exception {
        List<Runnable> queued = new ArrayList<>();
        GameAlgoLifecycleDispatcher dispatcher = new GameAlgoLifecycleDispatcher(queued::add, () -> true);
        final int[] writes = { 0 };
        GameAlgoJournalStorage countingStorage = new GameAlgoJournalStorage() {
            final Map<String, String> values = new LinkedHashMap<>();
            final List<String> ops = new ArrayList<>();
            public String getItem(String key) { return values.get(key); }
            public void setItem(String key, String value) { writes[0]++; values.put(key, value); }
            public void removeItem(String key) { values.remove(key); ops.clear(); }
            public List<String> readJournalRecords(String key) { return new ArrayList<>(ops); }
            public void appendJournalRecord(String key, long sequence, String value) { writes[0]++; ops.add(value); }
            public void compactJournal(String key, String value) { writes[0]++; values.put(key, value); ops.clear(); }
        };
        GameAlgoClient client = new GameAlgoClient("ga_live_local_coalesce", "https://local.test", "test", null, 1, "android",
                req -> new GameAlgoHttpResponse(200, Collections.emptyMap(), "{\"ok\":true,\"accepted\":1}".getBytes(java.nio.charset.StandardCharsets.UTF_8)),
                (script, input) -> null, null, null, null, false);
        GameAlgoEventTracker tracker = new GameAlgoEventTracker(client, 100, 1000, 0, countingStorage, "queue");
        try {
            tracker.identify("user", "s-coalesce");
            tracker.setContextId("ctx-coalesce");
            java.lang.ref.WeakReference<GameAlgoEventTracker> ref = new java.lang.ref.WeakReference<>(tracker);
            java.util.concurrent.atomic.AtomicBoolean detached = new java.util.concurrent.atomic.AtomicBoolean(false);
            dispatcher.attach(tracker, ref, true, detached);
            while (!queued.isEmpty()) queued.remove(0).run();

            int afterAttach = writes[0];
            // Burst 4 foreground checkpoints before the worker drains: must coalesce to 1 write.
            dispatcher.dispatchCheckpoint(10_000L);
            dispatcher.dispatchCheckpoint(20_000L);
            dispatcher.dispatchCheckpoint(30_000L);
            dispatcher.dispatchCheckpoint(40_000L);
            check(queued.size() == 1, "queued checkpoints should coalesce into a single worker task");
            while (!queued.isEmpty()) queued.remove(0).run();
            check(writes[0] - afterAttach == 1, "coalesced foreground checkpoints should perform 1 write, got " + (writes[0] - afterAttach));

            // Queue a foreground checkpoint, then transition to background before draining.
            int beforeBg = writes[0];
            dispatcher.dispatchCheckpoint(50_000L);
            dispatcher.dispatchTransition(false, 51_000L, 51_000L);
            while (!queued.isEmpty()) queued.remove(0).run();
            check(writes[0] - beforeBg == 1, "stale pre-background checkpoint must be dropped, leaving 1 background write");
        } finally {
            tracker.close();
            client.tracker().close();
        }
    }

    private static void unchangedForegroundCheckpointSkipsRedundantJournalWrite() throws Exception {
        final int[] writes = { 0 };
        GameAlgoJournalStorage countingStorage = new GameAlgoJournalStorage() {
            final Map<String, String> values = new LinkedHashMap<>();
            final List<String> ops = new ArrayList<>();
            public String getItem(String key) { return values.get(key); }
            public void setItem(String key, String value) { writes[0]++; values.put(key, value); }
            public void removeItem(String key) { values.remove(key); ops.clear(); }
            public List<String> readJournalRecords(String key) { return new ArrayList<>(ops); }
            public void appendJournalRecord(String key, long sequence, String value) { writes[0]++; ops.add(value); }
            public void compactJournal(String key, String value) { writes[0]++; values.put(key, value); ops.clear(); }
        };
        GameAlgoLifecycleJournal journal = new GameAlgoLifecycleJournal(countingStorage, "journal", true, 1000);
        journal.activate(template("s-noop", "ctx-noop", 1_000L), 1_000L, false, Collections.emptyList());
        journal.checkpoint(11_000L);
        int afterFirst = writes[0];
        // Calling checkpoint again at the exact same timestamp with no state/duration change skips disk write.
        journal.checkpoint(11_000L);
        check(writes[0] == afterFirst, "unchanged foreground checkpoint should skip redundant journal write");
        // Advancing time persists normally.
        journal.checkpoint(21_000L);
        check(writes[0] == afterFirst + 1, "advancing checkpoint timestamp must still persist");
    }

    private static final class Memory implements GameAlgoCacheStorage {
        final Map<String, String> values = new ConcurrentHashMap<>();
        public String getItem(String key) { return values.get(key); }
        public void setItem(String key, String value) { values.put(key, value); }
        public void removeItem(String key) { values.remove(key); }
    }
}
