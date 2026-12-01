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
    }
}
