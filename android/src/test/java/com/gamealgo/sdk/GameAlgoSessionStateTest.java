package com.gamealgo.sdk;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArrayList;

final class GameAlgoSessionStateTest {
    static void runAll() throws Exception {
        pageDwellPhaseAndTrailAndBackgroundSnapshot();
        customStateCapsAndClear();
        sessionCountersAndNewSessionReset();
        processRestartCrashRecoveryCarriesLastState();
        previousPageSnapshotSeqAndSessionSeqPersistence();
        monotonicBackgroundIdleAutoRotatesSession();
    }

    private static final class MemoryStorage implements GameAlgoCacheStorage {
        final Map<String, String> values = new ConcurrentHashMap<>();

        @Override
        public String getItem(String key) { return values.get(key); }

        @Override
        public void setItem(String key, String value) { values.put(key, value); }

        @Override
        public void removeItem(String key) { values.remove(key); }
    }

    private static final class RecordingHttp implements GameAlgoHttpClient {
        final List<Map<String, Object>> uploadedEvents = new CopyOnWriteArrayList<>();
        final List<String> configSessionIds = new CopyOnWriteArrayList<>();

        @Override
        public GameAlgoHttpResponse send(GameAlgoHttpRequest request) throws IOException {
            String url = request.getUrl().toString();
            if (url.endsWith("/v1/config")) {
                try {
                    String rawBody = request.getBody() == null ? "{}" : new String(request.getBody(), StandardCharsets.UTF_8);
                    Map<String, Object> reqBody = GameAlgoJson.asObject(GameAlgoJson.parse(rawBody), "configReq");
                    if (reqBody.get("sessionId") instanceof String) {
                        configSessionIds.add((String) reqBody.get("sessionId"));
                    }
                } catch (GameAlgoException ignored) { /* best effort */ }
                String res = "{\"contextId\":\"ctx-android-state-" + configSessionIds.size() + "\",\"gameId\":\"game1\",\"environment\":\"live\",\"configVersion\":\"1\",\"ttlSeconds\":60,\"serverTime\":\"2026-01-01T00:00:00Z\",\"experiments\":[],\"configFiles\":[]}";
                return new GameAlgoHttpResponse(200, Collections.<String, String>emptyMap(), res.getBytes(StandardCharsets.UTF_8));
            }
            if (url.endsWith("/v1/events/batch")) {
                try {
                    String rawBody = request.getBody() == null ? "{}" : new String(request.getBody(), StandardCharsets.UTF_8);
                    Map<String, Object> body = GameAlgoJson.asObject(GameAlgoJson.parse(rawBody), "batch");
                    Object rawEvents = body.get("events");
                    if (rawEvents instanceof List) {
                        for (Object row : (List<?>) rawEvents) {
                            uploadedEvents.add(GameAlgoJson.asObject(row, "event"));
                        }
                    }
                    int count = rawEvents instanceof List ? ((List<?>) rawEvents).size() : 0;
                    String res = "{\"ok\":true,\"accepted\":" + count + "}";
                    return new GameAlgoHttpResponse(200, Collections.<String, String>emptyMap(), res.getBytes(StandardCharsets.UTF_8));
                } catch (GameAlgoException e) {
                    throw new IOException(e);
                }
            }
            return new GameAlgoHttpResponse(200, Collections.<String, String>emptyMap(), "{\"ok\":true}".getBytes(StandardCharsets.UTF_8));
        }
    }

    private static GameAlgoClient newClient(RecordingHttp http, MemoryStorage storage, String sessionId) {
        GameAlgoClient client = new GameAlgoClient(
                "ga_live_android_state_test",
                "https://state.test",
                GameAlgoClient.DEFAULT_SDK_VERSION,
                "1.0.0",
                "android",
                http,
                null,
                storage,
                null,
                null,
                new GameAlgoFetchConfigRequest("u-state").sessionId(sessionId).experimentIntegrationVersion(1),
                false
        );
        client.tracker().identify("u-state", sessionId);
        client.tracker().setContextId("ctx-android-state");
        client.tracker().enableLifecycle(true);
        return client;
    }

    @SuppressWarnings("unchecked")
    private static Map<String, Object> lastSessionEndPayload(RecordingHttp http, String sessionId) {
        for (int i = http.uploadedEvents.size() - 1; i >= 0; i--) {
            Map<String, Object> event = http.uploadedEvents.get(i);
            if ("session_end".equals(event.get("eventType"))
                    && (sessionId == null || sessionId.equals(event.get("sessionId")))) {
                return (Map<String, Object>) event.get("payload");
            }
        }
        return null;
    }

    private static void assertEq(Object actual, Object expected, String msg) {
        if (expected == null ? actual != null : !expected.equals(actual)) {
            throw new AssertionError(msg + ": expected=" + expected + ", actual=" + actual);
        }
    }

    private static void pageDwellPhaseAndTrailAndBackgroundSnapshot() throws Exception {
        RecordingHttp http = new RecordingHttp();
        MemoryStorage storage = new MemoryStorage();
        GameAlgoClient client = newClient(http, storage, "s-a1");
        try {
            long t = System.currentTimeMillis();
            GameAlgoEventTracker tracker = client.tracker();
            tracker.sampleSessionDuration(true, t);
            tracker.setPage("  loading  ", "loading");
            t += 1000L; tracker.sampleSessionDuration(true, t);
            tracker.setPage("home", "lobby");
            t += 1000L; tracker.sampleSessionDuration(true, t);
            tracker.setPage("home", "onboarding"); // repeat keeps dwell, updates phase
            t += 500L; tracker.sampleSessionDuration(true, t);
            tracker.setPage("shop"); // clears stale phase
            t += 500L; tracker.sampleSessionDuration(true, t);
            tracker.setPage("battle", "gameplay");
            t += 1000L; tracker.sampleSessionDuration(true, t);
            // Set ad page BEFORE backgrounding
            tracker.setPage("ad_revive", "monetization");
            t += 400L; tracker.sampleSessionDuration(true, t);
            tracker.observeLifecycle(false, t);
            tracker.flush();

            Map<String, Object> bgPayload = lastSessionEndPayload(http, "s-a1");
            if (bgPayload == null) throw new AssertionError("expected background session_end");
            assertEq(bgPayload.get("currentPage"), "ad_revive", "bg currentPage");
            assertEq(bgPayload.get("previousPage"), "battle", "bg previousPage");
            assertEq(bgPayload.get("playerPhase"), "monetization", "bg playerPhase");
            assertEq(((Number) bgPayload.get("currentPageDurationMs")).longValue(), 400L, "bg dwell");
            assertEq(bgPayload.get("pageTrail"), Arrays.asList("loading", "home", "shop", "battle", "ad_revive"), "bg pageTrail");

            // Background time does not accrue to currentPageDurationMs
            t += 20_000L; tracker.observeLifecycle(true, t);
            t += 600L; tracker.sampleSessionDuration(true, t);
            tracker.setPage("settlement", "settlement");
            t += 700L; tracker.sampleSessionDuration(true, t);
            tracker.trackSessionEnd();
            tracker.flush();

            Map<String, Object> endPayload = lastSessionEndPayload(http, "s-a1");
            assertEq(endPayload.get("currentPage"), "settlement", "end currentPage");
            assertEq(endPayload.get("previousPage"), "ad_revive", "end previousPage");
            assertEq(endPayload.get("playerPhase"), "settlement", "end playerPhase");
            assertEq(((Number) endPayload.get("currentPageDurationMs")).longValue(), 700L, "end dwell");
            assertEq(endPayload.get("pageTrail"), Arrays.asList("home", "shop", "battle", "ad_revive", "settlement"), "end pageTrail max 5");
        } finally {
            client.tracker().close();
        }
    }

    @SuppressWarnings("unchecked")
    private static void customStateCapsAndClear() throws Exception {
        RecordingHttp http = new RecordingHttp();
        MemoryStorage storage = new MemoryStorage();
        GameAlgoClient client = newClient(http, storage, "s-a2");
        try {
            Map<String, Object> patch = new LinkedHashMap<>();
            patch.put("gold", 420);
            patch.put("is_vip", true);
            patch.put("longText", repeat('a', 80));
            patch.put("bad_nan", Double.NaN);
            patch.put("bad_nested", Collections.singletonMap("x", 1));
            patch.put("1invalid", "no");
            client.setSessionState(patch);
            client.tracker().trackSessionEnd();
            client.tracker().flush();

            Map<String, Object> p1 = lastSessionEndPayload(http, "s-a2");
            Map<String, Object> c1 = (Map<String, Object>) p1.get("customState");
            assertEq(((Number) c1.get("gold")).intValue(), 420, "gold");
            assertEq(c1.get("is_vip"), Boolean.TRUE, "is_vip");
            assertEq(c1.get("longText"), repeat('a', 64), "truncated longText");
            assertEq(c1.size(), 3, "invalid entries skipped");

            client.tracker().newSession("s-a2-b");
            client.tracker().setContextId("ctx-android-state");
            Map<String, Object> heavy = new LinkedHashMap<>();
            for (int i = 1; i <= 16; i++) heavy.put("p_" + i, repeat('中', 30));
            client.setSessionState(heavy);
            client.tracker().trackSessionEnd();
            client.tracker().flush();

            Map<String, Object> p2 = lastSessionEndPayload(http, "s-a2-b");
            Map<String, Object> c2 = (Map<String, Object>) p2.get("customState");
            int bytes = GameAlgoJson.stringify(c2).getBytes(StandardCharsets.UTF_8).length;
            if (bytes > 1024) throw new AssertionError("customState exceeded 1024 bytes: " + bytes);

            client.clearSessionState();
            client.tracker().newSession("s-a2-c");
            client.tracker().setContextId("ctx-android-state");
            client.setSessionState(Collections.<String, Object>singletonMap("temp", 1));
            client.clearSessionState(Collections.singletonList("temp"));
            client.tracker().trackSessionEnd();
            client.tracker().flush();
            Map<String, Object> p3 = lastSessionEndPayload(http, "s-a2-c");
            assertEq(p3.get("customState"), null, "cleared customState omitted");
        } finally {
            client.tracker().close();
        }
    }

    @SuppressWarnings("unchecked")
    private static void sessionCountersAndNewSessionReset() throws Exception {
        RecordingHttp http = new RecordingHttp();
        MemoryStorage storage = new MemoryStorage();
        GameAlgoClient client = newClient(http, storage, "s-a3");
        try {
            client.setPage("battle", "gameplay");
            client.setSessionState(Collections.<String, Object>singletonMap("score", 77));
            client.tracker().trackLevelStart(Collections.<String, Object>singletonMap("level_attempt_id", "a1"));
            Map<String, Object> win = new LinkedHashMap<>();
            win.put("level_attempt_id", "a1"); win.put("result", "win");
            client.tracker().trackLevelEnd(win);
            client.tracker().trackLevelStart(Collections.<String, Object>singletonMap("level_attempt_id", "a2"));
            Map<String, Object> lose = new LinkedHashMap<>();
            lose.put("level_attempt_id", "a2"); lose.put("result", "lose");
            client.tracker().trackLevelEnd(lose);
            client.tracker().trackAdPlacement("gap_0123456789abcdef0123456789abcdef", 0.25, "admob");
            client.tracker().trackPurchase("sku1", 6.0, "CNY", null);

            client.tracker().newSession("s-a3-next");
            client.tracker().setContextId("ctx-android-state");
            client.tracker().trackSessionEnd();
            client.tracker().flush();

            Map<String, Object> oldPayload = lastSessionEndPayload(http, "s-a3");
            Map<String, Object> counters = (Map<String, Object>) oldPayload.get("sessionCounters");
            assertEq(((Number) counters.get("levelsStarted")).intValue(), 2, "levelsStarted");
            assertEq(((Number) counters.get("levelsCompleted")).intValue(), 1, "levelsCompleted");
            assertEq(((Number) counters.get("levelsFailed")).intValue(), 1, "levelsFailed");
            assertEq(((Number) counters.get("adsViewed")).intValue(), 1, "adsViewed");
            assertEq(((Number) counters.get("purchases")).intValue(), 1, "purchases");
            assertEq(oldPayload.get("currentPage"), "battle", "old currentPage");

            Map<String, Object> newPayload = lastSessionEndPayload(http, "s-a3-next");
            assertEq(newPayload.get("currentPage"), null, "reset currentPage");
            assertEq(newPayload.get("sessionCounters"), null, "reset sessionCounters");
            assertEq(newPayload.get("customState"), null, "reset customState");
        } finally {
            client.tracker().close();
        }
    }

    @SuppressWarnings("unchecked")
    private static void processRestartCrashRecoveryCarriesLastState() throws Exception {
        RecordingHttp http1 = new RecordingHttp();
        MemoryStorage storage = new MemoryStorage();
        GameAlgoClient first = newClient(http1, storage, "s-crash-a");
        long t = System.currentTimeMillis();
        first.tracker().sampleSessionDuration(true, t);
        first.setPage("boss_room", "gameplay");
        first.setSessionState(Collections.<String, Object>singletonMap("hp", 30));
        first.tracker().trackLevelStart(Collections.<String, Object>singletonMap("level_attempt_id", "b1"));
        t += 1000L; first.tracker().sampleSessionDuration(true, t);
        first.tracker().checkpointLifecycle(t);
        first.tracker().close();

        RecordingHttp http2 = new RecordingHttp();
        GameAlgoClient second = newClient(http2, storage, "s-crash-b");
        try {
            second.tracker().flush();
            Map<String, Object> recovered = lastSessionEndPayload(http2, "s-crash-a");
            if (recovered == null) throw new AssertionError("expected process_restart recovery session_end");
            assertEq(recovered.get("reason"), "process_restart", "recovery reason");
            assertEq(recovered.get("currentPage"), "boss_room", "recovered currentPage");
            assertEq(recovered.get("playerPhase"), "gameplay", "recovered playerPhase");
            assertEq(((Number) recovered.get("currentPageDurationMs")).longValue(), 1000L, "recovered dwell");
            assertEq(((Map<String, Object>) recovered.get("customState")).get("hp"), 30L, "recovered customState hp");
            assertEq(((Number) ((Map<String, Object>) recovered.get("sessionCounters")).get("levelsStarted")).intValue(), 1, "recovered levelsStarted");
            assertEq(((Number) recovered.get("snapshotSeq")).intValue(), 1, "recovered snapshotSeq");
            assertEq(((Number) recovered.get("sessionSeq")).intValue(), 1, "recovered sessionSeq");
        } finally {
            second.tracker().close();
        }
    }

    private static void previousPageSnapshotSeqAndSessionSeqPersistence() throws Exception {
        RecordingHttp http1 = new RecordingHttp();
        MemoryStorage storage = new MemoryStorage();
        GameAlgoClient first = newClient(http1, storage, "s-seq-1");
        try {
            long t = 1_000_000L;
            long mono = 50_000L;
            first.tracker().sampleSessionDuration(true, t);
            first.setPage("home", "lobby");
            t += 1000L; mono += 1000L; first.tracker().sampleSessionDuration(true, t);
            // Background #1 -> snapshotSeq=1, sessionSeq=1, no previousPage yet
            first.tracker().observeLifecycle(false, t, mono);
            first.tracker().flush();
            Map<String, Object> bg1 = lastSessionEndPayload(http1, "s-seq-1");
            assertEq(bg1.get("currentPage"), "home", "bg1 currentPage");
            assertEq(bg1.get("previousPage"), null, "bg1 previousPage absent with 1 page");
            assertEq(((Number) bg1.get("snapshotSeq")).intValue(), 1, "bg1 snapshotSeq");
            assertEq(((Number) bg1.get("sessionSeq")).intValue(), 1, "bg1 sessionSeq");

            // Short foreground resume (< 30 min) -> explicit end gets snapshotSeq=2, previousPage=home
            t += 60_000L; mono += 60_000L;
            first.tracker().observeLifecycle(true, t, mono);
            first.setPage("battle", "gameplay");
            first.tracker().trackSessionEnd();
            first.tracker().flush();
            Map<String, Object> explicit1 = lastSessionEndPayload(http1, "s-seq-1");
            assertEq(explicit1.get("currentPage"), "battle", "explicit1 currentPage");
            assertEq(explicit1.get("previousPage"), "home", "explicit1 previousPage");
            assertEq(((Number) explicit1.get("snapshotSeq")).intValue(), 2, "explicit1 snapshotSeq");
            assertEq(((Number) explicit1.get("sessionSeq")).intValue(), 1, "explicit1 sessionSeq");

            // newSession resets snapshotSeq to 1 and increments persisted sessionSeq to 2
            first.tracker().newSession("s-seq-2");
            first.tracker().setContextId("ctx-android-state");
            first.tracker().trackSessionEnd();
            first.tracker().flush();
            Map<String, Object> s2 = lastSessionEndPayload(http1, "s-seq-2");
            assertEq(((Number) s2.get("snapshotSeq")).intValue(), 1, "s2 snapshotSeq resets");
            assertEq(((Number) s2.get("sessionSeq")).intValue(), 2, "s2 sessionSeq increments");
        } finally {
            first.tracker().close();
        }

        // Cold restart sharing storage continues sessionSeq at 3
        RecordingHttp http2 = new RecordingHttp();
        GameAlgoClient second = newClient(http2, storage, "s-seq-3");
        try {
            second.tracker().trackSessionEnd();
            second.tracker().flush();
            Map<String, Object> s3 = lastSessionEndPayload(http2, "s-seq-3");
            assertEq(((Number) s3.get("snapshotSeq")).intValue(), 1, "s3 snapshotSeq");
            assertEq(((Number) s3.get("sessionSeq")).intValue(), 3, "s3 persisted sessionSeq");
        } finally {
            second.tracker().close();
        }
    }

    private static void monotonicBackgroundIdleAutoRotatesSession() throws Exception {
        RecordingHttp http = new RecordingHttp();
        MemoryStorage storage = new MemoryStorage();
        GameAlgoClient client = newClient(http, storage, "s-idle-1");
        try {
            long wall = 2_000_000L;
            long mono = 100_000L;
            client.tracker().sampleSessionDuration(true, wall);
            client.setPage("lobby", "lobby");

            // Background with huge wall-clock jump (+45 min) but monotonic elapsed only 5 min -> must NOT rotate
            client.tracker().observeLifecycle(false, wall, mono);
            client.tracker().observeLifecycle(true, wall + 45L * 60_000L, mono + 5L * 60_000L);
            assertEq(client.tracker().currentSessionId(), "s-idle-1", "wall clock jump must not trigger idle rotation");

            // Backward monotonic jump (defensive guard) -> must NOT rotate
            wall += 45L * 60_000L; mono += 5L * 60_000L;
            client.tracker().observeLifecycle(false, wall, mono);
            client.tracker().observeLifecycle(true, wall - 60_000L, mono - 60_000L);
            assertEq(client.tracker().currentSessionId(), "s-idle-1", "backward clock must not trigger idle rotation");

            // Monotonic elapsed >= 30 min -> MUST rotate without emitting redundant new_session end, and refresh config
            client.tracker().observeLifecycle(false, wall, mono);
            client.tracker().flush();
            int oldSessionEndsBefore = 0;
            for (Map<String, Object> e : http.uploadedEvents) {
                if ("session_end".equals(e.get("eventType")) && "s-idle-1".equals(e.get("sessionId"))) oldSessionEndsBefore++;
            }

            client.tracker().observeLifecycle(true, wall + 30L * 60_000L, mono + 30L * 60_000L);
            String rotatedSession = client.tracker().currentSessionId();
            if ("s-idle-1".equals(rotatedSession)) {
                throw new AssertionError("expected automatic session rotation after 30 min monotonic background idle");
            }

            // Wait briefly for async config refresh to bind the rotated session
            long deadline = System.currentTimeMillis() + 3000L;
            while (!http.configSessionIds.contains(rotatedSession) && System.currentTimeMillis() < deadline) {
                Thread.sleep(10L);
            }
            if (!http.configSessionIds.contains(rotatedSession)) {
                throw new AssertionError("expected async /v1/config refresh for auto-rotated session " + rotatedSession);
            }

            // Verify no redundant reason=new_session end was added for s-idle-1
            client.tracker().flush();
            int oldSessionEndsAfter = 0;
            for (Map<String, Object> e : http.uploadedEvents) {
                if ("session_end".equals(e.get("eventType")) && "s-idle-1".equals(e.get("sessionId"))) {
                    oldSessionEndsAfter++;
                    @SuppressWarnings("unchecked")
                    Map<String, Object> p = (Map<String, Object>) e.get("payload");
                    if ("new_session".equals(p.get("reason"))) {
                        throw new AssertionError("must not emit redundant new_session end after background snapshot");
                    }
                }
            }
            assertEq(oldSessionEndsAfter, oldSessionEndsBefore, "no extra session_end emitted for s-idle-1");

            // New session emits sessionSeq=2 and snapshotSeq=1
            client.tracker().trackSessionEnd();
            client.tracker().flush();
            Map<String, Object> rotatedEnd = lastSessionEndPayload(http, rotatedSession);
            if (rotatedEnd == null) throw new AssertionError("expected session_end for rotated session");
            assertEq(((Number) rotatedEnd.get("sessionSeq")).intValue(), 2, "rotated sessionSeq");
            assertEq(((Number) rotatedEnd.get("snapshotSeq")).intValue(), 1, "rotated snapshotSeq");
        } finally {
            client.tracker().close();
        }
    }

    private static String repeat(char ch, int count) {
        StringBuilder sb = new StringBuilder(count);
        for (int i = 0; i < count; i++) sb.append(ch);
        return sb.toString();
    }
}
