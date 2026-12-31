import XCTest
@testable import GameAlgoSDK

final class GameAlgoSDKTests: XCTestCase {
    func testSharedProtocolFixtureDecodesAndExecutesByImmutableScriptVersion() async throws {
        let fixtureRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("protocol/fixtures")
        let configData = try Data(contentsOf: fixtureRoot.appendingPathComponent("config-response.json"))
        let scriptData = try Data(contentsOf: fixtureRoot.appendingPathComponent("script-fixture.js"))
        let httpClient = FixtureHTTPClient(configData: configData, scriptData: scriptData)
        let sdk = GameAlgoSDK(
            gameKey: gameKey,
            baseURL: URL(string: "https://gamealgo.test")!,
            experimentIntegrationVersion: 1,
            httpClient: httpClient,
            cacheStorage: nil,
            userId: "fixture-user"
        )

        let ready = await sdk.waitForReady()
        XCTAssertTrue(ready)
        XCTAssertEqual(sdk.executor("difficulty").execute(.object([:]))?.payload, .object(["level": .number(2)]))
    }

    func testRustRuntimeBlocksIndirectFunctionConstructors() throws {
        let runtime = RustGameAlgoScriptRuntime()
        let input = GameAlgoScriptInput(
            state: .object([:]),
            config: .object([:]),
            meta: .init(
                gameId: "fixture",
                userId: "fixture-user",
                environment: .live,
                strategy: "fixture",
                experimentId: "fixture",
                variant: "control"
            )
        )

        XCTAssertThrowsError(try runtime.execute(
            script: "function execute() { return { payload: (function() {}).constructor('return 7')() }; }",
            input: input
        ))
    }

    private let gameKey = "ga_live_test_key_0123456789abcdef"

    func testConstructorUsesPersistedAnonymousUserIdByDefault() async throws {
        let suiteName = "GameAlgoSDKTests.identity.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let firstHTTPClient = MockHTTPClient()
        try await firstHTTPClient.enqueueJSON(configResponse(version: "v1"))
        let first = GameAlgoSDK(
            gameKey: gameKey,
            baseURL: URL(string: "https://gamealgo.test")!,
            experimentIntegrationVersion: 1,
            httpClient: firstHTTPClient,
            userIdentityStore: GameAlgoUserIdentityStore(userDefaults: defaults),
            now: { Date(timeIntervalSince1970: 1_779_962_400) }
        )

        let firstReady = await first.waitForReady()
        XCTAssertTrue(firstReady)
        let persistedUserId = first.userId
        let firstRequests = await firstHTTPClient.requests

        let secondHTTPClient = MockHTTPClient()
        try await secondHTTPClient.enqueueJSON(configResponse(version: "v2"))
        let second = GameAlgoSDK(
            gameKey: gameKey,
            baseURL: URL(string: "https://gamealgo.test")!,
            experimentIntegrationVersion: 1,
            httpClient: secondHTTPClient,
            userIdentityStore: GameAlgoUserIdentityStore(userDefaults: defaults)
        )

        let secondReady = await second.waitForReady()
        XCTAssertTrue(secondReady)
        let secondRequests = await secondHTTPClient.requests

        XCTAssertFalse(persistedUserId.isEmpty)
        XCTAssertEqual(second.userId, persistedUserId)
        XCTAssertEqual(try requestBody(firstRequests[0])["userId"] as? String, persistedUserId)
        XCTAssertEqual(try requestBody(secondRequests[0])["userId"] as? String, persistedUserId)
    }

    func testOldUserClassificationSurvivesRestarts() async throws {
        for first in [true, false] {
            let suiteName = "GameAlgoSDKTests.oldUser.\(UUID().uuidString)"
            let defaults = UserDefaults(suiteName: suiteName)!
            defer { defaults.removePersistentDomain(forName: suiteName) }
            let inputs: [Bool?] = [nil, first, !first, nil]
            for (index, input) in inputs.enumerated() {
                let http = MockHTTPClient()
                try await http.enqueueJSON(configResponse(version: "v1"))
                let sdk = GameAlgoSDK(
                    gameKey: gameKey, baseURL: URL(string: "https://gamealgo.test")!,
                    experimentIntegrationVersion: 1,
                    httpClient: http, cacheStorage: nil,
                    userIdentityStore: GameAlgoUserIdentityStore(userDefaults: defaults),
                    userId: "old-user", _autoStart: false, isOldUser: input,
                    eventFlushInterval: 0, logger: nil
                )
                _ = try await sdk.fetchConfig(userId: "old-user")
                let requests = await http.requests
                let body = try requestBody(requests[0])
                if index == 0 { XCTAssertNil(body["isOldUser"]) }
                else { XCTAssertEqual(body["isOldUser"] as? Bool, first) }
            }
        }
    }

    func testConstructorBackfillsCreatedAtForPersistedLegacyUserId() async throws {
        let suiteName = "GameAlgoSDKTests.legacyIdentity.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        defaults.set("legacy-user", forKey: GameAlgoUserIdentityStore.legacyUserIdKey)
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let httpClient = MockHTTPClient()
        try await httpClient.enqueueJSON(configResponse(version: "v1"))
        let sdk = GameAlgoSDK(
            gameKey: gameKey,
            baseURL: URL(string: "https://gamealgo.test")!,
            experimentIntegrationVersion: 1,
            httpClient: httpClient,
            userIdentityStore: GameAlgoUserIdentityStore(userDefaults: defaults),
            eventFlushInterval: 0,
            now: { Date(timeIntervalSince1970: 1_779_962_400) }
        )

        let ready = await sdk.waitForReady()
        XCTAssertTrue(ready)
        XCTAssertEqual(sdk.userId, "legacy-user")
        XCTAssertEqual(defaults.string(forKey: GameAlgoUserIdentityStore.legacyUserCreatedAtKey), "2026-05-28T10:00:00.000Z")
        assertLocalTimestamp(defaults.string(forKey: GameAlgoUserIdentityStore.userCreatedLocalAtKey), sameInstantAs: "2026-05-28T10:00:00.000Z")

        let requests = await httpClient.requests
        let configRequest = try requestBody(requests[0])
        XCTAssertEqual(configRequest["userId"] as? String, "legacy-user")
        XCTAssertNil(configRequest["userCreatedAt"])
        XCTAssertNil(configRequest["userCreatedLocalAt"])
        assertLocalTimestamp(configRequest["createdLocalAt"], sameInstantAs: "2026-05-28T10:00:00.000Z")
    }

    func testFirstInitRegistrationCalibratesFromServerTime() async throws {
        let suiteName = "GameAlgoSDKTests.serverTimeRegistration.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let store = GameAlgoUserIdentityStore(userDefaults: defaults)
        let brokenClock: @Sendable () -> Date = { Date(timeIntervalSince1970: 1_199_145_600) } // 2008-01-01

        // Offline first init does not persist broken device clock.
        let offlineClient = MockHTTPClient()
        await offlineClient.enqueueError(GameAlgoError.networkFailed("offline"))
        let offlineSDK = GameAlgoSDK(
            gameKey: gameKey,
            baseURL: URL(string: "https://gamealgo.test")!,
            experimentIntegrationVersion: 1,
            httpClient: offlineClient,
            userIdentityStore: store,
            _autoStart: false,
            now: brokenClock
        )
        do {
            _ = try await offlineSDK.fetchConfig()
            XCTFail("Expected offline fetchConfig to throw")
        } catch {}
        XCTAssertEqual(offlineSDK.userIdentity.userCreatedAt, "")
        XCTAssertNil(defaults.string(forKey: GameAlgoUserIdentityStore.legacyUserCreatedAtKey))
        var preParams: [String: String] = [:]
        offlineSDK.configureAdjustServerCallbackParams { key, value in preParams[key] = value }
        XCTAssertEqual(preParams["gamealgo_user_id"], offlineSDK.userId)
        XCTAssertNil(preParams["gamealgo_user_created_at"])

        // First online config omits userCreatedAt and calibrates from serverTime.
        let onlineClient = MockHTTPClient()
        try await onlineClient.enqueueJSON(configResponse(version: "v1"))
        try await onlineClient.enqueueJSON(configResponse(version: "v2"))
        let onlineSDK = GameAlgoSDK(
            gameKey: gameKey,
            baseURL: URL(string: "https://gamealgo.test")!,
            experimentIntegrationVersion: 1,
            httpClient: onlineClient,
            userIdentityStore: store,
            _autoStart: false,
            now: brokenClock
        )
        _ = try await onlineSDK.fetchConfig()
        let firstBody = try requestBody(await onlineClient.requests[0])
        XCTAssertNil(firstBody["userCreatedAt"])
        XCTAssertNil(firstBody["userCreatedLocalAt"])
        XCTAssertEqual(onlineSDK.userIdentity.userCreatedAt, "2026-05-28T10:00:00.000Z")
        assertLocalTimestamp(onlineSDK.userIdentity.userCreatedLocalAt, sameInstantAs: "2026-05-28T10:00:00.000Z")

        // Subsequent config sends persisted calibrated registration.
        _ = try await onlineSDK.fetchConfig(forceRefresh: true)
        let secondBody = try requestBody(await onlineClient.requests[1])
        XCTAssertEqual(secondBody["userCreatedAt"] as? String, "2026-05-28T10:00:00.000Z")
        assertLocalTimestamp(secondBody["userCreatedLocalAt"], sameInstantAs: "2026-05-28T10:00:00.000Z")
    }

    func testConfigureAdjustServerCallbackParamsUsesGameAlgoIdentity() throws {
        let suiteName = "GameAlgoSDKTests.adjustCallbackParams.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        defaults.set("u1", forKey: GameAlgoUserIdentityStore.legacyUserIdKey)
        defaults.set("2026-05-28T10:00:00.000Z", forKey: GameAlgoUserIdentityStore.legacyUserCreatedAtKey)
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let sdk = GameAlgoSDK(
            gameKey: gameKey,
            baseURL: URL(string: "https://gamealgo.test")!,
            experimentIntegrationVersion: 1,
            httpClient: MockHTTPClient(),
            userIdentityStore: GameAlgoUserIdentityStore(userDefaults: defaults),
            _autoStart: false
        )

        var params: [String: String] = [:]
        sdk.configureAdjustServerCallbackParams { key, value in
            params[key] = value
        }

        XCTAssertEqual(params["gamealgo_user_id"], "u1")
        XCTAssertEqual(params["gamealgo_user_created_at"], "2026-05-28T10:00:00.000Z")
    }

    func testTrackerBuffersEventsUntilConfigContextIsReady() async throws {
        let suiteName = "GameAlgoSDKTests.initialTrackerIdentity.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        defaults.set("u1", forKey: GameAlgoUserIdentityStore.legacyUserIdKey)
        defaults.set("2026-05-27T12:23:10Z", forKey: GameAlgoUserIdentityStore.legacyUserCreatedAtKey)
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let httpClient = MockHTTPClient()
        let sdk = GameAlgoSDK(
            gameKey: gameKey,
            baseURL: URL(string: "https://gamealgo.test")!,
            experimentIntegrationVersion: 1,
            httpClient: httpClient,
            userIdentityStore: GameAlgoUserIdentityStore(userDefaults: defaults),
            _autoStart: false,
            eventFlushInterval: 0
        )

        let didTrackLevelEnd = await sdk.tracker.trackLevelEnd(payload: .object(["level": .number(3)]))
        XCTAssertTrue(didTrackLevelEnd)
        await sdk.tracker.flush()

        var requests = await httpClient.requests
        XCTAssertEqual(requests.count, 0)

        try await httpClient.enqueueJSON(["ok": true, "accepted": 1])
        await sdk.tracker.setContextId("ctx-1")
        await sdk.tracker.flush()

        requests = await httpClient.requests
        let body = try JSONSerialization.jsonObject(with: requests[0].body ?? Data()) as? [String: Any]
        let events = body?["events"] as? [[String: Any]]
        XCTAssertEqual(requests.count, 1)
        XCTAssertEqual(events?[0]["contextId"] as? String, "ctx-1")
        XCTAssertEqual(events?[0]["eventType"] as? String, "level_end")
    }

    func testTrackerKeepsOldSessionOwnershipUntilItsContextArrives() async throws {
        let uploader = QueueEventUploader(failures: 0)
        let tracker = GameAlgoEventTracker(uploader: uploader, flushInterval: 0)
        await tracker.identify(
            userId: "u1",
            sessionId: "session-1",
            userCreatedAt: "2026-05-28T10:00:00.000Z"
        )
        let queuedOldUnbound = await tracker.track("old_unbound")
        XCTAssertTrue(queuedOldUnbound)

        await tracker.newSession("session-2")
        await tracker.setContextId("ctx-2")
        let queuedBoundSession2 = await tracker.track("bound_session_2")
        XCTAssertTrue(queuedBoundSession2)

        await tracker.newSession("session-3")
        let queuedNewUnbound = await tracker.track("new_unbound")
        XCTAssertTrue(queuedNewUnbound)
        await tracker.setContextId("ctx-3")
        await tracker.flush()

        let uploaded = await uploader.uploadedEvents()
        XCTAssertEqual(uploaded.count, 3)
        XCTAssertEqual(uploaded[0].eventType, "bound_session_2")
        XCTAssertEqual(uploaded[0].contextId, "ctx-2")
        XCTAssertEqual(uploaded[0].sessionId, "session-2")
        XCTAssertEqual(uploaded[1].eventType, "session_end")
        XCTAssertEqual(uploaded[1].contextId, "ctx-2")
        XCTAssertEqual(uploaded[1].sessionId, "session-2")
        XCTAssertEqual(uploaded[2].eventType, "new_unbound")
        XCTAssertEqual(uploaded[2].contextId, "ctx-3")
        XCTAssertEqual(uploaded[2].sessionId, "session-3")
        await tracker.bindSessionContext("session-1", contextId: "ctx-1")
        await tracker.flush()
        let all = await uploader.uploadedEvents()
        XCTAssertEqual(all.count, 5)
        XCTAssertEqual(all[3].eventType, "old_unbound")
        XCTAssertEqual(all[4].eventType, "session_end")
        XCTAssertTrue(all.suffix(2).allSatisfy { $0.contextId == "ctx-1" && $0.sessionId == "session-1" })
    }

    func testNewSessionAutomaticallyClosesAndFlushesOldSessionAndSameIdIsNoop() async throws {
        let clock = TestClock(date: Date(timeIntervalSince1970: 1))
        let uploader = QueueEventUploader(failures: 0)
        let tracker = GameAlgoEventTracker(uploader: uploader, flushInterval: 0, now: { clock.now() })
        await tracker.identify(userId: "old-user", sessionId: "old", accountUserId: "old-account", isDebug: true)
        await tracker.setContextId("old-context")
        clock.advance(1)
        await tracker.newSession("old")
        let before = await uploader.uploadedEvents()
        XCTAssertTrue(before.isEmpty)
        await tracker.enableLifecycle(foreground: true)
        clock.advance(2.5)
        tracker.lifecycleJournal.sample(foreground: true, at: clock.now())
        await tracker.newSession("new")
        let current = await tracker.currentSessionId()
        XCTAssertEqual(current, "new")
        await tracker.flush()
        let uploaded = await uploader.uploadedEvents()
        XCTAssertEqual(uploaded.count, 1)
        XCTAssertEqual(uploaded[0].eventType, "session_end")
        XCTAssertEqual(uploaded[0].sessionId, "old")
        XCTAssertEqual(uploaded[0].contextId, "old-context")
        XCTAssertEqual(uploaded[0].userId, "old-user")
        XCTAssertEqual(uploaded[0].accountUserId, "old-account")
        XCTAssertEqual(uploaded[0].isDebug, true)
        XCTAssertEqual(uploaded[0].payload["reason"], .string("new_session"))
        XCTAssertEqual(uploaded[0].payload["sessionDurationMs"], .number(1000))
        XCTAssertEqual(uploaded[0].timestamp, "1970-01-01T00:00:04.500Z")
    }

    func testNewSessionDoesNotExtendAnAlreadyEndedSession() async throws {
        let clock = TestClock(date: Date(timeIntervalSince1970: 1))
        let uploader = QueueEventUploader(failures: 0)
        let tracker = GameAlgoEventTracker(uploader: uploader, flushInterval: 0, now: { clock.now() })
        await tracker.identify(userId: "u", sessionId: "old")
        await tracker.setContextId("old-context")
        await tracker.enableLifecycle(foreground: true)
        clock.advance(1)
        tracker.lifecycleJournal.sample(foreground: true, at: clock.now())
        clock.advance(1)
        tracker.lifecycleJournal.sample(foreground: true, at: clock.now())
        let accepted = await tracker.trackSessionEnd(payload: .object(["reason": .string("manual")]))
        XCTAssertTrue(accepted)
        clock.advance(3600)
        await tracker.newSession("new")
        await tracker.flush()
        let uploaded = await uploader.uploadedEvents()
        XCTAssertEqual(uploaded.count, 1)
        XCTAssertEqual(uploaded[0].payload["reason"], .string("manual"))
        XCTAssertEqual(uploaded[0].payload["sessionDurationMs"], .number(2000))
    }

    func testNewSessionPersistsTheEndBeforeFirstFailureAndRetriesTheSameEvent() async throws {
        let storage = MemoryCacheStorage()
        let uploader = QueueEventUploader(failures: 100)
        let tracker = GameAlgoEventTracker(uploader: uploader, flushInterval: 0,
                                          storage: storage, persistenceKey: "rotation-events")
        await tracker.identify(userId: "u", sessionId: "old")
        await tracker.setContextId("old-context")
        await tracker.newSession("new")
        await tracker.flush()
        let raw = try XCTUnwrap(storage.value(cacheKey: "rotation-events"))
        let end = try JSONDecoder().decode(GameAlgoEvent.self, from: Data(raw.utf8))
        XCTAssertEqual(end.sessionId, "old")
        XCTAssertEqual(end.contextId, "old-context")
        let current = await tracker.currentSessionId()
        XCTAssertEqual(current, "new")
        let restoredUploader = QueueEventUploader(failures: 0)
        let restored = GameAlgoEventTracker(uploader: restoredUploader, flushInterval: 0,
                                           storage: storage, persistenceKey: "rotation-events")
        await restored.flush()
        let events = await restoredUploader.uploadedEvents()
        XCTAssertEqual(events.count, 1)
        XCTAssertEqual(events[0].eventId, end.eventId)
        XCTAssertEqual(events[0].timestamp, end.timestamp)
        XCTAssertNil(storage.value(cacheKey: "rotation-events"))
    }

    func testFetchConfigSendsProtocolHeadersAndCachesByTTL() async throws {
        let suiteName = "GameAlgoSDKTests.fetchConfig.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let httpClient = MockHTTPClient()
        try await httpClient.enqueueJSON([
            "contextId": "ctx-1",
            "gameId": "Mahjong",
            "environment": "live",
            "configVersion": "v1",
            "ttlSeconds": 60,
            "serverTime": "2026-05-28T10:00:00.000Z",
            "eventQuota": [
                "mode": "enforce",
                "policyVersion": 4,
                "ordinaryEventLimit": 2,
                "quotaDate": "2026-05-28",
                "resetAt": "2026-05-29T00:00:00.000Z",
                "exemptEventTypes": ["purchase", "ad_view"],
            ],
            "experiments": [],
            "configFiles": [],
        ])
        let sdk = GameAlgoSDK(
            gameKey: gameKey,
            baseURL: URL(string: "https://gamealgo.test/algo_sdk")!,
            sdkVersion: "1.0.0",
            experimentIntegrationVersion: 7,
            httpClient: httpClient,
            cacheStorage: GameAlgoUserDefaultsCacheStorage(userDefaults: defaults),
            userIdentityStore: GameAlgoUserIdentityStore(userDefaults: defaults),
            _autoStart: false,
            isDebug: true,
            now: { Date(timeIntervalSince1970: 1_000) }
        )

        let first = try await sdk.fetchConfig(userId: "u1")
        let second = try await sdk.fetchConfig(userId: "u1")
        let requests = await httpClient.requests

        XCTAssertEqual(first.gameId, "Mahjong")
        XCTAssertEqual(first.eventQuota?.ordinaryEventLimit, 2)
        XCTAssertEqual(first.eventQuota?.exemptEventTypes, ["purchase", "ad_view"])
        XCTAssertEqual(second.configVersion, "v1")
        XCTAssertEqual(requests.count, 1)
        XCTAssertEqual(requests[0].headers["X-GameAlgo-Key"], gameKey)
        XCTAssertEqual(requests[0].method, .post)
        XCTAssertEqual(requests[0].url.absoluteString, "https://gamealgo.test/algo_sdk/v1/config")
        let requestPayload = try requestBody(requests[0])
        XCTAssertEqual(requestPayload["userId"] as? String, "u1")
        XCTAssertNil(requestPayload["userCreatedAt"])
        XCTAssertNil(requestPayload["userCreatedLocalAt"])
        assertLocalTimestamp(requestPayload["createdLocalAt"], sameInstantAs: "1970-01-01T00:16:40.000Z")
        XCTAssertEqual(sdk.userIdentity.userCreatedAt, "2026-05-28T10:00:00.000Z")
        XCTAssertFalse((requestPayload["sessionId"] as? String ?? "").isEmpty)
        XCTAssertEqual(requestPayload["platform"] as? String, "ios")
        XCTAssertEqual(requestPayload["sdkVersion"] as? String, "1.0.0")
        XCTAssertEqual(requestPayload["experimentIntegrationVersion"] as? Int, 7)
        XCTAssertEqual(requestPayload["isDebug"] as? Bool, true)
        let device = try XCTUnwrap(requestPayload["device"] as? [String: Any])
        XCTAssertEqual(device["runtime"] as? String, "ios")
        XCTAssertEqual(device["locale"] as? String, Locale.current.identifier)
        XCTAssertFalse(device.isEmpty)
    }

    func testFetchConfigCanForceRefresh() async throws {
        let httpClient = MockHTTPClient()
        try await httpClient.enqueueJSON(configResponse(version: "v1"))
        try await httpClient.enqueueJSON(configResponse(version: "v2"))
        let sdk = GameAlgoSDK(
            gameKey: gameKey,
            baseURL: URL(string: "https://gamealgo.test")!,
            experimentIntegrationVersion: 1,
            httpClient: httpClient,
            _autoStart: false,
            now: { Date(timeIntervalSince1970: 1_000) }
        )

        _ = try await sdk.fetchConfig(userId: "u1")
        let refreshed = try await sdk.fetchConfig(userId: "u1", forceRefresh: true)

        let requests = await httpClient.requests
        XCTAssertEqual(refreshed.configVersion, "v2")
        XCTAssertEqual(requests.count, 2)
    }

    func testFetchConfigFallsBackToExpiredCacheWhenNetworkFails() async throws {
        let httpClient = MockHTTPClient()
        try await httpClient.enqueueJSON(configResponse(version: "v1", ttlSeconds: 0))
        await httpClient.enqueueError(GameAlgoError.networkFailed("offline"))
        let sdk = GameAlgoSDK(
            gameKey: gameKey,
            baseURL: URL(string: "https://gamealgo.test")!,
            experimentIntegrationVersion: 1,
            httpClient: httpClient,
            _autoStart: false,
            now: { Date(timeIntervalSince1970: 1_000) }
        )

        _ = try await sdk.fetchConfig(userId: "u1")
        let fallback = try await sdk.fetchConfig(userId: "u1")

        let requests = await httpClient.requests
        XCTAssertEqual(fallback.configVersion, "v1")
        XCTAssertEqual(requests.count, 2)
    }

    func testLiveOpsRoutesAndSessionScope() async throws {
        let http = MockHTTPClient()
        let sdk = GameAlgoSDK(gameKey: gameKey, baseURL: URL(string: "https://gamealgo.test/prefix")!,
                              experimentIntegrationVersion: 1, httpClient: http, _autoStart: false)
        for _ in 0..<8 { try await http.enqueueJSON(["ok": true]) }
        let state = try await sdk.getLiveOpsState(platform: "ios", clientBuild: "1+test")
        XCTAssertEqual(state["ok"], .bool(true))
        _ = try await sdk.syncLiveOpsPlayer(cloudToken: "session")
        _ = try await sdk.listLiveOpsMail(cloudToken: "session")
        _ = try await sdk.claimLiveOpsMail("a/b", cloudToken: "session")
        _ = try await sdk.redeemLiveOpsCode("gift", cloudToken: "session")
        _ = try await sdk.submitLiveOpsFeedback(["content": .string("hi")], cloudToken: "session")
        _ = try await sdk.recordLiveOpsLedger(["delta": .number(1)], cloudToken: "session")
        _ = try await sdk.reportLiveOpsCrash(["signature": .string("qa")])
        let requests = await http.requests
        let paths = ["state?platform=ios&clientBuild=1%2Btest", "players/sync", "mail", "mail/a%2Fb/claim",
                     "redeem", "feedback", "ledger", "crashes"]
        XCTAssertEqual(requests.map { $0.url.absoluteString }, paths.map { "https://gamealgo.test/prefix/v1/liveops/" + $0 })
        for (i, request) in requests.enumerated() {
            XCTAssertEqual(request.headers["X-GameAlgo-Key"], gameKey)
            XCTAssertEqual(request.headers["X-GameAlgo-Cloud-Token"], i == 0 || i == 7 ? nil : "session")
            XCTAssertEqual(request.method, i == 0 || i == 2 ? .get : .post)
        }
        XCTAssertEqual(requests[3].body, Data("{}".utf8))
        do {
            _ = try await sdk.listLiveOpsMail(cloudToken: " ")
            XCTFail("Expected missing session")
        } catch GameAlgoError.apiError(let status, _, _) {
            XCTAssertEqual(status, 401)
        }
    }

    func testFetchConfigFileReturnsTextAndETag() async throws {
        let httpClient = MockHTTPClient()
        await httpClient.enqueue(
            GameAlgoHTTPResponse(
                statusCode: 200,
                headers: [
                    "content-type": "application/json; charset=utf-8",
                    "etag": "\"sha256:test\"",
                ],
                body: Data("{\"difficulty\":\"normal\"}\n".utf8)
            )
        )
        let sdk = GameAlgoSDK(
            gameKey: gameKey,
            baseURL: URL(string: "https://gamealgo.test")!,
            experimentIntegrationVersion: 1,
            httpClient: httpClient,
            _autoStart: false
        )

        let file = try await sdk.fetchConfigFile("gameplay.json")
        let requests = await httpClient.requests

        XCTAssertEqual(requests[0].url.absoluteString, "https://gamealgo.test/v1/config-files/gameplay.json")
        XCTAssertEqual(file.name, "gameplay.json")
        XCTAssertEqual(file.etag, "\"sha256:test\"")
        XCTAssertEqual(file.content, "{\"difficulty\":\"normal\"}\n")
    }

    func testConstructorPreloadsConfigFilesAndExposesLocalExecutorAndConfigReaders() async throws {
        let httpClient = MockHTTPClient()
        try await httpClient.enqueueJSON([
            "contextId": "ctx-1",
            "gameId": "Mahjong",
            "environment": "live",
            "configVersion": "v1",
            "ttlSeconds": 60,
            "serverTime": "2026-05-28T10:00:00.000Z",
            "experiments": [[
                "key": "level_generator",
                "experimentId": "exp-level-generator-001",
                "variant": "variant-a",
                "config": [
                    "difficulty": "hard",
                    "spawnRate": 0.7,
                ],
            ]],
            "configFiles": [[
                "name": "gameplay.json",
                "url": "https://gamealgo.test/v1/config-files/gameplay.json",
                "hash": "sha256:test",
            ]],
        ])
        await httpClient.enqueue(
            GameAlgoHTTPResponse(
                statusCode: 200,
                headers: ["content-type": "application/json; charset=utf-8"],
                body: Data("""
                {"ads":{"rewarded":{"enabled":false}},"economy":{"startCoins":120}}
                """.utf8)
            )
        )
        let sdk = GameAlgoSDK(
            gameKey: gameKey,
            baseURL: URL(string: "https://gamealgo.test")!,
            sdkVersion: "1.0.0",
            experimentIntegrationVersion: 1,
            httpClient: httpClient,
            userId: "u1"
        )
        let executor = sdk.executor("level_generator")

        XCTAssertFalse(executor.isReady)
        XCTAssertEqual(executor.variant(default: "control"), "control")

        let ready = await sdk.waitForReady()
        XCTAssertTrue(ready)

        XCTAssertTrue(executor.isReady)
        XCTAssertEqual(executor.variant(default: "control"), "variant-a")
        XCTAssertEqual(executor.string("difficulty", default: "normal"), "hard")
        XCTAssertEqual(executor.double("spawnRate"), 0.7)
        XCTAssertEqual(sdk.config.bool("ads.rewarded.enabled", default: true, fileName: "gameplay.json"), false)
        XCTAssertEqual(sdk.config.int("economy.startCoins"), 120)
        let requests = await httpClient.requests
        XCTAssertEqual(requests.count, 2)
    }

    func testExecutorExecutesPreloadedScriptAgainstLocalSnapshot() async throws {
        let script = """
        function execute(input) {
          return {
            payload: { difficulty: input.config.difficulty, turn: input.state.turn },
            diagnostics: { variant: input.meta.variant, userId: input.meta.userId }
          };
        }
        """
        let httpClient = MockHTTPClient()
        try await httpClient.enqueueJSON([
            "contextId": "ctx-1",
            "gameId": "Mahjong",
            "environment": "live",
            "configVersion": "v1",
            "ttlSeconds": 60,
            "serverTime": "2026-05-28T10:00:00.000Z",
            "experiments": [[
                "key": "level_generator",
                "experimentId": "exp-level-generator-001",
                "variant": "variant-a",
                "config": ["difficulty": "hard"],
                "script": [
                    "versionId": "sv_level_generator",
                    "name": "level-generator.js",
                    "url": "/v1/scripts/sv_level_generator",
                    "hash": GameAlgoSHA256.hash(script),
                ],
            ]],
            "configFiles": [],
        ])
        await httpClient.enqueue(
            GameAlgoHTTPResponse(
                statusCode: 200,
                headers: ["content-type": "text/plain; charset=utf-8"],
                body: Data(script.utf8)
            )
        )
        let sdk = GameAlgoSDK(
            gameKey: gameKey,
            baseURL: URL(string: "https://gamealgo.test")!,
            experimentIntegrationVersion: 1,
            httpClient: httpClient,
            cacheStorage: nil,
            userId: "u1"
        )

        let ready = await sdk.waitForReady()
        XCTAssertTrue(ready)
        let result = sdk.executor("level_generator").execute(.object(["turn": .number(7)]))

        XCTAssertEqual(result?.payload, .object(["difficulty": .string("hard"), "turn": .number(7)]))
        XCTAssertEqual(result?.diagnostics, .object(["variant": .string("variant-a"), "userId": .string("u1")]))
    }

    func testConstructorRestoresPersistedSnapshotThenStillRefreshes() async throws {
        let cache = MemoryCacheStorage()
        let firstHTTPClient = MockHTTPClient()
        try await firstHTTPClient.enqueueJSON([
            "contextId": "ctx-1",
            "gameId": "Mahjong",
            "environment": "live",
            "configVersion": "cached-v1",
            "ttlSeconds": 60,
            "serverTime": "2026-05-28T10:00:00.000Z",
            "experiments": [[
                "key": "level_generator",
                "experimentId": "exp-level-generator-001",
                "variant": "variant-a",
                "config": ["difficulty": "cached-hard"],
            ]],
            "configFiles": [[
                "name": "gameplay.json",
                "url": "https://gamealgo.test/v1/config-files/gameplay.json",
                "hash": "sha256:test",
            ]],
        ])
        await firstHTTPClient.enqueue(
            GameAlgoHTTPResponse(
                statusCode: 200,
                headers: ["content-type": "application/json; charset=utf-8"],
                body: Data("{\"difficulty\":\"cached\"}\n".utf8)
            )
        )
        let first = GameAlgoSDK(
            gameKey: gameKey,
            baseURL: URL(string: "https://gamealgo.test")!,
            experimentIntegrationVersion: 1,
            httpClient: firstHTTPClient,
            cacheStorage: cache,
            cacheKey: "test-cache",
            userId: "u1"
        )
        let firstReady = await first.waitForReady()
        XCTAssertTrue(firstReady)

        let secondHTTPClient = MockHTTPClient()
        await secondHTTPClient.enqueueError(GameAlgoError.networkFailed("offline"))
        let second = GameAlgoSDK(
            gameKey: gameKey,
            baseURL: URL(string: "https://gamealgo.test")!,
            experimentIntegrationVersion: 1,
            httpClient: secondHTTPClient,
            cacheStorage: cache,
            cacheKey: "test-cache",
            userId: "u1"
        )
        let secondReady = await second.waitForReady()
        XCTAssertTrue(secondReady)

        XCTAssertEqual(sdkVariant(second, key: "level_generator"), "variant-a")
        XCTAssertEqual(second.config.string("difficulty", fileName: "gameplay.json"), "cached")
        let requests = await secondHTTPClient.requests
        XCTAssertEqual(requests.count, 1)
    }

    func testUploadEventsFillsProtocolDefaults() async throws {
        let httpClient = MockHTTPClient()
        try await httpClient.enqueueJSON(["ok": true, "accepted": 1])
        let sdk = GameAlgoSDK(
            gameKey: gameKey,
            baseURL: URL(string: "https://gamealgo.test/algo_sdk/")!,
            sdkVersion: "1.2.3",
            appVersion: "4.5.6",
            experimentIntegrationVersion: 1,
            httpClient: httpClient,
            _autoStart: false,
            now: { Date(timeIntervalSince1970: 1_779_962_400) }
        )

        let result = try await sdk.uploadEvents([
            GameAlgoEvent(
                eventId: "event-1",
                contextId: "ctx-1",
                userId: "u1",
                sessionId: "s1",
                eventType: "session_start"
            ),
        ])
        let requests = await httpClient.requests
        let body = try JSONSerialization.jsonObject(with: requests[0].body ?? Data()) as? [String: Any]
        let events = body?["events"] as? [[String: Any]]

        XCTAssertEqual(result.accepted, 1)
        XCTAssertEqual(requests[0].method, .post)
        XCTAssertEqual(requests[0].url.absoluteString, "https://gamealgo.test/algo_sdk/v1/events/batch")
        XCTAssertEqual(requests[0].headers["X-GameAlgo-Key"], gameKey)
        XCTAssertEqual(events?.first?["contextId"] as? String, "ctx-1")
        XCTAssertEqual(events?.first?["timestamp"] as? String, "2026-05-28T10:00:00.000Z")
        assertLocalTimestamp(events?.first?["createdLocalAt"], sameInstantAs: "2026-05-28T10:00:00.000Z")
        XCTAssertEqual(events?.first?["isDebug"] as? Bool, false)
        XCTAssertEqual((events?.first?["payload"] as? [String: Any])?.count, 0)
    }

    func testSetAttributionPostsOnceUntilItChanges() async throws {
        let suiteName = "GameAlgoSDKTests.attribution.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let expectedHash = GameAlgoSHA256.hash("{\"attributedAt\":\"2026-05-28T09:59:00.000Z\",\"attribution\":{\"campaign\":\"launch\",\"network\":\"facebook\"},\"platform\":\"ios\",\"provider\":\"adjust\",\"status\":\"attributed\"}")
        let httpClient = MockHTTPClient()
        try await httpClient.enqueueJSON(["ok": true, "accepted": 1, "attributionHash": expectedHash])
        let sdk = GameAlgoSDK(
            gameKey: gameKey,
            baseURL: URL(string: "https://gamealgo.test/algo_sdk")!,
            experimentIntegrationVersion: 1,
            httpClient: httpClient,
            userIdentityStore: GameAlgoUserIdentityStore(userDefaults: defaults),
            userId: "u1",
            _autoStart: false,
            now: { Date(timeIntervalSince1970: 1_779_962_400) }
        )

        let first = try await sdk.setAttribution(GameAlgoUserAttribution(
            provider: "adjust",
            attribution: [
                "network": .string("facebook"),
                "campaign": .string("launch"),
            ],
            userId: "u1",
            attributedAt: "2026-05-28T09:59:00.000Z"
        ))
        let second = try await sdk.setAttribution(GameAlgoUserAttribution(
            provider: "adjust",
            attribution: [
                "campaign": .string("launch"),
                "network": .string("facebook"),
            ],
            userId: "u1",
            attributedAt: "2026-05-28T09:59:00.000Z"
        ))

        let requests = await httpClient.requests
        let body = try requestBody(requests[0])

        XCTAssertEqual(first.accepted, 1)
        XCTAssertEqual(second.accepted, 0)
        XCTAssertEqual(first.attributionHash, second.attributionHash)
        XCTAssertEqual(requests.count, 1)
        XCTAssertEqual(requests[0].url.absoluteString, "https://gamealgo.test/algo_sdk/v1/attribution")
        XCTAssertEqual(body["userId"] as? String, "u1")
        XCTAssertNil(body["userCreatedAt"])
        XCTAssertEqual(body["platform"] as? String, "ios")
        XCTAssertEqual(body["provider"] as? String, "adjust")
        XCTAssertEqual((body["attribution"] as? [String: Any])?["network"] as? String, "facebook")
    }

    func testSetAttributionNormalizesAdjustNoConsentAsUnknown() async throws {
        let suiteName = "GameAlgoSDKTests.attribution.noConsent.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let httpClient = MockHTTPClient()
        try await httpClient.enqueueJSON(["ok": true, "accepted": 1, "attributionHash": "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"])
        let sdk = GameAlgoSDK(
            gameKey: gameKey,
            baseURL: URL(string: "https://gamealgo.test")!,
            experimentIntegrationVersion: 1,
            httpClient: httpClient,
            userIdentityStore: GameAlgoUserIdentityStore(userDefaults: defaults),
            userId: "u1",
            _autoStart: false
        )

        _ = try await sdk.setAttribution(GameAlgoUserAttribution(
            provider: "adjust",
            status: "attributed",
            attribution: [
                "tracker_token": .string("unattr"),
                "network": .string("No User Consent"),
                "tracker_name": .string("No User Consent"),
            ]
        ))

        let requests = await httpClient.requests
        let body = try requestBody(requests[0])
        XCTAssertEqual(body["status"] as? String, "unknown")
    }

    func testContextIdentifierSettersAppendIndependentMappingRecords() async throws {
        let suiteName = "GameAlgoSDKTests.contextIdentifiers.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let adjustHash = GameAlgoSHA256.hash("{\"identifierType\":\"adjust_adid\",\"identifierValue\":\"adjust-1\"}")
        let firebaseHash = GameAlgoSHA256.hash("{\"identifierType\":\"firebase_app_instance_id\",\"identifierValue\":\"firebase-1\"}")
        let gaidHash = GameAlgoSHA256.hash("{\"identifierType\":\"gaid\",\"identifierValue\":null}")
        let idfaHash = GameAlgoSHA256.hash("{\"identifierType\":\"idfa\",\"identifierValue\":null}")
        let idfvHash = GameAlgoSHA256.hash("{\"identifierType\":\"idfv\",\"identifierValue\":\"idfv-1\"}")
        let httpClient = MockHTTPClient()
        try await httpClient.enqueueJSON(configResponse(version: "v1"))
        try await httpClient.enqueueJSON(["ok": true, "accepted": 1, "identifierHash": adjustHash])
        try await httpClient.enqueueJSON(["ok": true, "accepted": 1, "identifierHash": adjustHash])
        try await httpClient.enqueueJSON(["ok": true, "accepted": 1, "identifierHash": firebaseHash])
        try await httpClient.enqueueJSON(["ok": true, "accepted": 1, "identifierHash": gaidHash])
        try await httpClient.enqueueJSON(["ok": true, "accepted": 1, "identifierHash": idfaHash])
        try await httpClient.enqueueJSON(["ok": true, "accepted": 1, "identifierHash": idfvHash])
        let sdk = GameAlgoSDK(
            gameKey: gameKey,
            baseURL: URL(string: "https://gamealgo.test/algo_sdk")!,
            experimentIntegrationVersion: 1,
            httpClient: httpClient,
            userIdentityStore: GameAlgoUserIdentityStore(userDefaults: defaults),
            userId: "u1",
            _autoStart: false,
            now: { Date(timeIntervalSince1970: 1_779_962_400) }
        )

        _ = try await sdk.fetchConfig(userId: "u1")
        let first = try await sdk.setAdjustAdid("adjust-1")
        let duplicate = try await sdk.setAdjustAdid("adjust-1")
        _ = try await sdk.setFirebaseAppInstanceId("firebase-1")
        _ = try await sdk.setGoogleAdvertisingId("00000000-0000-0000-0000-000000000000")
        _ = try await sdk.setIdfa("00000000-0000-0000-0000-000000000000")
        _ = try await sdk.setIdfv("idfv-1")

        let requests = await httpClient.requests
        let identifierRequests = Array(requests.dropFirst())
        let bodies = try identifierRequests.map(requestBody)
        XCTAssertEqual(first.accepted, 1)
        XCTAssertEqual(duplicate.accepted, 1)
        XCTAssertEqual(identifierRequests.count, 6)
        XCTAssertTrue(identifierRequests.allSatisfy { $0.url.absoluteString == "https://gamealgo.test/algo_sdk/v1/context-identifiers" })
        XCTAssertEqual(bodies.compactMap { $0["identifierType"] as? String }, ["adjust_adid", "adjust_adid", "firebase_app_instance_id", "gaid", "idfa", "idfv"])
        XCTAssertEqual(bodies[0]["contextId"] as? String, "ctx-1")
        XCTAssertEqual(bodies[0]["userId"] as? String, "u1")
        XCTAssertTrue(bodies[3]["identifierValue"] is NSNull)
        XCTAssertEqual(bodies[3]["identifierHash"] as? String, gaidHash)
        XCTAssertTrue(bodies[4]["identifierValue"] is NSNull)
        XCTAssertEqual(bodies[5]["identifierValue"] as? String, "idfv-1")
    }

    func testCaidSerializesVersionsAndRejectsInvalidInputOrStaleContext() async throws {
        let httpClient = MockHTTPClient()
        try await httpClient.enqueueJSON(configResponse(version: "v1"))
        let caidHash = "sha256:ab73a93a173fae112de0e0c8efcb61f81e9328a0f55b0627811c9e206c12232b"
        let clearHash = GameAlgoSHA256.hash("{\"identifierType\":\"caid\",\"identifierValue\":null}")
        try await httpClient.enqueueJSON(["ok": true, "accepted": 1, "identifierHash": caidHash])
        for _ in 0..<2 {
            try await httpClient.enqueueJSON(["ok": true, "accepted": 1, "identifierHash": clearHash])
        }
        let sdk = GameAlgoSDK(
            gameKey: gameKey, baseURL: URL(string: "https://gamealgo.test")!,
            experimentIntegrationVersion: 1,
            httpClient: httpClient, cacheStorage: nil, userId: "u1",
            _autoStart: false, eventFlushInterval: 0
        )
        _ = try await sdk.fetchConfig(userId: "u1")
        let values = [
            GameAlgoCaid(caid: "CAID/Current", version: "20260002"),
            GameAlgoCaid(caid: "caid-previous", version: "20260001"),
        ]
        _ = try await sdk.setCaid(values, observedAt: "2026-10-26T00:00:00.000Z")
        _ = try await sdk.setCaid(nil)
        _ = try await sdk.setCaid([])

        let requests = await httpClient.requests
        let bodies = try requests.dropFirst().map(requestBody)
        XCTAssertEqual(bodies.count, 3)
        XCTAssertTrue(requests.dropFirst().allSatisfy { $0.url.path == "/v1/context-identifiers" })
        let encodedValues = try XCTUnwrap(bodies[0]["identifierValue"] as? String)
        XCTAssertEqual(try JSONDecoder().decode([GameAlgoCaid].self, from: Data(encodedValues.utf8)), values)
        XCTAssertEqual(bodies[0]["identifierType"] as? String, "caid")
        XCTAssertEqual(bodies[0]["identifierHash"] as? String, caidHash)
        XCTAssertEqual(bodies[0]["observedAt"] as? String, "2026-10-26T00:00:00.000Z")
        XCTAssertEqual(bodies[0]["contextId"] as? String, "ctx-1")
        XCTAssertTrue(bodies[1]["identifierValue"] is NSNull)
        XCTAssertTrue(bodies[2]["identifierValue"] is NSNull)

        let invalid: [[GameAlgoCaid]] = [
            [.init(caid: "", version: "v")], [.init(caid: "a", version: "")],
            [.init(caid: " a", version: "v")],
            [.init(caid: "a", version: "v"), .init(caid: "b", version: "v")],
            [.init(caid: String(repeating: "汉", count: 200), version: "v")],
        ]
        for input in invalid {
            do {
                _ = try await sdk.setCaid(input)
                XCTFail("Invalid CAID must be refused locally")
            } catch GameAlgoError.encodingFailed { }
        }
        let afterInvalid = await httpClient.requests
        XCTAssertEqual(afterInvalid.count, requests.count)

        try await httpClient.enqueueJSON(["ok": true, "accepted": 1])
        await sdk.tracker.newSession("identifier-next")
        await sdk.tracker.flush()
        do {
            _ = try await sdk.setCaid(values)
            XCTFail("The previous session's context must not be reused")
        } catch GameAlgoError.encodingFailed(let message) {
            XCTAssertEqual(message, "config context is not ready")
        }
        let finalRequests = await httpClient.requests
        XCTAssertEqual(finalRequests.filter { $0.url.path == "/v1/context-identifiers" }.count, 3)
    }

    func testInitializationReportsIdentifierForVendorWithoutBlockingReadiness() async throws {
        let idfvHash = GameAlgoSHA256.hash("{\"identifierType\":\"idfv\",\"identifierValue\":\"vendor-1\"}")
        let httpClient = MockHTTPClient()
        try await httpClient.enqueueJSON(configResponse(version: "v1"))
        try await httpClient.enqueueJSON(["ok": true, "accepted": 1, "identifierHash": idfvHash])
        let sdk = GameAlgoSDK(
            gameKey: gameKey,
            baseURL: URL(string: "https://gamealgo.test")!,
            experimentIntegrationVersion: 1,
            httpClient: httpClient,
            cacheStorage: nil,
            userId: "u1",
            identifierForVendorProvider: { "vendor-1" },
            _autoStart: true
        )

        let ready = await sdk.waitForReady()
        XCTAssertTrue(ready)
        var requests = await httpClient.requests
        for _ in 0..<50 where requests.count < 2 {
            try await Task.sleep(nanoseconds: 10_000_000)
            requests = await httpClient.requests
        }
        XCTAssertEqual(requests.count, 2)
        let body = try requestBody(requests[1])
        XCTAssertEqual(body["identifierType"] as? String, "idfv")
        XCTAssertEqual(body["identifierValue"] as? String, "vendor-1")
        XCTAssertEqual(body["contextId"] as? String, "ctx-1")
    }

    func testTrackerQueuesAndFlushesEventsAfterReadyIdentifiesUser() async throws {
        let suiteName = "GameAlgoSDKTests.tracker.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let httpClient = MockHTTPClient()
        try await httpClient.enqueueJSON(configResponse(
            version: "v1",
            experiments: [[
                "key": "level_generator",
                "experimentId": "exp-level-generator-001",
                "variant": "variant-a",
                "config": [String: Any](),
            ]]
        ))
        try await httpClient.enqueueJSON(["ok": true, "accepted": 1])
        let sdk = GameAlgoSDK(
            gameKey: gameKey,
            baseURL: URL(string: "https://gamealgo.test")!,
            sdkVersion: "1.2.3",
            appVersion: "4.5.6",
            experimentIntegrationVersion: 1,
            httpClient: httpClient,
            userIdentityStore: GameAlgoUserIdentityStore(userDefaults: defaults),
            userId: "u1",
            isDebug: true,
            eventFlushInterval: 0,
            now: { Date(timeIntervalSince1970: 1_779_962_400) }
        )

        let ready = await sdk.waitForReady()
        XCTAssertTrue(ready)
        let didTrackLevelEnd = await sdk.tracker.trackLevelEnd(payload: .object(["level": .number(3)]))
        XCTAssertTrue(didTrackLevelEnd)
        await sdk.tracker.flush()

        let requests = await httpClient.requests
        let body = try JSONSerialization.jsonObject(with: requests[1].body ?? Data()) as? [String: Any]
        let events = body?["events"] as? [[String: Any]]

        XCTAssertEqual(requests.count, 2)
        XCTAssertEqual(requests[1].method, .post)
        XCTAssertEqual(requests[1].url.absoluteString, "https://gamealgo.test/v1/events/batch")
        XCTAssertEqual(events?.count, 1)
        XCTAssertEqual(events?[0]["contextId"] as? String, "ctx-1")
        XCTAssertEqual(events?[0]["userId"] as? String, "u1")
        XCTAssertEqual(events?[0]["eventType"] as? String, "level_end")
        XCTAssertEqual(events?[0]["isDebug"] as? Bool, true)
        let levelPayload = events?[0]["payload"] as? [String: Any]
        XCTAssertEqual(levelPayload?["level"] as? Double, 3)
    }

    func testTrackerPersistsAfterThreeFailuresAndRestoresAfterRestart() async throws {
        let storage = MemoryCacheStorage()
        let failingUploader = QueueEventUploader(failures: 3)
        let firstTracker = GameAlgoEventTracker(
            uploader: failingUploader,
            flushInterval: 0,
            storage: storage,
            persistenceKey: "test-event-queue"
        )
        await firstTracker.identify(
            userId: "anonymous-user",
            sessionId: "session-1",
            userCreatedAt: "2026-05-28T10:00:00.000Z",
            accountUserId: "account-user"
        )
        await firstTracker.setContextId("ctx-1")
        let didTrack = await firstTracker.trackLevelEnd(payload: .object(["level": .number(7)]))
        XCTAssertTrue(didTrack)

        await firstTracker.flush()
        await firstTracker.flush()
        await firstTracker.flush()

        let jsonl = try XCTUnwrap(storage.value(cacheKey: "test-event-queue"))
        let persisted = try JSONDecoder().decode(GameAlgoEvent.self, from: Data(jsonl.utf8))
        XCTAssertEqual(persisted.contextId, "ctx-1")
        XCTAssertEqual(persisted.accountUserId, "account-user")

        let recoveredUploader = QueueEventUploader(failures: 0)
        let restoredTracker = GameAlgoEventTracker(
            uploader: recoveredUploader,
            flushInterval: 0,
            storage: storage,
            persistenceKey: "test-event-queue"
        )
        await restoredTracker.flush()
        let uploaded = await recoveredUploader.uploadedEvents()
        XCTAssertEqual(uploaded.count, 1)
        XCTAssertEqual(uploaded.first?.eventType, "level_end")
        XCTAssertNil(storage.value(cacheKey: "test-event-queue"))
    }

    func testMilestoneAddsRegistrationElapsedTimeAndStaysDeduplicatedAcrossDataVersions() async throws {
        let storage = MemoryCacheStorage()
        let identity = GameAlgoUserIdentity(
            userId: "u1",
            userCreatedAt: "1970-01-01T00:00:00.000Z",
            userCreatedLocalAt: "1970-01-01T00:00:00.000Z"
        )
        let clock = TestClock(date: Date(timeIntervalSince1970: 5))
        let uploader = QueueEventUploader(failures: 0)
        let first = GameAlgoEventTracker(
            uploader: uploader,
            flushInterval: 0,
            initialIdentity: identity,
            storage: storage,
            persistenceKey: "milestone-event-queue",
            now: { clock.now() }
        )
        await first.identify(userId: "u1", sessionId: "s1")
        await first.setContextId("ctx-v1")
        let firstAccepted = await first.trackMilestone(
            milestoneType: "new_user",
            milestonePoint: "完成引导",
            payload: .object([
                "milestoneType": .string("ignored"),
                "milestonePoint": .string("ignored"),
                "elapsedSinceRegistrationMs": .number(999_999),
            ])
        )
        let duplicateAccepted = await first.trackMilestone(
            milestoneType: "new_user",
            milestonePoint: "完成引导"
        )
        XCTAssertTrue(firstAccepted)
        XCTAssertFalse(duplicateAccepted)
        await first.flush()

        let uploaded = await uploader.uploadedEvents()
        XCTAssertEqual(uploaded.count, 1)
        XCTAssertEqual(uploaded[0].eventType, "milestone")
        XCTAssertEqual(uploaded[0].payload["milestoneType"]?.stringValue, "new_user")
        XCTAssertEqual(uploaded[0].payload["milestonePoint"]?.stringValue, "完成引导")
        XCTAssertEqual(uploaded[0].payload["elapsedSinceRegistrationMs"]?.doubleValue, 5_000)
        XCTAssertNotNil(storage.value(cacheKey: "milestone-event-queue:milestones"))

        let restored = GameAlgoEventTracker(
            uploader: QueueEventUploader(failures: 0),
            flushInterval: 0,
            initialIdentity: identity,
            storage: storage,
            persistenceKey: "milestone-event-queue",
            now: { clock.now() }
        )
        await restored.identify(userId: "u1", sessionId: "s2")
        await restored.setContextId("ctx-v1-restored")
        let restoredDuplicate = await restored.trackMilestone(
            milestoneType: "new_user",
            milestonePoint: "完成引导"
        )
        XCTAssertFalse(restoredDuplicate)

        await restored.newSession("s3")
        await restored.setContextId("ctx-v2")
        let nextVersionAccepted = await restored.trackMilestone(
            milestoneType: "new_user",
            milestonePoint: "完成引导"
        )
        XCTAssertFalse(nextVersionAccepted)
    }

    func testTrackerLimitsCustomEventsAndReportsGuardDiagnostic() async throws {
        let uploader = QueueEventUploader(failures: 0)
        let tracker = GameAlgoEventTracker(
            uploader: uploader,
            queueLimit: 3000,
            flushInterval: 0,
            initialIdentity: GameAlgoUserIdentity(userId: "u1", userCreatedAt: "2026-05-28T10:00:00.000Z", userCreatedLocalAt: "2026-05-28T18:00:00.000+08:00"),
            initialPlatform: .ios,
            initialSDKVersion: "1.0.0"
        )
        await tracker.identify(userId: "u1", sessionId: "s1")
        for _ in 0..<1000 {
            let accepted = await tracker.trackEvent("frame_sample")
            XCTAssertTrue(accepted)
        }
        let firstRejected = await tracker.trackEvent("frame_sample")
        let secondRejected = await tracker.trackEvent("frame_sample")
        XCTAssertFalse(firstRejected)
        XCTAssertFalse(secondRejected)
        for _ in 0..<100 {
            if (await uploader.diagnostics()).count == 1 { break }
            await Task.yield()
        }

        let diagnostics = await uploader.diagnostics()
        XCTAssertEqual(diagnostics.count, 1)
        XCTAssertTrue(diagnostics[0].reasonDetail.contains("eventType=_frame_sample;scope=context_event_type;limit=1000"))
    }

    func testTrackerAppliesDownloadedContextQuotaAndExemptsRevenue() async throws {
        let uploader = QueueEventUploader(failures: 0)
        let tracker = GameAlgoEventTracker(
            uploader: uploader,
            flushInterval: 0,
            initialIdentity: GameAlgoUserIdentity(userId: "u1", userCreatedAt: "2026-10-15T10:00:00.000Z", userCreatedLocalAt: "2026-10-15T18:00:00.000+08:00"),
            initialPlatform: .ios,
            initialSDKVersion: "1.0.0"
        )
        await tracker.identify(userId: "u1", sessionId: "s1")
        await tracker.setEventQuota(GameAlgoEventQuotaConfig(
            mode: "enforce",
            policyVersion: 4,
            ordinaryEventLimit: 2,
            quotaDate: "2026-10-15",
            resetAt: "2026-10-16T00:00:00.000Z",
            exemptEventTypes: ["purchase", "ad_view"]
        ))
        await tracker.setContextId("ctx-quota")

        let first = await tracker.trackLevelStart()
        let second = await tracker.trackLevelEnd()
        let firstOverflow = await tracker.trackEvent("overflow")
        let secondOverflow = await tracker.trackEvent("overflow")
        let purchase = await tracker.trackPurchase(productId: "sku", revenue: 1, currency: "USD")
        let adView = await tracker.trackAdPlacement(adPlacementId: "gap_0123456789abcdef0123456789abcdef", revenue: 1)
        XCTAssertTrue(first)
        XCTAssertTrue(second)
        XCTAssertFalse(firstOverflow)
        XCTAssertFalse(secondOverflow)
        XCTAssertTrue(purchase)
        XCTAssertTrue(adView)
        await tracker.flush()
        for _ in 0..<100 {
            if (await uploader.diagnostics()).count == 1 { break }
            await Task.yield()
        }

        let events = await uploader.uploadedEvents()
        XCTAssertEqual(events.map(\.eventType), ["level_start", "level_end", "purchase", "ad_view"])
        let diagnostics = await uploader.diagnostics()
        XCTAssertEqual(diagnostics.count, 1)
        XCTAssertEqual(diagnostics[0].reasonCode, "context_event_quota_exceeded")
        XCTAssertTrue(diagnostics[0].reasonDetail.contains("limit=2;observed=3;policyVersion=4"))
    }

    func testCustomEventsPreservePayload() async throws {
        let suiteName = "GameAlgoSDKTests.customEventExperiments.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let httpClient = MockHTTPClient()
        try await httpClient.enqueueJSON(configResponse(
            version: "v1",
            experiments: [[
                "key": "level_generator",
                "experimentId": "exp-level-generator-001",
                "variant": "variant-a",
                "config": [String: Any](),
            ]]
        ))
        try await httpClient.enqueueJSON(["ok": true, "accepted": 1])
        let sdk = GameAlgoSDK(
            gameKey: gameKey,
            baseURL: URL(string: "https://gamealgo.test")!,
            experimentIntegrationVersion: 1,
            httpClient: httpClient,
            userIdentityStore: GameAlgoUserIdentityStore(userDefaults: defaults),
            userId: "u1",
            eventFlushInterval: 0
        )

        let ready = await sdk.waitForReady()
        XCTAssertTrue(ready)
        let didTrackCustomEvent = await sdk.tracker.trackEvent(
            "custom_action",
            payload: .object(["button": .string("start"), "value": .number(2)])
        )
        XCTAssertTrue(didTrackCustomEvent)
        await sdk.tracker.flush()

        let requests = await httpClient.requests
        let body = try JSONSerialization.jsonObject(with: requests[1].body ?? Data()) as? [String: Any]
        let events = body?["events"] as? [[String: Any]]
        let payload = events?[0]["payload"] as? [String: Any]

        XCTAssertEqual(events?[0]["eventType"] as? String, "_custom_action")
        XCTAssertEqual(payload?["button"] as? String, "start")
        XCTAssertEqual(payload?["value"] as? Double, 2)
    }

    func testTrackAdPlacementSharedContract() async throws {
        let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        let fixture = try JSONSerialization.jsonObject(with: Data(contentsOf: root.appendingPathComponent("protocol/fixtures/ad-placement-event.json"))) as! [String: Any]
        let id = fixture["adPlacementId"] as! String
        let invalidIds = fixture["invalidIds"] as! [String]
        let httpClient = MockHTTPClient()
        try await httpClient.enqueueJSON(configResponse(version: "v1"))
        try await httpClient.enqueueJSON(["ok": true, "accepted": 2 + invalidIds.count])
        let suiteName = "GameAlgoSDKTests.registeredAd.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }
        let sdk = GameAlgoSDK(gameKey: gameKey, baseURL: URL(string: "https://gamealgo.test")!,experimentIntegrationVersion: 1,  httpClient: httpClient, userIdentityStore: GameAlgoUserIdentityStore(userDefaults: defaults), userId: "u1", eventFlushInterval: 0)
        let ready = await sdk.waitForReady()
        XCTAssertTrue(ready)
        for value in [Double.nan, .infinity, -.infinity] {
            let accepted = await sdk.tracker.trackAdPlacement(adPlacementId: id, revenue: value)
            XCTAssertFalse(accepted)
        }
        let payload = try JSONDecoder().decode(JSONValue.self, from: JSONSerialization.data(withJSONObject: fixture["payload"]!))
        let accepted = await sdk.tracker.trackAdPlacement(adPlacementId: id, revenue: fixture["revenue"] as! Double, network: fixture["network"] as? String, payload: payload)
        XCTAssertTrue(accepted)
        let zero = await sdk.tracker.trackAdPlacement(adPlacementId: id, revenue: 0)
        XCTAssertTrue(zero)
        for invalid in invalidIds {
            let fallbackAccepted = await sdk.tracker.trackAdPlacement(adPlacementId: invalid, revenue: 0)
            XCTAssertTrue(fallbackAccepted)
        }
        await sdk.tracker.flush()
        let requests = await httpClient.requests
        let body = try JSONSerialization.jsonObject(with: requests[1].body!) as! [String: Any]
        let events = body["events"] as! [[String: Any]]
        XCTAssertEqual(events.count, 2 + invalidIds.count)
        XCTAssertEqual(events[0]["eventType"] as? String, "ad_view")
        XCTAssertEqual(events[0]["payload"] as? NSDictionary, fixture["expectedPayload"] as? NSDictionary)
        let fallbackPayload = events[2]["payload"] as? [String: Any]
        XCTAssertEqual(fallbackPayload?["adPlacementUnregistered"] as? Bool, true)
        XCTAssertEqual(fallbackPayload?["placement"] as? String, "未登记广告位")
        XCTAssertEqual(payload.objectValue?["placement"], .string("legacy-name"))
    }

    func testTrackSessionEndFlushesImmediately() async throws {
        let suiteName = "GameAlgoSDKTests.sessionEnd.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let httpClient = MockHTTPClient()
        try await httpClient.enqueueJSON(configResponse(version: "v1"))
        try await httpClient.enqueueJSON(["ok": true, "accepted": 1])
        let clock = TestClock(date: Date(timeIntervalSince1970: 1_779_962_400))
        let sdk = GameAlgoSDK(
            gameKey: gameKey,
            baseURL: URL(string: "https://gamealgo.test")!,
            experimentIntegrationVersion: 1,
            httpClient: httpClient,
            userIdentityStore: GameAlgoUserIdentityStore(userDefaults: defaults),
            userId: "u1",
            eventFlushInterval: 0,
            now: { clock.now() }
        )

        let ready = await sdk.waitForReady()
        XCTAssertTrue(ready)
        await sdk.tracker.enableLifecycle(foreground: true)
        clock.advance(2.5)
        sdk.tracker.lifecycleJournal.sample(foreground: true, at: clock.now())
        XCTAssertEqual(sdk.getForegroundTimeMs(), 1000, "SDK exposes a synchronous read of the tracker clock")
        let didTrackSessionEnd = await sdk.tracker.trackSessionEnd(payload: .object(["reason": .string("background")]))
        XCTAssertTrue(didTrackSessionEnd)

        let requests = await httpClient.requests
        let body = try JSONSerialization.jsonObject(with: requests[1].body ?? Data()) as? [String: Any]
        let events = body?["events"] as? [[String: Any]]
        let sessionEnd = events?.last
        let sessionEndPayload = sessionEnd?["payload"] as? [String: Any]

        XCTAssertEqual(requests.count, 2)
        XCTAssertEqual(requests[1].url.absoluteString, "https://gamealgo.test/v1/events/batch")
        XCTAssertEqual(events?.map { $0["eventType"] as? String }, ["session_end"])
        XCTAssertEqual(sessionEnd?["userId"] as? String, "u1")
        XCTAssertEqual(sessionEndPayload?["reason"] as? String, "background")
        XCTAssertEqual(sessionEndPayload?["sessionDurationMs"] as? Double, 1000)
    }

    func testThrowsStructuredAPIErrors() async throws {
        let httpClient = MockHTTPClient()
        try await httpClient.enqueueJSON(
            ["error": "invalid_game_key", "message": "Unknown key"],
            statusCode: 403
        )
        let sdk = GameAlgoSDK(
            gameKey: gameKey,
            baseURL: URL(string: "https://gamealgo.test")!,
            experimentIntegrationVersion: 1,
            httpClient: httpClient,
            _autoStart: false
        )

        do {
            _ = try await sdk.fetchConfig(userId: "u1")
            XCTFail("Expected API error")
        } catch let error as GameAlgoError {
            XCTAssertEqual(error, .apiError(statusCode: 403, code: "invalid_game_key", message: "Unknown key"))
        }
    }

    func testDDAControllerPersistsBehaviorWindowAndReturnsDecision() async throws {
        let storage = MemoryDDAStorage()
        let httpClient = MockHTTPClient()
        try await httpClient.enqueueJSON(configResponse(version: "v1", experiments: [[
            "key": "level_dda",
            "experimentId": "exp-dda",
            "variant": "assist",
            "config": ["adjustment": "decrease"],
        ]]))
        let sdk = GameAlgoSDK(
            gameKey: gameKey,
            baseURL: URL(string: "https://gamealgo.test")!,
            experimentIntegrationVersion: 1,
            httpClient: httpClient,
            ddaStorage: storage
        )
        let ready = await sdk.waitForReady()
        XCTAssertTrue(ready)

        let dda = sdk.dda("level_dda", recentWindowSize: 2)
        try dda.recordBehavior("level_failed")
        try dda.recordBehavior("item_used", amount: 2)
        dda.completeStep("level-1")
        dda.completeStep("level-2")
        try dda.recordBehavior("mistake")

        let behavior = try XCTUnwrap(dda.snapshot(context: .object(["level": .number(3)]))["behavior"])
        XCTAssertEqual(behavior["completedSteps"]?.intValue, 2)
        XCTAssertEqual(behavior["recent"]?["level_failed"]?.doubleValue, 1)
        XCTAssertEqual(behavior["current"]?["mistake"]?.doubleValue, 1)
        XCTAssertEqual(dda.decide().adjustment, .decrease)

        let restoredSDK = GameAlgoSDK(
            gameKey: gameKey,
            baseURL: URL(string: "https://gamealgo.test")!,
            experimentIntegrationVersion: 1,
            httpClient: MockHTTPClient(),
            ddaStorage: storage,
            _autoStart: false
        )
        let restored = restoredSDK.dda("level_dda", recentWindowSize: 2)
        XCTAssertEqual(restored.snapshot()["behavior"]?["lifetime"]?["item_used"]?.doubleValue, 2)
    }

    func testRejectsUnsafeConfigFileNames() async throws {
        let sdk = GameAlgoSDK(
            gameKey: gameKey,
            baseURL: URL(string: "https://gamealgo.test")!,
            experimentIntegrationVersion: 1,
            httpClient: MockHTTPClient(),
            _autoStart: false
        )

        do {
            _ = try await sdk.fetchConfigFile("../secret.json")
            XCTFail("Expected invalid file name")
        } catch let error as GameAlgoError {
            XCTAssertEqual(error, .invalidConfigFileName("../secret.json"))
        }
    }

    private func configResponse(version: String, ttlSeconds: Int = 60, experiments: [[String: Any]] = []) -> [String: Any] {
        [
            "contextId": "ctx-1",
            "gameId": "Mahjong",
            "environment": "live",
            "configVersion": version,
            "ttlSeconds": ttlSeconds,
            "serverTime": "2026-05-28T10:00:00.000Z",
            "experiments": experiments,
            "configFiles": [],
        ]
    }

    private func sdkVariant(_ sdk: GameAlgoSDK, key: String) -> String {
        sdk.executor(key).variant(default: "control")
    }

    private func requestBody(_ request: GameAlgoHTTPRequest) throws -> [String: Any] {
        try XCTUnwrap(JSONSerialization.jsonObject(with: request.body ?? Data()) as? [String: Any])
    }

    private func assertLocalTimestamp(_ value: Any?, sameInstantAs utcTimestamp: String? = nil) {
        guard let value = value as? String else {
            XCTFail("Expected a local timestamp string")
            return
        }
        XCTAssertNotNil(value.range(
            of: #"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}(?:Z|[+-]\d{2}:\d{2})$"#,
            options: .regularExpression
        ))
        guard let utcTimestamp else { return }
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        XCTAssertEqual(formatter.date(from: value), formatter.date(from: utcTimestamp))
    }
}

private actor MockHTTPClient: GameAlgoHTTPClient {
    private var queue: [Result<GameAlgoHTTPResponse, Error>] = []
    private(set) var requests: [GameAlgoHTTPRequest] = []

    func enqueue(_ response: GameAlgoHTTPResponse) {
        queue.append(.success(response))
    }

    func enqueueError(_ error: Error) {
        queue.append(.failure(error))
    }

    func enqueueJSON(_ payload: [String: Any], statusCode: Int = 200) throws {
        let body = try JSONSerialization.data(withJSONObject: payload)
        enqueue(
            GameAlgoHTTPResponse(
                statusCode: statusCode,
                headers: ["content-type": "application/json; charset=utf-8"],
                body: body
            )
        )
    }

    func send(_ request: GameAlgoHTTPRequest) async throws -> GameAlgoHTTPResponse {
        requests.append(request)
        guard !queue.isEmpty else {
            throw GameAlgoError.networkFailed("No mock response enqueued")
        }

        let next = queue.removeFirst()
        switch next {
        case let .success(response):
            return response
        case let .failure(error):
            throw error
        }
    }
}

private actor FixtureHTTPClient: GameAlgoHTTPClient {
    private let configData: Data
    private let scriptData: Data

    init(configData: Data, scriptData: Data) {
        self.configData = configData
        self.scriptData = scriptData
    }

    func send(_ request: GameAlgoHTTPRequest) async throws -> GameAlgoHTTPResponse {
        if request.url.path.hasSuffix("/v1/config") {
            return GameAlgoHTTPResponse(
                statusCode: 200,
                headers: ["content-type": "application/json"],
                body: configData
            )
        }
        if request.url.path.contains("/v1/scripts/") {
            return GameAlgoHTTPResponse(
                statusCode: 200,
                headers: ["content-type": "application/javascript"],
                body: scriptData
            )
        }
        if request.url.path.contains("/v1/config-files/") {
            return GameAlgoHTTPResponse(
                statusCode: 200,
                headers: ["content-type": "application/json"],
                body: Data("{}".utf8)
            )
        }
        throw GameAlgoError.networkFailed("unexpected fixture URL: \(request.url.path)")
    }
}

private actor QueueEventUploader: GameAlgoEventBatchUploading {
    private var remainingFailures: Int
    private var uploaded: [GameAlgoEvent] = []
    private var guardDiagnostics: [GameAlgoEventGuardDiagnostic] = []

    init(failures: Int) {
        remainingFailures = failures
    }

    func uploadEvents(_ events: [GameAlgoEvent]) async throws -> GameAlgoEventBatchResponse {
        if remainingFailures > 0 {
            remainingFailures -= 1
            throw GameAlgoError.networkFailed("simulated offline transport")
        }
        uploaded.append(contentsOf: events)
        return GameAlgoEventBatchResponse(ok: true, accepted: events.count)
    }

    func uploadedEvents() -> [GameAlgoEvent] {
        uploaded
    }

    func uploadEventGuardDiagnostic(_ diagnostic: GameAlgoEventGuardDiagnostic) async throws {
        guardDiagnostics.append(diagnostic)
    }

    func diagnostics() -> [GameAlgoEventGuardDiagnostic] {
        guardDiagnostics
    }
}

private final class TestClock: @unchecked Sendable {
    private var date: Date
    private let lock = NSLock()

    init(date: Date) {
        self.date = date
    }

    func now() -> Date {
        lock.lock()
        defer { lock.unlock() }
        return date
    }

    func advance(_ seconds: TimeInterval) {
        lock.lock()
        date = date.addingTimeInterval(seconds)
        lock.unlock()
    }
}

private final class MemoryCacheStorage: GameAlgoCacheStorage, @unchecked Sendable {
    private var values: [String: Data] = [:]
    private let lock = NSLock()
    private let encoder = JSONEncoder()
    private let decoder = JSONDecoder()

    func loadSnapshot(cacheKey: String) throws -> GameAlgoSnapshot? {
        lock.lock()
        let data = values[cacheKey]
        lock.unlock()
        guard let data else { return nil }
        return try decoder.decode(GameAlgoSnapshot.self, from: data)
    }

    func saveSnapshot(_ snapshot: GameAlgoSnapshot, cacheKey: String) throws {
        let data = try encoder.encode(snapshot)
        lock.lock()
        values[cacheKey] = data
        lock.unlock()
    }

    func removeSnapshot(cacheKey: String) throws {
        lock.lock()
        values.removeValue(forKey: cacheKey)
        lock.unlock()
    }

    func loadValue(cacheKey: String) throws -> String? {
        lock.lock()
        let data = values[cacheKey]
        lock.unlock()
        return data.flatMap { String(data: $0, encoding: .utf8) }
    }

    func saveValue(_ value: String, cacheKey: String) throws {
        lock.lock()
        values[cacheKey] = Data(value.utf8)
        lock.unlock()
    }

    func removeValue(cacheKey: String) throws {
        lock.lock()
        values.removeValue(forKey: cacheKey)
        lock.unlock()
    }

    func value(cacheKey: String) -> String? {
        try? loadValue(cacheKey: cacheKey)
    }
}

private final class MemoryDDAStorage: GameAlgoDDAStorage, @unchecked Sendable {
    private var values: [String: Data] = [:]
    private let lock = NSLock()

    func load(key: String) throws -> Data? {
        lock.lock()
        defer { lock.unlock() }
        return values[key]
    }

    func save(_ data: Data, key: String) throws {
        lock.lock()
        values[key] = data
        lock.unlock()
    }

    func remove(key: String) throws {
        lock.lock()
        values.removeValue(forKey: key)
        lock.unlock()
    }
}
