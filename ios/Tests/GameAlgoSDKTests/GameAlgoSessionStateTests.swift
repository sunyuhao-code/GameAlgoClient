import XCTest
@testable import GameAlgoSDK

final class GameAlgoSessionStateTests: XCTestCase {
    private final class MemoryStorage: GameAlgoCacheStorage, @unchecked Sendable {
        private let lock = NSLock()
        private var values: [String: String] = [:]
        func loadSnapshot(cacheKey: String) throws -> GameAlgoSnapshot? { nil }
        func saveSnapshot(_ snapshot: GameAlgoSnapshot, cacheKey: String) throws {}
        func removeSnapshot(cacheKey: String) throws {}
        func loadValue(cacheKey: String) throws -> String? {
            lock.lock(); defer { lock.unlock() }
            return values[cacheKey]
        }
        func saveValue(_ value: String, cacheKey: String) throws {
            lock.lock(); defer { lock.unlock() }
            values[cacheKey] = value
        }
        func removeValue(cacheKey: String) throws {
            lock.lock(); defer { lock.unlock() }
            values.removeValue(forKey: cacheKey)
        }
    }

    private final class RecordingUploader: GameAlgoEventBatchUploading, @unchecked Sendable {
        private let lock = NSLock()
        private var events: [GameAlgoEvent] = []
        private func append(_ batch: [GameAlgoEvent]) {
            lock.lock(); events.append(contentsOf: batch); lock.unlock()
        }
        func uploadEvents(_ batch: [GameAlgoEvent]) async throws -> GameAlgoEventBatchResponse {
            append(batch)
            return GameAlgoEventBatchResponse(ok: true, accepted: batch.count)
        }
        func allEvents() -> [GameAlgoEvent] {
            lock.lock(); defer { lock.unlock() }
            return events
        }
    }

    private final class MutableClock: @unchecked Sendable {
        private let lock = NSLock()
        private var value: Date
        init(_ initial: Date) { self.value = initial }
        func now() -> Date { lock.lock(); defer { lock.unlock() }; return value }
        func advance(_ seconds: TimeInterval) { lock.lock(); value = value.addingTimeInterval(seconds); lock.unlock() }
    }

    func testPagePhaseDwellTrailAndBackgroundSnapshot() async {
        let storage = MemoryStorage()
        let uploader = RecordingUploader()
        let clock = MutableClock(Date(timeIntervalSince1970: 1000))
        let tracker = GameAlgoEventTracker(
            uploader: uploader,
            flushInterval: 0,
            storage: storage,
            persistenceKey: "ios-state-1",
            now: { clock.now() }
        )
        await tracker.identify(userId: "u1", sessionId: "s1")
        await tracker.setContextId("ctx-1")
        await tracker.enableLifecycle(foreground: true)
        await tracker.markSessionStarted()

        await tracker.setPage("  loading  ", phase: "loading")
        clock.advance(1.0); tracker.lifecycleJournal.sample(foreground: true, at: clock.now())
        await tracker.setPage("home", phase: "lobby")
        clock.advance(1.0); tracker.lifecycleJournal.sample(foreground: true, at: clock.now())
        await tracker.setPage("home", phase: "onboarding") // repeat keeps dwell, updates phase
        clock.advance(0.5); tracker.lifecycleJournal.sample(foreground: true, at: clock.now())
        await tracker.setPage("shop") // clears stale phase
        clock.advance(0.5); tracker.lifecycleJournal.sample(foreground: true, at: clock.now())
        await tracker.setPage("battle", phase: "gameplay")
        clock.advance(1.0); tracker.lifecycleJournal.sample(foreground: true, at: clock.now())
        // Call setPage BEFORE showing ad -> background snapshot attributes to ad_revive
        await tracker.setPage("ad_revive", phase: "monetization")
        clock.advance(0.5); tracker.lifecycleJournal.sample(foreground: true, at: clock.now())
        await tracker.observeLifecycle(foreground: false, at: clock.now())
        await tracker.flush()

        let bgEnd = uploader.allEvents().last { $0.eventType == "session_end" }
        XCTAssertNotNil(bgEnd)
        XCTAssertEqual(bgEnd?.payload["currentPage"], .string("ad_revive"))
        XCTAssertEqual(bgEnd?.payload["previousPage"], .string("battle"))
        XCTAssertEqual(bgEnd?.payload["playerPhase"], .string("monetization"))
        XCTAssertEqual(bgEnd?.payload["currentPageDurationMs"], .number(500))
        XCTAssertEqual(bgEnd?.payload["pageTrail"], .array([
            .string("loading"), .string("home"), .string("shop"), .string("battle"), .string("ad_revive"),
        ]))

        // Background time must not accrue to currentPageDurationMs
        clock.advance(20.0); await tracker.observeLifecycle(foreground: true, at: clock.now())
        clock.advance(0.5); tracker.lifecycleJournal.sample(foreground: true, at: clock.now())
        await tracker.setPage("settlement", phase: "settlement")
        clock.advance(0.75); tracker.lifecycleJournal.sample(foreground: true, at: clock.now())
        _ = await tracker.trackSessionEnd()

        let end = uploader.allEvents().last { $0.eventType == "session_end" }
        XCTAssertEqual(end?.payload["currentPage"], .string("settlement"))
        XCTAssertEqual(end?.payload["previousPage"], .string("ad_revive"))
        XCTAssertEqual(end?.payload["playerPhase"], .string("settlement"))
        XCTAssertEqual(end?.payload["currentPageDurationMs"], .number(750))
        XCTAssertEqual(end?.payload["pageTrail"], .array([
            .string("home"), .string("shop"), .string("battle"), .string("ad_revive"), .string("settlement"),
        ]))
    }

    func testCustomStateCapsClearCountersAndNewSessionReset() async {
        let storage = MemoryStorage()
        let uploader = RecordingUploader()
        let clock = MutableClock(Date(timeIntervalSince1970: 2000))
        let tracker = GameAlgoEventTracker(
            uploader: uploader,
            flushInterval: 0,
            storage: storage,
            persistenceKey: "ios-state-2",
            now: { clock.now() }
        )
        await tracker.identify(userId: "u1", sessionId: "s1")
        await tracker.setContextId("ctx-1")
        await tracker.enableLifecycle(foreground: true)

        await tracker.setPage("battle", phase: "gameplay")
        await tracker.setSessionState([
            "gold": .number(420),
            "is_vip": .bool(true),
            "longText": .string(String(repeating: "a", count: 80)),
            "bad_obj": .object(["nested": .number(1)]),
            "1bad": .string("no"),
        ])
        _ = await tracker.trackLevelStart(payload: .object(["level_attempt_id": .string("a1")]))
        _ = await tracker.trackLevelEnd(payload: .object(["level_attempt_id": .string("a1"), "result": .string("win")]))
        _ = await tracker.trackLevelStart(payload: .object(["level_attempt_id": .string("a2")]))
        _ = await tracker.trackLevelEnd(payload: .object(["level_attempt_id": .string("a2"), "result": .string("lose")]))
        _ = await tracker.trackAdPlacement(adPlacementId: "gap_0123456789abcdef0123456789abcdef", revenue: 0.12, network: "admob")
        _ = await tracker.trackPurchase(productId: "pack", revenue: 6, currency: "CNY")

        clock.advance(2.0)
        await tracker.newSession("s2")
        await tracker.setContextId("ctx-2")
        await tracker.flush()

        let oldEnd = uploader.allEvents().last { $0.sessionId == "s1" && $0.eventType == "session_end" }
        XCTAssertEqual(oldEnd?.payload["currentPage"], .string("battle"))
        XCTAssertEqual(oldEnd?.payload["customState"], .object([
            "gold": .number(420),
            "is_vip": .bool(true),
            "longText": .string(String(repeating: "a", count: 64)),
        ]))
        XCTAssertEqual(oldEnd?.payload["sessionCounters"], .object([
            "levelsStarted": .number(2),
            "levelsCompleted": .number(1),
            "levelsFailed": .number(1),
            "adsViewed": .number(1),
            "purchases": .number(1),
        ]))

        // s2 should be cleanly reset; test 1024B UTF-8 cap & clearSessionState
        var heavy: [String: JSONValue] = [:]
        for i in 1...16 { heavy["p_\(i)"] = .string(String(repeating: "中", count: 30)) }
        await tracker.setSessionState(heavy)
        _ = await tracker.trackSessionEnd()
        let s2End = uploader.allEvents().last { $0.sessionId == "s2" && $0.eventType == "session_end" }
        XCTAssertNil(s2End?.payload["currentPage"])
        XCTAssertNil(s2End?.payload["sessionCounters"])
        if case let .object(custom) = s2End?.payload["customState"] {
            let bytes = (try? JSONEncoder().encode(JSONValue.object(custom)).count) ?? Int.max
            XCTAssertLessThanOrEqual(bytes, 1024)
        } else {
            XCTFail("expected bounded customState")
        }

        await tracker.clearSessionState()
        await tracker.newSession("s3")
        await tracker.setContextId("ctx-3")
        clock.advance(2.0)
        _ = await tracker.trackSessionEnd()
        let s3End = uploader.allEvents().last { $0.sessionId == "s3" && $0.eventType == "session_end" }
        XCTAssertNil(s3End?.payload["customState"])
    }

    func testProcessRestartCrashRecoveryCarriesLastState() async {
        let storage = MemoryStorage()
        let uploader1 = RecordingUploader()
        let clock = MutableClock(Date(timeIntervalSince1970: 5000))
        let first = GameAlgoEventTracker(
            uploader: uploader1,
            flushInterval: 0,
            storage: storage,
            persistenceKey: "ios-state-crash",
            now: { clock.now() }
        )
        await first.identify(userId: "u1", sessionId: "s-crash-1")
        await first.setContextId("ctx-crash-1")
        await first.enableLifecycle(foreground: true)
        await first.markSessionStarted()
        await first.setPage("boss_room", phase: "gameplay")
        await first.setSessionState(["hp": .number(25)])
        _ = await first.trackLevelStart(payload: .object(["level_attempt_id": .string("b1")]))
        clock.advance(1.0); first.lifecycleJournal.sample(foreground: true, at: clock.now())
        clock.advance(2.0)
        // Trigger throttled persistence on state update before abrupt kill
        await first.setSessionState(["revived": .bool(true)])

        let uploader2 = RecordingUploader()
        let second = GameAlgoEventTracker(
            uploader: uploader2,
            flushInterval: 0,
            storage: storage,
            persistenceKey: "ios-state-crash",
            now: { clock.now() }
        )
        await second.identify(userId: "u1", sessionId: "s-crash-2")
        await second.setContextId("ctx-crash-2")
        await second.enableLifecycle(foreground: true)
        await second.flush()

        let recovered = uploader2.allEvents().first { $0.sessionId == "s-crash-1" && $0.eventType == "session_end" }
        XCTAssertNotNil(recovered)
        XCTAssertEqual(recovered?.payload["reason"], .string("process_restart"))
        XCTAssertEqual(recovered?.payload["currentPage"], .string("boss_room"))
        XCTAssertEqual(recovered?.payload["playerPhase"], .string("gameplay"))
        XCTAssertEqual(recovered?.payload["currentPageDurationMs"], .number(1000))
        XCTAssertEqual(recovered?.payload["customState"], .object(["hp": .number(25), "revived": .bool(true)]))
        XCTAssertEqual(recovered?.payload["sessionCounters"], .object([
            "levelsStarted": .number(1),
            "levelsCompleted": .number(0),
            "levelsFailed": .number(0),
            "adsViewed": .number(0),
            "purchases": .number(0),
        ]))
        XCTAssertEqual(recovered?.payload["snapshotSeq"], .number(1))
        XCTAssertEqual(recovered?.payload["sessionSeq"], .number(1))
    }

    private final class RecordingHTTPClient: GameAlgoHTTPClient, @unchecked Sendable {
        private let lock = NSLock()
        private var events: [GameAlgoEvent] = []
        private var configSessions: [String] = []
        private let decoder = JSONDecoder()

        func send(_ request: GameAlgoHTTPRequest) async throws -> GameAlgoHTTPResponse {
            if request.url.path.hasSuffix("/v1/config") {
                var count = 0
                if let body = request.body,
                   let obj = try? JSONSerialization.jsonObject(with: body) as? [String: Any],
                   let sid = obj["sessionId"] as? String {
                    count = recordConfigSession(sid)
                }
                let res = """
                {"contextId":"ctx-ios-idle-\(count)","gameId":"g1","environment":"live","configVersion":"1","ttlSeconds":60,"serverTime":"2026-01-01T00:00:00Z","experiments":[],"configFiles":[]}
                """
                return GameAlgoHTTPResponse(statusCode: 200, headers: [:], body: Data(res.utf8))
            }
            if request.url.path.hasSuffix("/v1/events/batch"), let body = request.body {
                struct Batch: Decodable { let events: [GameAlgoEvent] }
                if let parsed = try? decoder.decode(Batch.self, from: body) {
                    recordEvents(parsed.events)
                    let res = "{\"ok\":true,\"accepted\":\(parsed.events.count)}"
                    return GameAlgoHTTPResponse(statusCode: 200, headers: [:], body: Data(res.utf8))
                }
            }
            return GameAlgoHTTPResponse(statusCode: 200, headers: [:], body: Data("{\"ok\":true}".utf8))
        }

        private func recordConfigSession(_ sid: String) -> Int {
            lock.lock(); defer { lock.unlock() }
            configSessions.append(sid)
            return configSessions.count
        }

        private func recordEvents(_ batch: [GameAlgoEvent]) {
            lock.lock(); defer { lock.unlock() }
            events.append(contentsOf: batch)
        }

        func uploadedEvents() -> [GameAlgoEvent] {
            lock.lock(); defer { lock.unlock() }; return events
        }

        func requestedConfigSessions() -> [String] {
            lock.lock(); defer { lock.unlock() }; return configSessions
        }
    }

    func testPreviousPageSnapshotSeqSessionSeqPersistenceAndMonotonicIdleRotation() async throws {
        let suiteName = "gamealgo.ios.seq.test.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suiteName))
        addTeardownBlock { defaults.removePersistentDomain(forName: suiteName) }
        let identityStore = GameAlgoUserIdentityStore(userDefaults: defaults)
        let storage = MemoryStorage()
        let http = RecordingHTTPClient()
        let clock = MutableClock(Date(timeIntervalSince1970: 10_000))

        let sdk = GameAlgoSDK(
            gameKey: "ga_live_ios_seq_test",
            baseURL: URL(string: "https://ios.test")!,
            experimentIntegrationVersion: 1,
            httpClient: http,
            cacheStorage: storage,
            ddaStorage: nil,
            userIdentityStore: identityStore,
            userId: "u-ios-seq",
            sessionId: "s-ios-1",
            _autoStart: false,
            eventFlushInterval: 0,
            logger: nil,
            now: { clock.now() }
        )
        // Give init's async rotation-hook Task a turn to register
        try await Task.sleep(nanoseconds: 20_000_000)

        await sdk.tracker.identify(userId: "u-ios-seq", sessionId: "s-ios-1")
        await sdk.tracker.setContextId("ctx-ios-1")
        await sdk.tracker.enableLifecycle(foreground: true)
        await sdk.tracker.markSessionStarted()

        var monoMs: Double = 100_000
        await sdk.setPage("home", phase: "lobby")
        clock.advance(2.0); monoMs += 2000; sdk.tracker.lifecycleJournal.sample(foreground: true, at: clock.now())
        await sdk.tracker.observeLifecycle(foreground: false, at: clock.now(), monotonicNowMs: monoMs)
        await sdk.tracker.flush()

        let bg1 = try XCTUnwrap(http.uploadedEvents().last { $0.sessionId == "s-ios-1" && $0.eventType == "session_end" })
        XCTAssertEqual(bg1.payload["currentPage"], .string("home"))
        XCTAssertNil(bg1.payload["previousPage"])
        XCTAssertEqual(bg1.payload["snapshotSeq"], .number(1))
        XCTAssertEqual(bg1.payload["sessionSeq"], .number(1))

        // Wall-clock jumps +45 min but monotonic only +5 min -> must NOT rotate
        clock.advance(45 * 60); monoMs += 5 * 60 * 1000
        await sdk.tracker.observeLifecycle(foreground: true, at: clock.now(), monotonicNowMs: monoMs)
        let afterShort = await sdk.tracker.currentSessionId()
        XCTAssertEqual(afterShort, "s-ios-1")

        // Second snapshot on same session gets snapshotSeq=2 and previousPage=home
        await sdk.setPage("battle", phase: "gameplay")
        clock.advance(2.0); monoMs += 2000
        await sdk.tracker.observeLifecycle(foreground: false, at: clock.now(), monotonicNowMs: monoMs)
        await sdk.tracker.flush()
        let bg2 = try XCTUnwrap(http.uploadedEvents().last { $0.sessionId == "s-ios-1" && $0.eventType == "session_end" })
        XCTAssertEqual(bg2.payload["currentPage"], .string("battle"))
        XCTAssertEqual(bg2.payload["previousPage"], .string("home"))
        XCTAssertEqual(bg2.payload["snapshotSeq"], .number(2))
        XCTAssertEqual(bg2.payload["sessionSeq"], .number(1))

        let oldEndsBefore = http.uploadedEvents().filter { $0.sessionId == "s-ios-1" && $0.eventType == "session_end" }.count

        // Monotonic elapsed >= 30 min -> rotates without redundant new_session end, refreshes config, increments sessionSeq to 2
        clock.advance(30 * 60); monoMs += 30 * 60 * 1000
        await sdk.tracker.observeLifecycle(foreground: true, at: clock.now(), monotonicNowMs: monoMs)
        let rotatedSession = await sdk.tracker.currentSessionId()
        XCTAssertNotEqual(rotatedSession, "s-ios-1")

        // Wait for async config refresh for rotatedSession
        for _ in 0..<100 {
            if http.requestedConfigSessions().contains(rotatedSession) { break }
            try await Task.sleep(nanoseconds: 20_000_000)
        }
        XCTAssertTrue(http.requestedConfigSessions().contains(rotatedSession))

        await sdk.tracker.flush()
        let oldEndsAfter = http.uploadedEvents().filter { $0.sessionId == "s-ios-1" && $0.eventType == "session_end" }
        XCTAssertEqual(oldEndsAfter.count, oldEndsBefore)
        XCTAssertFalse(oldEndsAfter.contains { $0.payload["reason"] == .string("new_session") })

        clock.advance(2.0)
        _ = await sdk.tracker.trackSessionEnd()
        let rotatedEnd = try XCTUnwrap(http.uploadedEvents().last { $0.sessionId == rotatedSession && $0.eventType == "session_end" })
        XCTAssertEqual(rotatedEnd.payload["snapshotSeq"], .number(1))
        XCTAssertEqual(rotatedEnd.payload["sessionSeq"], .number(2))

        // Cold restart sharing UserDefaults continues sessionSeq at 3
        let sdk2 = GameAlgoSDK(
            gameKey: "ga_live_ios_seq_test",
            baseURL: URL(string: "https://ios.test")!,
            experimentIntegrationVersion: 1,
            httpClient: http,
            cacheStorage: storage,
            ddaStorage: nil,
            userIdentityStore: identityStore,
            userId: "u-ios-seq",
            sessionId: "s-ios-3",
            _autoStart: false,
            eventFlushInterval: 0,
            logger: nil,
            now: { clock.now() }
        )
        await sdk2.tracker.identify(userId: "u-ios-seq", sessionId: "s-ios-3")
        await sdk2.tracker.setContextId("ctx-ios-3")
        clock.advance(2.0)
        _ = await sdk2.tracker.trackSessionEnd()
        let coldRestartEnd = try XCTUnwrap(http.uploadedEvents().last { $0.sessionId == "s-ios-3" && $0.eventType == "session_end" })
        XCTAssertEqual(coldRestartEnd.payload["snapshotSeq"], .number(1))
        XCTAssertEqual(coldRestartEnd.payload["sessionSeq"], .number(3))
    }
}
