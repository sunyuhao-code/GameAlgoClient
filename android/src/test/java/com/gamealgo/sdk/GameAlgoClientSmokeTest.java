package com.gamealgo.sdk;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Paths;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CopyOnWriteArrayList;

public final class GameAlgoClientSmokeTest {
    public static void main(String[] args) throws Exception {
        runAll();
    }

    private static void runAll() throws Exception {
        GameAlgoLifecycleTest.runAll();
        testSharedProtocolFixtureDecodesAndUsesImmutableScriptVersion();
        testExperimentIntegrationVersionValidation();
        testFetchConfigSendsHeadersAndCaches();
        testOldUserClassificationSurvivesRestarts();
        testFetchConfigFile();
        testLiveOps();
        testConstructorPreloadsConfigFilesAndExposesLocalExecutorAndConfigReaders();
        testExecutorExecutesPreloadedScriptAgainstLocalSnapshot();
        testConstructorRestoresPersistedSnapshotThenStillRefreshes();
        testConstructorGeneratesAndReusesAnonymousUserId();
        testConstructorBackfillsCreatedAtForPersistedLegacyUserId();
        testFirstInitRegistrationCalibratesFromServerTime();
        testConfigureAdjustServerCallbackParamsUsesGameAlgoIdentity();
        testUploadEventsFillsDefaults();
        testSetAttributionPostsOnceUntilItChanges();
        testSetAttributionNormalizesAdjustNoConsentAsUnknown();
        testContextIdentifierSettersAppendIndependentMappingRecords();
        testTrackerBuffersEventsUntilContextIsReady();
        testTrackerKeepsOldSessionOwnershipUntilContextArrives();
        testNewSessionClosesFlushesAndPersistsTheOldSession();
        testTrackerPersistsAfterThreeFailuresAndRestoresAfterRestart();
        testMilestoneAddsRegistrationElapsedTimeAndDeduplicatesPerDataVersion();
        testTrackerQueuesAndFlushesEvents();
        testTrackerLimitsCustomEventsAndReportsGuardDiagnostic();
        testTrackerAppliesDownloadedContextQuotaAndExemptsRevenue();
        testCustomEventsPreservePayload();
        testTrackAdPlacementSharedContract();
        testDDAControllerPersistsBehaviorWindowAndReturnsDecision();
    }

    private static void testSharedProtocolFixtureDecodesAndUsesImmutableScriptVersion() throws Exception {
        String config = new String(Files.readAllBytes(Paths.get("../protocol/fixtures/config-response.json")), StandardCharsets.UTF_8);
        String script = new String(Files.readAllBytes(Paths.get("../protocol/fixtures/script-fixture.js")), StandardCharsets.UTF_8);
        FakeHttpClient httpClient = new FakeHttpClient();
        httpClient.enqueue(jsonResponse(config));
        httpClient.enqueue(jsonResponse("{}"));
        httpClient.enqueue(new GameAlgoHttpResponse(
                200,
                headers("application/javascript"),
                script.getBytes(StandardCharsets.UTF_8)
        ));
        GameAlgoClient client = new GameAlgoClient(
                "ga_live_test_key_0123456789abcdef",
                "https://gamealgo.test",
                "fixture",
                null,
                "android",
                httpClient,
                new FakeScriptRuntime(),
                null,
                null,
                GameAlgoLogger.console(),
                new GameAlgoFetchConfigRequest("fixture-user").experimentIntegrationVersion(1)
        );

        client.ready().get();
        GameAlgoExecutionResult result = client.executor("difficulty").execute(new LinkedHashMap<String, Object>());
        check(result != null, "shared fixture script should execute");
        check(((Number) GameAlgoJson.readPath(result.getPayload(), "level")).intValue() == 2, "shared fixture config should decode");
        check("https://gamealgo.test/v1/scripts/sv_fixture_001".equals(httpClient.requests.get(2).getUrl().toString()),
                "shared fixture must load the immutable script version URL");
    }

    private static void testExperimentIntegrationVersionValidation() {
        for (int invalid : new int[] { 0, -1, -42 }) {
            boolean requestRejected = false;
            try {
                new GameAlgoFetchConfigRequest("u1").experimentIntegrationVersion(invalid);
            } catch (IllegalArgumentException error) {
                requestRejected = error.getMessage() != null
                        && error.getMessage().contains("experimentIntegrationVersion must be a positive integer");
            }
            check(requestRejected, "request should reject experimentIntegrationVersion=" + invalid);

            boolean clientRejected = false;
            try {
                new GameAlgoClient("ga_live_test_key_0123456789abcdef", "https://gamealgo.test", invalid);
            } catch (IllegalArgumentException error) {
                clientRejected = error.getMessage() != null
                        && error.getMessage().contains("experimentIntegrationVersion must be a positive integer");
            }
            check(clientRejected, "client should reject experimentIntegrationVersion=" + invalid);

            boolean facadeRejected = false;
            try {
                GameAlgo.init("ga_live_test_key_0123456789abcdef", "https://gamealgo.test", invalid);
            } catch (IllegalArgumentException error) {
                facadeRejected = error.getMessage() != null
                        && error.getMessage().contains("experimentIntegrationVersion must be a positive integer");
            }
            check(facadeRejected, "GameAlgo.init should reject experimentIntegrationVersion=" + invalid);
        }

        for (GameAlgoFetchConfigRequest invalidRequest : new GameAlgoFetchConfigRequest[] { null, new GameAlgoFetchConfigRequest("u1") }) {
            boolean missingRejected = false;
            try {
                new GameAlgoClient(
                        "ga_live_test_key_0123456789abcdef",
                        "https://gamealgo.test",
                        "1.0.0",
                        null,
                        "android",
                        new FakeHttpClient(),
                        new FakeScriptRuntime(),
                        null,
                        null,
                        null,
                        invalidRequest,
                        false
                );
            } catch (IllegalArgumentException error) {
                missingRejected = error.getMessage() != null
                        && error.getMessage().contains("experimentIntegrationVersion must be a positive integer");
            }
            check(missingRejected, "client should reject missing experimentIntegrationVersion in initialRequest");
        }
    }

    private static void testFetchConfigSendsHeadersAndCaches() throws Exception {
        FakeHttpClient httpClient = new FakeHttpClient();
        httpClient.enqueue(jsonResponse(configJsonWithQuota("v1")));
        GameAlgoClient client = new GameAlgoClient(
                "ga_live_test_key_0123456789abcdef",
                "https://gamealgo.test",
                "1.0.0",
                null,
                "android",
                httpClient,
                new FakeScriptRuntime(),
                null,
                null,
                GameAlgoLogger.console(),
                new GameAlgoFetchConfigRequest(null).experimentIntegrationVersion(7),
                false
        );

        GameAlgoConfigResponse first = client.fetchConfig("u1");
        GameAlgoConfigResponse second = client.fetchConfig("u1");

        check("Mahjong".equals(first.getGameId()), "gameId should decode");
        check("v1".equals(second.getConfigVersion()), "configVersion should decode");
        check(first.getEventQuota() != null, "event quota should decode");
        check(first.getEventQuota().getOrdinaryEventLimit() == 2, "ordinary event limit should decode");
        check(first.getEventQuota().getExemptEventTypes().equals(Arrays.asList("purchase", "ad_view")),
                "quota exemptions should decode");
        check(httpClient.requests.size() == 1, "config should be cached");
        GameAlgoHttpRequest request = httpClient.requests.get(0);
        check("ga_live_test_key_0123456789abcdef".equals(request.getHeaders().get("X-GameAlgo-Key")), "game key header should be sent");
        check(GameAlgoHttpMethod.POST.equals(request.getMethod()), "config should use POST");
        check("https://gamealgo.test/v1/config".equals(request.getUrl().toString()), "config URL should match Protocol v1");
        Map<String, Object> requestBody = requestBody(request);
        check("u1".equals(requestBody.get("userId")), "config body should include userId");
        check(requestBody.get("userCreatedAt") == null, "first-init config body should omit userCreatedAt");
        check(requestBody.get("userCreatedLocalAt") == null, "first-init config body should omit userCreatedLocalAt");
        check("2026-05-28T10:00:00.000Z".equals(client.userIdentity().getUserCreatedAt()), "userIdentity should calibrate userCreatedAt from serverTime");
        check(isLocalTimestamp(requestBody.get("createdLocalAt")), "config body should include createdLocalAt with offset");
        check(requestBody.get("sessionId") instanceof String && ((String) requestBody.get("sessionId")).length() > 0, "config body should include sessionId");
        check("android".equals(requestBody.get("platform")), "config body should include platform");
        check("1.0.0".equals(requestBody.get("sdkVersion")), "config body should include sdkVersion");
        check(((Number) requestBody.get("experimentIntegrationVersion")).intValue() == 7, "config body should inherit the initialized experimentIntegrationVersion");
        check(Boolean.FALSE.equals(requestBody.get("isDebug")), "config body should default isDebug=false");
        Map<String, Object> device = GameAlgoJson.asObject(requestBody.get("device"), "device");
        String runtime = (String) device.get("runtime");
        check("android".equals(runtime) || "java".equals(runtime), "config body should include default device runtime");
        if ("java".equals(runtime)) {
            check(device.get("javaVersion") instanceof String, "Java fallback context should include java version");
        }
    }

    private static void testOldUserClassificationSurvivesRestarts() throws Exception {
        for (boolean first : new boolean[] { true, false }) {
            MemoryCacheStorage storage = new MemoryCacheStorage();
            Boolean[] inputs = { null, first, !first, null };
            for (int index = 0; index < inputs.length; index++) {
                FakeHttpClient http = new FakeHttpClient();
                http.enqueue(jsonResponse(configJson("v1")));
                GameAlgoClient client = new GameAlgoClient(
                        "ga_live_old_user_contract", "https://gamealgo.test", "test", null, "android",
                        http, new FakeScriptRuntime(), storage, null, null,
                        new GameAlgoFetchConfigRequest("old-user").experimentIntegrationVersion(1).isOldUser(inputs[index]), false);
                client.fetchConfig("old-user");
                Map<String, Object> body = requestBody(http.requests.get(0));
                if (index == 0) check(!body.containsKey("isOldUser"), "omitted old-user flag stays absent");
                else check(Boolean.valueOf(first).equals(body.get("isOldUser")), "first explicit old-user flag survives restart");
                client.tracker().close();
            }
        }
    }

    private static void testLiveOps() throws Exception {
        FakeHttpClient http = new FakeHttpClient();
        GameAlgoClient client = new GameAlgoClient("ga_live_test_key_0123456789abcdef", "https://gamealgo.test/prefix",
                "1.0", null, 1, "android", http, new FakeScriptRuntime(), null, null, GameAlgoLogger.console(), false);
        for (int i = 0; i < 8; ++i) {
            http.enqueue(new GameAlgoHttpResponse(200, new LinkedHashMap<>(), "{}".getBytes(StandardCharsets.UTF_8)));
        }
        client.getLiveOpsState(null, "v 1", null);
        client.syncLiveOpsPlayer(null, "session");
        client.listLiveOpsMail("session");
        client.claimLiveOpsMail("a/b", "session");
        client.redeemLiveOpsCode("gift", "session");
        client.submitLiveOpsFeedback(new LinkedHashMap<>(), "session");
        client.recordLiveOpsLedger(new LinkedHashMap<>(), "session");
        client.reportLiveOpsCrash(new LinkedHashMap<>());
        String[] routes = {"state?platform=android&clientBuild=v+1", "players/sync", "mail", "mail/a%2Fb/claim",
                "redeem", "feedback", "ledger", "crashes"};
        for (int i = 0; i < routes.length; ++i) {
            GameAlgoHttpRequest req = http.requests.get(i);
            check(req.getUrl().toString().equals("https://gamealgo.test/prefix/v1/liveops/" + routes[i]), "Live Ops URL");
            String token = req.getHeaders().get("X-GameAlgo-Cloud-Token");
            check(i == 0 || i == 7 ? token == null : "session".equals(token), "Live Ops credential scope");
            check(req.getHeaders().containsKey("X-GameAlgo-Key"), "Live Ops SDK key");
        }
        check("{}".equals(new String(http.requests.get(3).getBody(), StandardCharsets.UTF_8)), "claim body");
        try {
            client.redeemLiveOpsCode("a", " ");
            throw new AssertionError("missing session");
        } catch (GameAlgoException expected) {
            check(http.requests.size() == 8, "missing token must not send");
        }
    }

    private static void testFetchConfigFile() throws Exception {
        FakeHttpClient httpClient = new FakeHttpClient();
        Map<String, String> headers = new LinkedHashMap<>();
        headers.put("content-type", "application/json; charset=utf-8");
        headers.put("etag", "\"sha256:test\"");
        httpClient.enqueue(new GameAlgoHttpResponse(
                200,
                headers,
                "{\"difficulty\":\"normal\"}\n".getBytes(StandardCharsets.UTF_8)
        ));
        GameAlgoClient client = new GameAlgoClient(
                "ga_live_test_key_0123456789abcdef",
                "https://gamealgo.test",
                "1.0.0",
                null,
                1,
                "android",
                httpClient,
                new FakeScriptRuntime(),
                null,
                null,
                GameAlgoLogger.console(),
                false
        );

        GameAlgoConfigFile file = client.fetchConfigFile("gameplay.json");

        check("gameplay.json".equals(file.getName()), "file name should decode");
        check("\"sha256:test\"".equals(file.getEtag()), "etag should decode");
        check("{\"difficulty\":\"normal\"}\n".equals(file.getContent()), "content should decode");
        check("https://gamealgo.test/v1/config-files/gameplay.json".equals(httpClient.requests.get(0).getUrl().toString()), "config file URL should match Protocol v1");
    }

    private static void testDDAControllerPersistsBehaviorWindowAndReturnsDecision() throws Exception {
        FakeHttpClient httpClient = new FakeHttpClient();
        httpClient.enqueue(jsonResponse(configJsonWithExperimentConfig(
                "level_dda",
                "assist",
                "{\"adjustment\":\"decrease\"}"
        )));
        MemoryCacheStorage storage = new MemoryCacheStorage();
        GameAlgoClient client = new GameAlgoClient(
                "ga_live_test_key_0123456789abcdef",
                "https://gamealgo.test",
                "1.0.0",
                null,
                1,
                "android",
                httpClient,
                new FakeScriptRuntime(),
                storage,
                "dda-test-cache",
                GameAlgoLogger.console(),
                false
        );
        client.fetchConfig("u1");

        GameAlgoDDAController dda = client.dda("level_dda", 2);
        dda.recordBehavior("level_failed");
        dda.recordBehavior("item_used", 2);
        dda.completeStep("level-1");
        dda.completeStep("level-2");
        dda.recordBehavior("mistake");

        Map<String, Object> behavior = GameAlgoJson.asObject(dda.snapshot().get("behavior"), "behavior");
        check(((Number) behavior.get("completedSteps")).intValue() == 2, "DDA should count completed steps");
        check(((Number) GameAlgoJson.asObject(behavior.get("recent"), "recent").get("level_failed")).doubleValue() == 1, "DDA should aggregate recent behavior");
        check(dda.decide().getAdjustment() == GameAlgoDDAAdjustment.DECREASE, "DDA should return experiment decision");

        GameAlgoDDAController restored = new GameAlgoDDAController(
                client.executor("level_dda"), storage, "dda-test-cache:dda:level_dda", 2, null
        );
        Map<String, Object> restoredBehavior = GameAlgoJson.asObject(restored.snapshot().get("behavior"), "behavior");
        check(((Number) GameAlgoJson.asObject(restoredBehavior.get("lifetime"), "lifetime").get("item_used")).doubleValue() == 2, "DDA should restore lifetime behavior");
    }

    private static void testConstructorPreloadsConfigFilesAndExposesLocalExecutorAndConfigReaders() throws Exception {
        FakeHttpClient httpClient = new FakeHttpClient();
        httpClient.enqueue(jsonResponse("{"
                + "\"contextId\":\"ctx-1\","
                + "\"gameId\":\"Mahjong\","
                + "\"environment\":\"live\","
                + "\"configVersion\":\"v1\","
                + "\"ttlSeconds\":60,"
                + "\"serverTime\":\"2026-05-28T10:00:00.000Z\","
                + "\"experiments\":[{"
                + "\"key\":\"level_generator\","
                + "\"experimentId\":\"exp-level-generator-001\","
                + "\"variant\":\"variant-a\","
                + "\"config\":{\"difficulty\":\"hard\",\"spawnRate\":0.7}"
                + "}],"
                + "\"configFiles\":[{"
                + "\"name\":\"gameplay.json\","
                + "\"url\":\"https://gamealgo.test/v1/config-files/gameplay.json\","
                + "\"hash\":\"sha256:test\""
                + "}]"
                + "}"));
        httpClient.enqueue(jsonResponse("{\"ads\":{\"rewarded\":{\"enabled\":false}},\"economy\":{\"startCoins\":120}}"));
        GameAlgoClient client = new GameAlgoClient(
                "ga_live_test_key_0123456789abcdef",
                "https://gamealgo.test",
                "1.0.0",
                null,
                "android",
                httpClient,
                new FakeScriptRuntime(),
                null,
                null,
                GameAlgoLogger.console(),
                new GameAlgoFetchConfigRequest("u1").experimentIntegrationVersion(1)
        );
        GameAlgoExperimentExecutor executor = client.executor("level_generator");

        client.ready().get();

        check(executor.isReady(), "executor should be ready after initialization");
        check("variant-a".equals(executor.variant("control")), "variant should decode");
        check("hard".equals(executor.string("difficulty", "normal")), "executor config should decode");
        check(Math.abs(executor.number("spawnRate", 0) - 0.7) < 0.0001, "executor number config should decode");
        check(!client.config().bool("ads.rewarded.enabled", true, "gameplay.json"), "config bool should decode");
        check(client.config().integer("economy.startCoins", 0) == 120, "config int should decode");
        check(httpClient.requests.size() == 2, "constructor should fetch config and preload file");
    }

    private static void testExecutorExecutesPreloadedScriptAgainstLocalSnapshot() throws Exception {
        String script = "function execute(input) { return { payload: input.config, diagnostics: input.meta }; }";
        FakeHttpClient httpClient = new FakeHttpClient();
        httpClient.enqueue(jsonResponse("{"
                + "\"contextId\":\"ctx-1\","
                + "\"gameId\":\"Mahjong\","
                + "\"environment\":\"live\","
                + "\"configVersion\":\"v1\","
                + "\"ttlSeconds\":60,"
                + "\"serverTime\":\"2026-05-28T10:00:00.000Z\","
                + "\"experiments\":[{"
                + "\"key\":\"level_generator\","
                + "\"experimentId\":\"exp-level-generator-001\","
                + "\"variant\":\"variant-a\","
                + "\"config\":{\"difficulty\":\"hard\"},"
                + "\"script\":{\"versionId\":\"sv_level_generator\",\"name\":\"level-generator.js\",\"url\":\"/v1/scripts/sv_level_generator\",\"hash\":\"" + sha256(script) + "\"}"
                + "}],"
                + "\"configFiles\":[]"
                + "}"));
        httpClient.enqueue(new GameAlgoHttpResponse(
                200,
                headers("text/plain; charset=utf-8"),
                script.getBytes(StandardCharsets.UTF_8)
        ));
        GameAlgoClient client = new GameAlgoClient(
                "ga_live_test_key_0123456789abcdef",
                "https://gamealgo.test",
                "1.0.0",
                null,
                "android",
                httpClient,
                new FakeScriptRuntime(),
                null,
                null,
                GameAlgoLogger.console(),
                new GameAlgoFetchConfigRequest("u1").experimentIntegrationVersion(1)
        );

        client.ready().get();
        GameAlgoExecutionResult result = client.executor("level_generator").execute(new LinkedHashMap<String, Object>());

        check(result != null, "script result should be available");
        check("hard".equals(GameAlgoJson.readPath(result.getPayload(), "difficulty")), "script payload should decode");
        check("u1".equals(GameAlgoJson.readPath(result.getDiagnostics(), "userId")), "script meta should include userId");
    }

    private static void testConstructorRestoresPersistedSnapshotThenStillRefreshes() throws Exception {
        MemoryCacheStorage cache = new MemoryCacheStorage();
        FakeHttpClient firstHttpClient = new FakeHttpClient();
        firstHttpClient.enqueue(jsonResponse("{"
                + "\"contextId\":\"ctx-1\","
                + "\"gameId\":\"Mahjong\","
                + "\"environment\":\"live\","
                + "\"configVersion\":\"cached-v1\","
                + "\"ttlSeconds\":60,"
                + "\"serverTime\":\"2026-05-28T10:00:00.000Z\","
                + "\"experiments\":[{"
                + "\"key\":\"level_generator\","
                + "\"experimentId\":\"exp-level-generator-001\","
                + "\"variant\":\"variant-a\","
                + "\"config\":{\"difficulty\":\"cached-hard\"}"
                + "}],"
                + "\"configFiles\":[{\"name\":\"gameplay.json\",\"url\":\"https://gamealgo.test/v1/config-files/gameplay.json\",\"hash\":\"sha256:test\"}]"
                + "}"));
        firstHttpClient.enqueue(jsonResponse("{\"difficulty\":\"cached\"}"));
        GameAlgoClient first = new GameAlgoClient(
                "ga_live_test_key_0123456789abcdef",
                "https://gamealgo.test",
                "1.0.0",
                null,
                "android",
                firstHttpClient,
                new FakeScriptRuntime(),
                cache,
                "test-cache",
                GameAlgoLogger.console(),
                new GameAlgoFetchConfigRequest("u1").experimentIntegrationVersion(1)
        );
        first.ready().get();

        FakeHttpClient secondHttpClient = new FakeHttpClient();
        secondHttpClient.enqueueError(new java.io.IOException("offline"));
        GameAlgoClient second = new GameAlgoClient(
                "ga_live_test_key_0123456789abcdef",
                "https://gamealgo.test",
                "1.0.0",
                null,
                "android",
                secondHttpClient,
                new FakeScriptRuntime(),
                cache,
                "test-cache",
                GameAlgoLogger.console(),
                new GameAlgoFetchConfigRequest("u1").experimentIntegrationVersion(1)
        );
        second.ready().get();

        check("variant-a".equals(second.executor("level_generator").variant("control")), "cached variant should restore");
        check("cached".equals(second.config().string("difficulty", "", "gameplay.json")), "cached file should restore");
        check(secondHttpClient.requests.size() == 1, "constructor should still try to refresh");
    }

    private static void testConstructorGeneratesAndReusesAnonymousUserId() throws Exception {
        MemoryCacheStorage cache = new MemoryCacheStorage();
        FakeHttpClient firstHttpClient = new FakeHttpClient();
        firstHttpClient.enqueue(jsonResponse(configJson("v1")));
        GameAlgoClient first = new GameAlgoClient(
                "ga_live_test_key_0123456789abcdef",
                "https://gamealgo.test",
                "1.0.0",
                null,
                1,
                "android",
                firstHttpClient,
                new FakeScriptRuntime(),
                cache,
                "test-cache"
        );

        first.ready().get();
        String firstUserId = first.userId();

        FakeHttpClient secondHttpClient = new FakeHttpClient();
        secondHttpClient.enqueue(jsonResponse(configJson("v2")));
        GameAlgoClient second = new GameAlgoClient(
                "ga_live_test_key_0123456789abcdef",
                "https://gamealgo.test",
                "1.0.0",
                null,
                1,
                "android",
                secondHttpClient,
                new FakeScriptRuntime(),
                cache,
                "test-cache"
        );
        second.ready().get();

        check(firstUserId.length() > 0, "anonymous user id should be generated");
        check(firstUserId.equals(second.userId()), "anonymous user id should be persisted");
        check(firstUserId.equals(requestBody(firstHttpClient.requests.get(0)).get("userId")), "first config request should use generated user id");
        check(firstUserId.equals(requestBody(secondHttpClient.requests.get(0)).get("userId")), "second config request should reuse generated user id");
    }

    private static void testConfigureAdjustServerCallbackParamsUsesGameAlgoIdentity() throws Exception {
        MemoryCacheStorage cache = new MemoryCacheStorage();
        cache.setItem("gamealgo_user_id", "u1");
        cache.setItem("gamealgo_user_created_at", "2026-05-28T10:00:00.000Z");
        GameAlgoClient client = new GameAlgoClient(
                "ga_live_test_key_0123456789abcdef",
                "https://gamealgo.test",
                "1.0.0",
                null,
                1,
                "android",
                new FakeHttpClient(),
                new FakeScriptRuntime(),
                cache,
                "test-cache",
                GameAlgoLogger.console(),
                false
        );

        Map<String, String> params = new LinkedHashMap<>();
        client.configureAdjustServerCallbackParams(params::put);

        check("u1".equals(params.get("gamealgo_user_id")), "adjust callback params should include gamealgo user id");
        check("2026-05-28T10:00:00.000Z".equals(params.get("gamealgo_user_created_at")), "adjust callback params should include gamealgo user created at");
    }

    private static void testUploadEventsFillsDefaults() throws Exception {
        FakeHttpClient httpClient = new FakeHttpClient();
        httpClient.enqueue(jsonResponse("{\"ok\":true,\"accepted\":1}"));
        GameAlgoClient client = new GameAlgoClient(
                "ga_live_test_key_0123456789abcdef",
                "https://gamealgo.test",
                "1.2.3",
                "4.5.6",
                1,
                "android",
                httpClient,
                new FakeScriptRuntime(),
                null,
                null,
                GameAlgoLogger.console(),
                false
        );

        GameAlgoEventBatchResponse response = client.uploadEvents(Arrays.asList(
                new GameAlgoEvent("ctx-1", "u1", "s1", "session_start")
        ));
        Map<String, Object> body = GameAlgoJson.asObject(
                GameAlgoJson.parse(new String(httpClient.requests.get(0).getBody(), StandardCharsets.UTF_8)),
                "body"
        );
        List<Object> events = GameAlgoJson.asArray(body.get("events"), "events");
        Map<String, Object> event = GameAlgoJson.asObject(events.get(0), "events[]");

        check(response.getAccepted() == 1, "accepted should decode");
        check("ctx-1".equals(event.get("contextId")), "contextId should be preserved");
        check(Boolean.FALSE.equals(event.get("isDebug")), "isDebug should default false");
        check(event.get("timestamp") instanceof String, "timestamp should default");
        check(isLocalTimestamp(event.get("createdLocalAt")), "createdLocalAt should default with offset");
        check(GameAlgoJson.asObject(event.get("payload"), "payload").isEmpty(), "payload should default empty");
    }

    private static void testSetAttributionPostsOnceUntilItChanges() throws Exception {
        String expectedHash = sha256("{\"attributedAt\":\"2026-05-28T09:59:00.000Z\",\"attribution\":{\"campaign\":\"launch\",\"network\":\"facebook\"},\"platform\":\"android\",\"provider\":\"adjust\",\"status\":\"attributed\"}");
        FakeHttpClient httpClient = new FakeHttpClient();
        httpClient.enqueue(jsonResponse("{\"ok\":true,\"accepted\":1,\"attributionHash\":\"" + expectedHash + "\"}"));
        MemoryCacheStorage cache = new MemoryCacheStorage();
        GameAlgoClient client = new GameAlgoClient(
                "ga_live_test_key_0123456789abcdef",
                "https://gamealgo.test",
                "1.0.0",
                null,
                1,
                "android",
                httpClient,
                new FakeScriptRuntime(),
                cache,
                null,
                GameAlgoLogger.console(),
                false
        );
        Map<String, Object> attribution = new LinkedHashMap<>();
        attribution.put("network", "facebook");
        attribution.put("campaign", "launch");

        GameAlgoUserAttributionResponse first = client.setAttribution(
                new GameAlgoUserAttribution("adjust", attribution)
                        .userId("u1")
                        .attributedAt("2026-05-28T09:59:00.000Z")
        );
        Map<String, Object> attributionSame = new LinkedHashMap<>();
        attributionSame.put("campaign", "launch");
        attributionSame.put("network", "facebook");
        GameAlgoUserAttributionResponse second = client.setAttribution(
                new GameAlgoUserAttribution("adjust", attributionSame)
                        .userId("u1")
                        .attributedAt("2026-05-28T09:59:00.000Z")
        );

        Map<String, Object> body = requestBody(httpClient.requests.get(0));
        check(first.getAccepted() == 1, "first attribution sync should upload");
        check(second.getAccepted() == 0, "second attribution sync should be ack cache hit");
        check(expectedHash.equals(first.getAttributionHash()), "attribution hash should decode");
        check(httpClient.requests.size() == 1, "attribution should not upload twice");
        check("https://gamealgo.test/v1/attribution".equals(httpClient.requests.get(0).getUrl().toString()), "attribution URL should match Protocol v1");
        check("u1".equals(body.get("userId")), "attribution body should include userId");
        check("android".equals(body.get("platform")), "attribution body should include platform");
        check("adjust".equals(body.get("provider")), "attribution body should include provider");
        check("facebook".equals(GameAlgoJson.asObject(body.get("attribution"), "attribution").get("network")), "attribution body should include fields");
    }

    private static void testSetAttributionNormalizesAdjustNoConsentAsUnknown() throws Exception {
        FakeHttpClient httpClient = new FakeHttpClient();
        httpClient.enqueue(jsonResponse("{\"ok\":true,\"accepted\":1,\"attributionHash\":\"sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\"}"));
        GameAlgoClient client = new GameAlgoClient(
                "ga_live_test_key_0123456789abcdef",
                "https://gamealgo.test",
                "1.0.0",
                null,
                1,
                "android",
                httpClient,
                new FakeScriptRuntime(),
                null,
                null,
                GameAlgoLogger.console(),
                false
        );
        Map<String, Object> attribution = new LinkedHashMap<>();
        attribution.put("tracker_token", "unattr");
        attribution.put("network", "No User Consent");
        attribution.put("tracker_name", "No User Consent");

        client.setAttribution(
                new GameAlgoUserAttribution("adjust", attribution)
                        .status("attributed")
                        .userId("u1")
        );

        Map<String, Object> body = requestBody(httpClient.requests.get(0));
        check("unknown".equals(body.get("status")), "no-consent attribution should be unknown");
    }

    private static void testContextIdentifierSettersAppendIndependentMappingRecords() throws Exception {
        String adjustHash = sha256("{\"identifierType\":\"adjust_adid\",\"identifierValue\":\"adjust-1\"}");
        String firebaseHash = sha256("{\"identifierType\":\"firebase_app_instance_id\",\"identifierValue\":\"firebase-1\"}");
        String gaidHash = sha256("{\"identifierType\":\"gaid\",\"identifierValue\":null}");
        String oaidHash = "sha256:fc3d2407e71b11411eaf40d5af3718fdd28280dc6b399de879311d0688fa0d6c";
        String clearOaidHash = sha256("{\"identifierType\":\"oaid\",\"identifierValue\":null}");
        FakeHttpClient httpClient = new FakeHttpClient();
        httpClient.enqueue(jsonResponse(configJson("v1")));
        httpClient.enqueue(jsonResponse("{\"ok\":true,\"accepted\":1,\"identifierHash\":\"" + adjustHash + "\"}"));
        httpClient.enqueue(jsonResponse("{\"ok\":true,\"accepted\":1,\"identifierHash\":\"" + adjustHash + "\"}"));
        httpClient.enqueue(jsonResponse("{\"ok\":true,\"accepted\":1,\"identifierHash\":\"" + firebaseHash + "\"}"));
        httpClient.enqueue(jsonResponse("{\"ok\":true,\"accepted\":1,\"identifierHash\":\"" + gaidHash + "\"}"));
        httpClient.enqueue(jsonResponse("{\"ok\":true,\"accepted\":1,\"identifierHash\":\"" + oaidHash + "\"}"));
        for (int index = 0; index < 3; index++) httpClient.enqueue(jsonResponse("{\"ok\":true,\"accepted\":1,\"identifierHash\":\"" + clearOaidHash + "\"}"));
        MemoryCacheStorage cache = new MemoryCacheStorage();
        GameAlgoClient client = new GameAlgoClient(
                "ga_live_test_key_0123456789abcdef",
                "https://gamealgo.test/algo_sdk",
                "1.0.0",
                null,
                1,
                "android",
                httpClient,
                new FakeScriptRuntime(),
                cache,
                null,
                GameAlgoLogger.console(),
                false
        );

        client.fetchConfig("u1");
        GameAlgoContextIdentifierResponse first = client.setAdjustAdid("adjust-1");
        GameAlgoContextIdentifierResponse duplicate = client.setAdjustAdid("adjust-1");
        client.setFirebaseAppInstanceId("firebase-1");
        client.setGoogleAdvertisingId("00000000-0000-0000-0000-000000000000");
        client.setOaid("oaid-device", "2026-10-26T00:00:00.000Z");
        client.setOaid(null);
        client.setOaid("00000000000000000000000000000000");
        client.setOaid("00000000-0000-0000-0000-000000000000");

        check(first.getAccepted() == 1, "first context identifier should upload");
        check(duplicate.getAccepted() == 1, "repeated context identifier should append another mapping record");
        check(httpClient.requests.size() == 9, "config plus eight identifier requests should be sent");
        List<String> types = new ArrayList<>();
        for (int index = 1; index < httpClient.requests.size(); index++) {
            GameAlgoHttpRequest request = httpClient.requests.get(index);
            check("https://gamealgo.test/algo_sdk/v1/context-identifiers".equals(request.getUrl().toString()), "context identifier URL should match Protocol v1");
            types.add((String) requestBody(request).get("identifierType"));
        }
        check(types.equals(Arrays.asList("adjust_adid", "adjust_adid", "firebase_app_instance_id", "gaid", "oaid", "oaid", "oaid", "oaid")), "identifier records should upload independently");
        Map<String, Object> adjustBody = requestBody(httpClient.requests.get(1));
        Map<String, Object> gaidBody = requestBody(httpClient.requests.get(4));
        check("ctx-1".equals(adjustBody.get("contextId")), "context identifier should include current contextId");
        check("u1".equals(adjustBody.get("userId")), "context identifier should include GameAlgo userId");
        check(gaidBody.containsKey("identifierValue") && gaidBody.get("identifierValue") == null, "zero GAID should become a deletion");
        Map<String, Object> oaidBody = requestBody(httpClient.requests.get(5));
        check(oaidBody.get("identifierValue").equals("oaid-device") && oaidBody.get("identifierHash").equals(oaidHash), "OAID is reported verbatim with a protocol-compatible hash");
        check(oaidBody.get("observedAt").equals("2026-10-26T00:00:00.000Z"), "preserve observedAt");
        for (int index = 6; index < 9; index++) check(requestBody(httpClient.requests.get(index)).get("identifierValue") == null, "unavailable OAIDs clear the mapping");
        httpClient.enqueue(jsonResponse("{\"ok\":true,\"accepted\":1}"));
        client.tracker().newSession("identifier-next");
        client.tracker().flush();
        try { client.setOaid("next-oaid"); throw new AssertionError("an old context must not be used for the new session"); }
        catch (GameAlgoException expected) { check(expected.getMessage().contains("context is not ready"), "name the missing context"); }
        client.tracker().close();
    }

    private static void testTrackerBuffersEventsUntilContextIsReady() throws Exception {
        FakeHttpClient httpClient = new FakeHttpClient();
        httpClient.enqueue(jsonResponse("{\"ok\":true,\"accepted\":1}"));
        GameAlgoClient client = new GameAlgoClient(
                "ga_live_test_key_0123456789abcdef",
                "https://gamealgo.test",
                "1.2.3",
                "4.5.6",
                1,
                "android",
                httpClient,
                new FakeScriptRuntime(),
                null,
                null,
                GameAlgoLogger.console(),
                false
        );

        client.tracker().identify("u1", "s1", "2026-05-28T10:00:00.000Z");
        Map<String, Object> payload = new LinkedHashMap<>();
        payload.put("level", 3);
        check(client.tracker().trackLevelEnd(payload), "tracker should queue before context is ready");
        client.tracker().flush();
        check(httpClient.requests.isEmpty(), "flush should wait for context id");

        client.tracker().setContextId("ctx-1");
        client.tracker().flush();

        Map<String, Object> body = GameAlgoJson.asObject(
                GameAlgoJson.parse(new String(httpClient.requests.get(0).getBody(), StandardCharsets.UTF_8)),
                "body"
        );
        List<Object> events = GameAlgoJson.asArray(body.get("events"), "events");
        Map<String, Object> event = GameAlgoJson.asObject(events.get(0), "events[]");
        check("ctx-1".equals(event.get("contextId")), "tracker should fill context id at flush");
        check("level_end".equals(event.get("eventType")), "tracker should preserve event type");
        client.tracker().close();
    }

    private static void testTrackerKeepsOldSessionOwnershipUntilContextArrives() throws Exception {
        SessionEventHttpClient httpClient = new SessionEventHttpClient();
        GameAlgoClient client = new GameAlgoClient(
                "ga_live_test_key_0123456789abcdef",
                "https://gamealgo.test",
                "1.2.3",
                "4.5.6",
                1,
                "android",
                httpClient,
                new FakeScriptRuntime(),
                null,
                null,
                GameAlgoLogger.console(),
                false
        );

        GameAlgoEventTracker tracker = client.tracker();
        tracker.identify("u1", "session-1", "2026-05-28T10:00:00.000Z");
        check(tracker.track("old_unbound"), "old session event should initially queue");

        tracker.newSession();
        String session2 = tracker.currentSessionId();
        tracker.setContextId("ctx-2");
        check(tracker.track("bound_session_2"), "bound session event should queue");

        tracker.newSession();
        String session3 = tracker.currentSessionId();
        check(tracker.track("new_unbound"), "new session event should queue before context is ready");
        tracker.setContextId("ctx-3");
        tracker.flush();

        List<Object> events = httpClient.uploaded;
        check(events.size() == 3, "bound old gameplay, its automatic end and current gameplay should upload");
        Map<String, Object> first = GameAlgoJson.asObject(events.get(0), "events[0]");
        Map<String, Object> second = GameAlgoJson.asObject(events.get(1), "events[1]");
        check("bound_session_2".equals(first.get("eventType")), "unbound event from session 1 should be dropped");
        check("ctx-2".equals(first.get("contextId")) && session2.equals(first.get("sessionId")),
                "bound event should preserve its original context and session");
        check("session_end".equals(second.get("eventType")), "session 2 should be automatically ended");
        check("ctx-2".equals(second.get("contextId")) && session2.equals(second.get("sessionId")),
                "automatic end should keep its old ownership");
        Map<String, Object> third = GameAlgoJson.asObject(events.get(2), "events[2]");
        check("new_unbound".equals(third.get("eventType")), "current session event should remain queued");
        check("ctx-3".equals(third.get("contextId")) && session3.equals(third.get("sessionId")),
                "current session event should bind only to the current context");
        tracker.bindSessionContext("session-1", "ctx-1");
        tracker.flush();
        check(events.size() == 5, "unbound old gameplay and its end should remain available for original-context recovery");
        for (Object value : events.subList(3, 5)) {
            Map<String, Object> event = GameAlgoJson.asObject(value, "old event");
            check("session-1".equals(event.get("sessionId")) && "ctx-1".equals(event.get("contextId")),
                    "late context must bind only its original session");
        }
        tracker.close();
    }

    private static void testNewSessionClosesFlushesAndPersistsTheOldSession() throws Exception {
        SessionEventHttpClient http = new SessionEventHttpClient();
        http.offline = true;
        GameAlgoClient client = new GameAlgoClient(
                "ga_live_test_key_0123456789abcdef", "https://gamealgo.test", "1.2.3", "4.5.6", 1,
 "android",
                http, new FakeScriptRuntime(), null, null, GameAlgoLogger.console(), false);
        MemoryCacheStorage storage = new MemoryCacheStorage();
        GameAlgoEventTracker tracker = new GameAlgoEventTracker(client, 100, 1000, 0, storage, "rotation-events");
        tracker.identify("old-user", "old", null, "old-account");
        tracker.setDebug(true);
        tracker.setContextId("old-context");
        tracker.newSession("old");
        check(http.attempted.isEmpty(), "same session ID must not create an end or flush");
        tracker.newSession("new");
        check("new".equals(tracker.currentSessionId()), "network failure must not prevent the local switch");
        try { tracker.flush(); } catch (GameAlgoException expected) { /* offline */ }
        String persisted = storage.getItem("rotation-events");
        Map<String, Object> end = GameAlgoJson.asObject(GameAlgoJson.parse(persisted), "session_end");
        check("session_end".equals(end.get("eventType")), "rotation should persist its end before the third failure");
        check("old".equals(end.get("sessionId")) && "old-context".equals(end.get("contextId")), "old ownership retained");
        check("old-user".equals(end.get("userId")) && "old-account".equals(end.get("accountUserId")), "old identities retained");
        Map<String, Object> payload = GameAlgoJson.asObject(end.get("payload"), "payload");
        check("new_session".equals(payload.get("reason")), "automatic end reason is explicit");
        check(((Number) payload.get("sessionDurationMs")).longValue() >= 0, "duration must be nonnegative");
        http.offline = false;
        tracker.flush();
        check(http.uploaded.size() == 1, "recovery should upload one old end");
        check(end.get("eventId").equals(GameAlgoJson.asObject(http.uploaded.get(0), "end").get("eventId")), "retry retains event ID");
        tracker.setContextId("new-context");
        tracker.trackSessionEnd();
        tracker.flush();
        tracker.newSession("third");
        tracker.flush();
        check(http.uploaded.size() == 2, "already-ended old session must not gain another end on rotation");
        check(storage.getItem("rotation-events") == null, "ACKed ends must be removed from storage");
        tracker.close();
        client.tracker().close();
    }

    private static void testTrackerPersistsAfterThreeFailuresAndRestoresAfterRestart() throws Exception {
        MemoryCacheStorage storage = new MemoryCacheStorage();
        FakeHttpClient failingHttpClient = new FakeHttpClient();
        failingHttpClient.enqueueError(new java.io.IOException("offline-1"));
        failingHttpClient.enqueueError(new java.io.IOException("offline-2"));
        failingHttpClient.enqueueError(new java.io.IOException("offline-3"));
        GameAlgoClient failingClient = new GameAlgoClient(
                "ga_live_test_key_0123456789abcdef",
                "https://gamealgo.test",
                "1.0.0",
                null,
                1,
                "android",
                failingHttpClient,
                new FakeScriptRuntime(),
                null,
                null,
                GameAlgoLogger.console(),
                false
        );
        GameAlgoEventTracker firstTracker = new GameAlgoEventTracker(
                failingClient, 100, 1000, 0L, storage, "test-event-queue"
        );
        firstTracker.identify("anonymous-user", "session-1", "2026-05-28T10:00:00.000Z", "account-user");
        firstTracker.setContextId("ctx-1");
        Map<String, Object> payload = new LinkedHashMap<>();
        payload.put("level", 7);
        check(firstTracker.trackLevelEnd(payload), "tracker should queue the event before failures");

        for (int attempt = 0; attempt < 3; attempt += 1) {
            try {
                firstTracker.flush();
                throw new AssertionError("flush should fail while transport is offline");
            } catch (GameAlgoException expected) {
                // The third failure persists the full unsent queue.
            }
        }
        String jsonl = storage.getItem("test-event-queue");
        check(jsonl != null && jsonl.length() > 0, "third failure should persist JSONL");
        Map<String, Object> persisted = GameAlgoJson.asObject(GameAlgoJson.parse(jsonl), "persisted event");
        check("ctx-1".equals(persisted.get("contextId")), "persisted event should retain contextId");
        check("account-user".equals(persisted.get("accountUserId")), "persisted event should retain account identity");
        firstTracker.close();

        FakeHttpClient recoveredHttpClient = new FakeHttpClient();
        recoveredHttpClient.enqueue(jsonResponse("{\"ok\":true,\"accepted\":1}"));
        GameAlgoClient recoveredClient = new GameAlgoClient(
                "ga_live_test_key_0123456789abcdef",
                "https://gamealgo.test",
                "1.0.0",
                null,
                1,
                "android",
                recoveredHttpClient,
                new FakeScriptRuntime(),
                null,
                null,
                GameAlgoLogger.console(),
                false
        );
        GameAlgoEventTracker restoredTracker = new GameAlgoEventTracker(
                recoveredClient, 100, 1000, 0L, storage, "test-event-queue"
        );
        restoredTracker.flush();
        Map<String, Object> recoveredBody = requestBody(recoveredHttpClient.requests.get(0));
        List<Object> recoveredEvents = GameAlgoJson.asArray(recoveredBody.get("events"), "events");
        check(recoveredEvents.size() == 1, "restarted tracker should upload the persisted event once");
        check(storage.getItem("test-event-queue") == null, "successful ACK should clear persisted JSONL");
        restoredTracker.close();
    }

    private static void testMilestoneAddsRegistrationElapsedTimeAndDeduplicatesPerDataVersion() throws Exception {
        MemoryCacheStorage storage = new MemoryCacheStorage();
        FakeHttpClient httpClient = new FakeHttpClient();
        httpClient.enqueue(jsonResponse("{\"ok\":true,\"accepted\":1}"));
        GameAlgoClient client = new GameAlgoClient(
                "ga_live_test_key_0123456789abcdef",
                "https://gamealgo.test",
                "1.0.0",
                null,
                1,
                "android",
                httpClient,
                new FakeScriptRuntime(),
                null,
                null,
                GameAlgoLogger.console(),
                false
        );
        String registeredAt = GameAlgoClient.isoTimestamp(new java.util.Date(System.currentTimeMillis() - 5000L));
        GameAlgoEventTracker first = new GameAlgoEventTracker(
                client, 100, 1000, 0L, storage, "milestone-event-queue"
        );
        first.identify("u1", "s1", registeredAt);
        first.setContextId("ctx-v1");
        Map<String, Object> payload = new LinkedHashMap<>();
        payload.put("milestoneType", "ignored");
        payload.put("milestonePoint", "ignored");
        payload.put("elapsedSinceRegistrationMs", 999999L);
        check(first.trackMilestone("new_user", "完成引导", payload), "first milestone should queue");
        check(!first.trackMilestone("new_user", "完成引导", payload), "duplicate milestone should be suppressed");
        first.flush();

        Map<String, Object> body = requestBody(httpClient.requests.get(0));
        Map<String, Object> event = GameAlgoJson.asObject(
                GameAlgoJson.asArray(body.get("events"), "events").get(0),
                "event"
        );
        Map<String, Object> uploadedPayload = GameAlgoJson.asObject(event.get("payload"), "payload");
        check("milestone".equals(event.get("eventType")), "trackMilestone should upload milestone");
        check("new_user".equals(uploadedPayload.get("milestoneType")), "trackMilestone should own milestoneType");
        check("完成引导".equals(uploadedPayload.get("milestonePoint")), "trackMilestone should own milestonePoint");
        long elapsed = ((Number) uploadedPayload.get("elapsedSinceRegistrationMs")).longValue();
        check(elapsed >= 4000L && elapsed <= 7000L, "milestone should derive elapsed time from registration");
        check(storage.getItem("milestone-event-queue:milestones") != null,
                "milestone dedupe state should persist");
        first.close();

        GameAlgoEventTracker restored = new GameAlgoEventTracker(
                client, 100, 1000, 0L, storage, "milestone-event-queue"
        );
        restored.identify("u1", "s2", registeredAt);
        restored.setContextId("ctx-v1-restored");
        check(!restored.trackMilestone("new_user", "完成引导", payload), "persisted milestone should remain deduplicated");
        restored.newSession();
        restored.setContextId("ctx-v2");
        check(!restored.trackMilestone("new_user", "完成引导", payload), "milestone should stay deduplicated after a data version switch");
        restored.close();
    }

    private static void testConstructorBackfillsCreatedAtForPersistedLegacyUserId() throws Exception {
        FakeHttpClient httpClient = new FakeHttpClient();
        httpClient.enqueue(jsonResponse(configJson("v1")));
        MemoryCacheStorage cache = new MemoryCacheStorage();
        cache.setItem("gamealgo_user_id", "legacy-user");
        GameAlgoClient client = new GameAlgoClient(
                "ga_live_test_key_0123456789abcdef",
                "https://gamealgo.test",
                "1.0.0",
                null,
                1,
                "android",
                httpClient,
                new FakeScriptRuntime(),
                cache,
                "test-cache"
        );

        client.ready().get();
        check("legacy-user".equals(client.userId()), "legacy user id should be reused");
        check("2026-05-28T10:00:00.000Z".equals(cache.getItem("gamealgo_user_created_at")), "legacy user createdAt should be backfilled from serverTime");
        check(isLocalTimestamp(cache.getItem("gamealgo_user_created_local_at")), "legacy user local createdAt should be backfilled");
        Map<String, Object> requestBody = requestBody(httpClient.requests.get(0));
        check("legacy-user".equals(requestBody.get("userId")), "config should use legacy user id");
        check(requestBody.get("userCreatedAt") == null, "initial config should omit userCreatedAt until calibrated");
        check(requestBody.get("userCreatedLocalAt") == null, "initial config should omit userCreatedLocalAt until calibrated");
    }

    private static void testFirstInitRegistrationCalibratesFromServerTime() throws Exception {
        MemoryCacheStorage cache = new MemoryCacheStorage();
        FakeHttpClient failedHttp = new FakeHttpClient();
        failedHttp.enqueueError(new java.io.IOException("offline"));
        GameAlgoClient offlineClient = new GameAlgoClient(
                "ga_live_test_key_0123456789abcdef",
                "https://gamealgo.test",
                "1.0.0",
                null,
                "android",
                failedHttp,
                new FakeScriptRuntime(),
                cache,
                "test-cache-server-time",
                GameAlgoLogger.console(),
                new GameAlgoFetchConfigRequest(null).experimentIntegrationVersion(1),
                false
        );
        boolean threw = false;
        try {
            offlineClient.fetchConfig();
        } catch (GameAlgoException expected) {
            threw = true;
        }
        check(threw, "offline config fetch should throw");
        check("".equals(offlineClient.userIdentity().getUserCreatedAt()), "offline first init must not lock device clock");
        check(cache.getItem("gamealgo_user_created_at") == null, "offline first init must not persist userCreatedAt");
        Map<String, String> preAdjust = new LinkedHashMap<>();
        offlineClient.configureAdjustServerCallbackParams(preAdjust::put);
        check(preAdjust.containsKey("gamealgo_user_id"), "pre-calibration Adjust params should include user id");
        check(!preAdjust.containsKey("gamealgo_user_created_at"), "pre-calibration Adjust params should omit empty userCreatedAt");

        FakeHttpClient onlineHttp = new FakeHttpClient();
        onlineHttp.enqueue(jsonResponse(configJson("v1")));
        onlineHttp.enqueue(jsonResponse(configJson("v2")));
        GameAlgoClient onlineClient = new GameAlgoClient(
                "ga_live_test_key_0123456789abcdef",
                "https://gamealgo.test",
                "1.0.0",
                null,
                "android",
                onlineHttp,
                new FakeScriptRuntime(),
                cache,
                "test-cache-server-time",
                GameAlgoLogger.console(),
                new GameAlgoFetchConfigRequest(null).experimentIntegrationVersion(1),
                false
        );
        onlineClient.fetchConfig();
        Map<String, Object> firstBody = requestBody(onlineHttp.requests.get(0));
        check(firstBody.get("userCreatedAt") == null, "first online config should omit userCreatedAt");
        check("2026-05-28T10:00:00.000Z".equals(onlineClient.userIdentity().getUserCreatedAt()), "online config should calibrate userCreatedAt from serverTime");
        check("2026-05-28T10:00:00.000Z".equals(cache.getItem("gamealgo_user_created_at")), "calibrated userCreatedAt should be persisted");

        onlineClient.fetchConfig(new GameAlgoFetchConfigRequest(null).experimentIntegrationVersion(1).forceRefresh(true));
        Map<String, Object> secondBody = requestBody(onlineHttp.requests.get(1));
        check("2026-05-28T10:00:00.000Z".equals(secondBody.get("userCreatedAt")), "subsequent config should send persisted serverTime registration");
    }

    private static void testTrackerQueuesAndFlushesEvents() throws Exception {
        FakeHttpClient httpClient = new FakeHttpClient();
        httpClient.enqueue(jsonResponse(configJsonWithExperiment("v1")));
        httpClient.enqueue(jsonResponse("{\"ok\":true,\"accepted\":2}"));
        GameAlgoClient client = new GameAlgoClient(
                "ga_live_test_key_0123456789abcdef",
                "https://gamealgo.test",
                "1.2.3",
                "4.5.6",
                "android",
                httpClient,
                new FakeScriptRuntime(),
                null,
                null,
                GameAlgoLogger.console(),
                new GameAlgoFetchConfigRequest("u1").experimentIntegrationVersion(1)
        );

        client.ready().get();
        client.tracker().setDebug(true);
        Map<String, Object> payload = new LinkedHashMap<>();
        payload.put("level", 3);
        check(client.tracker().trackLevelEnd(payload), "tracker should enqueue level_end");
        Map<String, Object> sessionEndPayload = new LinkedHashMap<>();
        sessionEndPayload.put("reason", "background");
        check(client.tracker().trackSessionEnd(sessionEndPayload), "tracker should enqueue session_end");
        client.tracker().flush();

        Map<String, Object> body = GameAlgoJson.asObject(
                GameAlgoJson.parse(new String(httpClient.requests.get(1).getBody(), StandardCharsets.UTF_8)),
                "body"
        );
        List<Object> events = GameAlgoJson.asArray(body.get("events"), "events");
        Map<String, Object> first = GameAlgoJson.asObject(events.get(0), "events[]");
        Map<String, Object> second = GameAlgoJson.asObject(events.get(1), "events[]");

        check(httpClient.requests.size() == 2, "tracker flush should upload one event batch");
        check("https://gamealgo.test/v1/events/batch".equals(httpClient.requests.get(1).getUrl().toString()), "tracker should post to events batch");
        check(events.size() == 2, "tracker should upload queued events together");
        check("level_end".equals(first.get("eventType")), "tracker should upload level_end");
        check("ctx-1".equals(first.get("contextId")), "tracker should attach contextId");
        check("u1".equals(first.get("userId")), "tracker should use identified user");
        check(first.get("sessionId").equals(second.get("sessionId")), "tracker should keep session id");
        check(Boolean.TRUE.equals(first.get("isDebug")), "tracker should preserve debug flag");
        check(isLocalTimestamp(first.get("createdLocalAt")), "tracker should record local event time");
        Map<String, Object> firstPayload = GameAlgoJson.asObject(first.get("payload"), "payload");
        check(((Number) firstPayload.get("level")).doubleValue() == 3.0, "tracker should preserve payload value");
        check("session_end".equals(second.get("eventType")), "tracker should upload session_end");
        Map<String, Object> secondPayload = GameAlgoJson.asObject(second.get("payload"), "payload");
        check("background".equals(secondPayload.get("reason")), "session_end should preserve reason");
        check(secondPayload.get("sessionDurationMs") instanceof Number && ((Number) secondPayload.get("sessionDurationMs")).longValue() >= 0L, "session_end should include duration from initialization");
        client.tracker().close();
    }

    private static void testCustomEventsPreservePayload() throws Exception {
        FakeHttpClient httpClient = new FakeHttpClient();
        httpClient.enqueue(jsonResponse(configJsonWithExperiment("v1")));
        httpClient.enqueue(jsonResponse("{\"ok\":true,\"accepted\":1}"));
        GameAlgoClient client = new GameAlgoClient(
                "ga_live_test_key_0123456789abcdef",
                "https://gamealgo.test",
                "1.0.0",
                null,
                "android",
                httpClient,
                new FakeScriptRuntime(),
                null,
                null,
                GameAlgoLogger.console(),
                new GameAlgoFetchConfigRequest("u1").experimentIntegrationVersion(1)
        );

        client.ready().get();
        Map<String, Object> payload = new LinkedHashMap<>();
        payload.put("button", "start");
        payload.put("value", 2);
        check(client.tracker().trackEvent("custom_action", payload), "custom event should enqueue");
        client.tracker().flush();

        Map<String, Object> body = GameAlgoJson.asObject(
                GameAlgoJson.parse(new String(httpClient.requests.get(1).getBody(), StandardCharsets.UTF_8)),
                "body"
        );
        List<Object> events = GameAlgoJson.asArray(body.get("events"), "events");
        Map<String, Object> event = GameAlgoJson.asObject(events.get(0), "events[]");
        Map<String, Object> eventPayload = GameAlgoJson.asObject(event.get("payload"), "payload");

        check("_custom_action".equals(event.get("eventType")), "custom event should be prefixed");
        check("start".equals(eventPayload.get("button")), "custom string payload should be preserved");
        check(((Number) eventPayload.get("value")).doubleValue() == 2.0, "custom numeric payload should be preserved");
        client.tracker().close();
    }

    private static void testTrackAdPlacementSharedContract() throws Exception {
        Map<String, Object> fixture = GameAlgoJson.asObject(GameAlgoJson.parse(new String(Files.readAllBytes(Paths.get("../protocol/fixtures/ad-placement-event.json")), StandardCharsets.UTF_8)), "fixture");
        String id = (String) fixture.get("adPlacementId");
        FakeHttpClient httpClient = new FakeHttpClient();
        List<Object> invalidIds = GameAlgoJson.asArray(fixture.get("invalidIds"), "invalidIds");
        httpClient.enqueue(jsonResponse(configJson("v1")));
        httpClient.enqueue(jsonResponse("{\"ok\":true,\"accepted\":" + (3 + invalidIds.size() + 1) + "}"));
        GameAlgoClient client = new GameAlgoClient("ga_live_test_key_0123456789abcdef", "https://gamealgo.test", "1.0.0", null, "android", httpClient, new FakeScriptRuntime(), null, null, GameAlgoLogger.console(), new GameAlgoFetchConfigRequest("u1").experimentIntegrationVersion(1));
        client.ready().get();
        check(!client.tracker().trackAdPlacement(id, Double.NaN), "NaN must not enqueue");
        check(!client.tracker().trackAdPlacement(id, Double.POSITIVE_INFINITY), "infinite revenue must not enqueue");
        Map<String, Object> payload = GameAlgoJson.asObject(fixture.get("payload"), "payload");
        check(client.tracker().trackAdPlacement(id, ((Number) fixture.get("revenue")).doubleValue(), (String) fixture.get("network"), payload), "registered placement must enqueue");
        check(client.tracker().trackAdPlacement(id, 0), "zero revenue ID-only overload must enqueue");
        check(client.tracker().trackAdPlacement(id, 0, "admob"), "network overload must enqueue");
        for (Object invalid : invalidIds) check(client.tracker().trackAdPlacement((String) invalid, 0), "invalid ID must enqueue with fallback");
        check(client.tracker().trackAdPlacement(null, 0), "null ID must enqueue with fallback");
        client.tracker().flush();
        Map<String, Object> body = GameAlgoJson.asObject(GameAlgoJson.parse(new String(httpClient.requests.get(1).getBody(), StandardCharsets.UTF_8)), "body");
        List<Object> events = GameAlgoJson.asArray(body.get("events"), "events");
        check(events.size() == 3 + invalidIds.size() + 1, "valid and unregistered fallback calls must reach upload");
        Map<String, Object> event = GameAlgoJson.asObject(events.get(0), "event");
        check("ad_view".equals(event.get("eventType")), "registered ads must remain standard ad_view");
        check(GameAlgoJson.asObject(event.get("payload"), "payload").equals(GameAlgoJson.asObject(fixture.get("expectedPayload"), "expectedPayload")), "registered placement must match shared wire fixture");
        Map<String, Object> fallbackPayload = GameAlgoJson.asObject(GameAlgoJson.asObject(events.get(3), "fallback").get("payload"), "fallback payload");
        check(Boolean.TRUE.equals(fallbackPayload.get("adPlacementUnregistered")), "fallback ad must mark adPlacementUnregistered");
        check("未登记广告位".equals(fallbackPayload.get("placement")), "blank fallback ad must use default placement");
        check("legacy-name".equals(payload.get("placement")), "caller payload must not be mutated");
        client.tracker().close();
    }

    private static void testTrackerLimitsCustomEventsAndReportsGuardDiagnostic() throws Exception {
        FakeHttpClient httpClient = new FakeHttpClient();
        httpClient.enqueue(jsonResponse("{\"ok\":true,\"accepted\":1}"));
        GameAlgoClient client = new GameAlgoClient(
                "ga_live_test_key_0123456789abcdef",
                "https://gamealgo.test",
                "1.0.0",
                null,
                1,
                "android",
                httpClient,
                new FakeScriptRuntime(),
                null,
                null,
                GameAlgoLogger.console(),
                false
        );
        client.tracker().identify("u1", "s1");
        for (int index = 0; index < 1000; index += 1) {
            check(client.tracker().trackEvent("frame_sample"), "first 1000 custom events should enqueue");
        }
        check(!client.tracker().trackEvent("frame_sample"), "1001st custom event should be rejected");
        check(!client.tracker().trackEvent("frame_sample"), "later custom events should stay rejected");
        for (int index = 0; index < 100 && httpClient.requests.isEmpty(); index += 1) Thread.sleep(10L);
        check(httpClient.requests.size() == 1, "quota should emit one diagnostic");
        GameAlgoHttpRequest request = httpClient.requests.get(0);
        check(request.getUrl().toString().endsWith("/v1/diagnostics/sdk"), "quota diagnostic should use SDK diagnostic endpoint");
        Map<String, Object> body = GameAlgoJson.asObject(
                GameAlgoJson.parse(new String(request.getBody(), StandardCharsets.UTF_8)), "body");
        check("event_guard".equals(body.get("stage")), "quota diagnostic should use event_guard stage");
        check(String.valueOf(body.get("reasonDetail")).contains("eventType=_frame_sample;scope=context_event_type;limit=1000"),
                "quota diagnostic should include the limit scope");
        client.tracker().close();
    }

    private static void testTrackerAppliesDownloadedContextQuotaAndExemptsRevenue() throws Exception {
        FakeHttpClient httpClient = new FakeHttpClient();
        httpClient.enqueue(jsonResponse("{\"ok\":true,\"accepted\":1}"));
        GameAlgoClient client = new GameAlgoClient(
                "ga_live_test_key_0123456789abcdef",
                "https://gamealgo.test",
                "1.0.0",
                null,
                1,
                "android",
                httpClient,
                new FakeScriptRuntime(),
                null,
                null,
                GameAlgoLogger.console(),
                false
        );
        client.tracker().identify("u1", "s1");
        client.tracker().setEventQuota(new GameAlgoEventQuotaConfig(
                "enforce", 4, 2, "2026-10-15", "2026-10-16T00:00:00.000Z",
                Arrays.asList("purchase", "ad_view")
        ));
        client.tracker().setContextId("ctx-quota");
        check(client.tracker().trackLevelStart(new LinkedHashMap<String, Object>()), "first ordinary event should enqueue");
        check(client.tracker().trackLevelEnd(new LinkedHashMap<String, Object>()), "second ordinary event should enqueue");
        check(!client.tracker().trackEvent("overflow"), "ordinary event above the context quota should be rejected");
        check(!client.tracker().trackEvent("overflow"), "later ordinary events should stay rejected");
        check(client.tracker().trackPurchase("sku", 1.0, "USD", new LinkedHashMap<String, Object>()),
                "purchase should be exempt");
        check(client.tracker().trackAdPlacement("gap_0123456789abcdef0123456789abcdef", 1.0, null, new LinkedHashMap<String, Object>()),
                "ad_view should be exempt");
        for (int index = 0; index < 100 && httpClient.requests.isEmpty(); index += 1) Thread.sleep(10L);
        check(httpClient.requests.size() == 1, "context quota should emit one diagnostic");
        Map<String, Object> body = GameAlgoJson.asObject(
                GameAlgoJson.parse(new String(httpClient.requests.get(0).getBody(), StandardCharsets.UTF_8)), "body");
        check("context_event_quota_exceeded".equals(body.get("reasonCode")),
                "context quota diagnostic should use its own reason code");
        check(String.valueOf(body.get("reasonDetail")).contains("limit=2;observed=3;policyVersion=4"),
                "context quota diagnostic should include policy details");
        client.tracker().close();
    }

    private static String configJson(String version) {
        return "{"
                + "\"contextId\":\"ctx-1\","
                + "\"gameId\":\"Mahjong\","
                + "\"environment\":\"live\","
                + "\"configVersion\":\"" + version + "\","
                + "\"ttlSeconds\":60,"
                + "\"serverTime\":\"2026-05-28T10:00:00.000Z\","
                + "\"experiments\":[],"
                + "\"configFiles\":[]"
                + "}";
    }

    private static String configJsonWithQuota(String version) {
        return configJson(version).replace(
                "\"experiments\":[]",
                "\"eventQuota\":{\"mode\":\"enforce\",\"policyVersion\":4,\"ordinaryEventLimit\":2,"
                        + "\"quotaDate\":\"2026-10-15\",\"resetAt\":\"2026-10-16T00:00:00.000Z\","
                        + "\"exemptEventTypes\":[\"purchase\",\"ad_view\"]},\"experiments\":[]"
        );
    }

    private static String configJsonWithExperiment(String version) {
        return "{"
                + "\"contextId\":\"ctx-1\","
                + "\"gameId\":\"Mahjong\","
                + "\"environment\":\"live\","
                + "\"configVersion\":\"" + version + "\","
                + "\"ttlSeconds\":60,"
                + "\"serverTime\":\"2026-05-28T10:00:00.000Z\","
                + "\"experiments\":[{"
                + "\"key\":\"level_generator\","
                + "\"experimentId\":\"exp-level-generator-001\","
                + "\"variant\":\"variant-a\","
                + "\"config\":{}"
                + "}],"
                + "\"configFiles\":[]"
                + "}";
    }

    private static String configJsonWithExperimentConfig(String key, String variant, String config) {
        return "{"
                + "\"contextId\":\"ctx-1\","
                + "\"gameId\":\"Mahjong\","
                + "\"environment\":\"live\","
                + "\"configVersion\":\"v1\","
                + "\"ttlSeconds\":60,"
                + "\"serverTime\":\"2026-05-28T10:00:00.000Z\","
                + "\"experiments\":[{"
                + "\"key\":\"" + key + "\","
                + "\"experimentId\":\"exp-dda\","
                + "\"variant\":\"" + variant + "\","
                + "\"config\":" + config
                + "}],"
                + "\"configFiles\":[]"
                + "}";
    }

    private static Map<String, Object> requestBody(GameAlgoHttpRequest request) throws GameAlgoException {
        return GameAlgoJson.asObject(
                GameAlgoJson.parse(new String(request.getBody(), StandardCharsets.UTF_8)),
                "request"
        );
    }

    private static GameAlgoHttpResponse jsonResponse(String body) {
        return new GameAlgoHttpResponse(200, headers("application/json; charset=utf-8"), body.getBytes(StandardCharsets.UTF_8));
    }

    private static Map<String, String> headers(String contentType) {
        Map<String, String> headers = new LinkedHashMap<>();
        headers.put("content-type", contentType);
        return headers;
    }

    private static String sha256(String content) throws Exception {
        MessageDigest digest = MessageDigest.getInstance("SHA-256");
        byte[] bytes = digest.digest(content.getBytes(StandardCharsets.UTF_8));
        StringBuilder builder = new StringBuilder("sha256:");
        for (byte value : bytes) {
            builder.append(String.format("%02x", value & 0xff));
        }
        return builder.toString();
    }

    private static boolean isLocalTimestamp(Object value) {
        return value instanceof String
                && ((String) value).matches("^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}[+-]\\d{2}:\\d{2}$");
    }

    private static void check(boolean condition, String message) {
        if (!condition) {
            throw new AssertionError(message);
        }
    }

    private static final class SessionEventHttpClient implements GameAlgoHttpClient {
        final List<Object> attempted = new CopyOnWriteArrayList<>();
        final List<Object> uploaded = new CopyOnWriteArrayList<>();
        volatile boolean offline;

        public GameAlgoHttpResponse send(GameAlgoHttpRequest request) throws java.io.IOException {
            try {
                List<Object> events = GameAlgoJson.asArray(requestBody(request).get("events"), "events");
                attempted.addAll(events);
                if (offline) throw new java.io.IOException("offline");
                uploaded.addAll(events);
                return jsonResponse("{\"ok\":true,\"accepted\":" + events.size() + "}");
            } catch (GameAlgoException error) {
                throw new java.io.IOException(error);
            }
        }
    }

    private static final class FakeHttpClient implements GameAlgoHttpClient {
        private final List<GameAlgoHttpResponse> responses = new ArrayList<>();
        private final List<Exception> errors = new ArrayList<>();
        private final List<GameAlgoHttpRequest> requests = new ArrayList<>();

        void enqueue(GameAlgoHttpResponse response) {
            responses.add(response);
        }

        void enqueueError(Exception error) {
            errors.add(error);
        }

        @Override
        public GameAlgoHttpResponse send(GameAlgoHttpRequest request) throws java.io.IOException {
            requests.add(request);
            if (!errors.isEmpty()) {
                Exception error = errors.remove(0);
                if (error instanceof java.io.IOException) {
                    throw (java.io.IOException) error;
                }
                throw new AssertionError(error);
            }
            if (responses.isEmpty()) {
                throw new AssertionError("No mock response enqueued");
            }
            return responses.remove(0);
        }
    }

    private static final class FakeScriptRuntime implements GameAlgoScriptRuntime {
        @Override
        public Object execute(String script, GameAlgoScriptInput input) {
            Map<String, Object> output = new LinkedHashMap<>();
            output.put("payload", input.getConfig());
            output.put("diagnostics", input.getMeta());
            return output;
        }
    }

    private static final class MemoryCacheStorage implements GameAlgoCacheStorage {
        private final Map<String, String> values = new LinkedHashMap<>();

        @Override
        public synchronized String getItem(String key) {
            return values.get(key);
        }

        @Override
        public synchronized void setItem(String key, String value) {
            values.put(key, value);
        }

        @Override
        public synchronized void removeItem(String key) {
            values.remove(key);
        }
    }
}
