import XCTest
@testable import GameAlgoSDK

final class GameAlgoLifecycleTests: XCTestCase {
    func testIncrementalRecordsAndCompactionRecoverWithoutRewritingSnapshots() throws {
        let storage = storage()
        let journal = GameAlgoLifecycleJournal(storage: storage, key: "incremental")
        journal.activate(template("session"), startedAt: date(1000), hasEnd: false, foreground: true, pending: [])
        let events = (0..<300).map { GameAlgoEvent(eventId: "row-\($0)", contextId: "ctx", userId: "user", sessionId: "session", eventType: "level_end") }
        for event in events { journal.record(event) }
        let snapshot = try XCTUnwrap(storage.loadValue(cacheKey: "incremental"))
        journal.record(GameAlgoEvent(eventId: "tail", contextId: "ctx", userId: "user", sessionId: "session", eventType: "level_end"))
        XCTAssertEqual(try storage.loadValue(cacheKey: "incremental"), snapshot)
        let records = try storage.loadJournalRecords(cacheKey: "incremental")
        let last = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(records.last!.utf8)) as? [String: Any])
        XCTAssertEqual((last["put"] as? [Any])?.count, 1)
        XCTAssertEqual(GameAlgoLifecycleJournal(storage: storage, key: "incremental").pending().count, 301)
        journal.acknowledge(Array(events.prefix(100)))
        XCTAssertEqual(GameAlgoLifecycleJournal(storage: storage, key: "incremental").pending().count, 201)
    }

    func testFailedIncrementalWritesRetryPendingMutationsAndOldCompactedRecordsAreSkipped() {
        let storage = IncrementalMemory()
        let journal = GameAlgoLifecycleJournal(storage: storage, key: "journal")
        journal.activate(template("session"), startedAt: date(1000), hasEnd: false, foreground: true, pending: [])
        storage.fail = true
        for id in ["failed-a", "failed-b"] {
            journal.record(GameAlgoEvent(eventId: id, contextId: "ctx", userId: "user", sessionId: "session", eventType: "level_end"))
        }
        XCTAssertFalse(journal.isDurable())
        storage.fail = false
        journal.record(GameAlgoEvent(eventId: "success", contextId: "ctx", userId: "user", sessionId: "session", eventType: "level_end"))
        XCTAssertEqual(GameAlgoLifecycleJournal(storage: storage, key: "journal").pending().count, 3)
        for id in 0..<260 {
            journal.record(GameAlgoEvent(eventId: "retained-\(id)", contextId: "ctx", userId: "user", sessionId: "session", eventType: "level_end"))
        }
        XCTAssertEqual(GameAlgoLifecycleJournal(storage: storage, key: "journal").pending().count, 263)
    }

    private final class IncrementalMemory: GameAlgoJournalStorage, @unchecked Sendable {
        var values: [String: String] = [:]
        var records: [String] = []
        var fail = false
        func loadSnapshot(cacheKey: String) throws -> GameAlgoSnapshot? { nil }
        func saveSnapshot(_ snapshot: GameAlgoSnapshot, cacheKey: String) throws {}
        func removeSnapshot(cacheKey: String) throws {}
        func loadValue(cacheKey: String) throws -> String? { values[cacheKey] }
        func saveValue(_ value: String, cacheKey: String) throws { values[cacheKey] = value }
        func removeValue(cacheKey: String) throws { values.removeValue(forKey: cacheKey) }
        func loadJournalRecords(cacheKey: String) throws -> [String] { records }
        func appendJournalRecord(_ value: String, sequence: UInt64, cacheKey: String) throws {
            if fail { throw GameAlgoError.invalidResponse }
            records.append(value)
        }
        func compactJournal(_ value: String, cacheKey: String) throws { values[cacheKey] = value }
    }
    private func storage() -> GameAlgoFileCacheStorage {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("gamealgo-lifecycle-tests-\(UUID())")
        addTeardownBlock { try? FileManager.default.removeItem(at: directory) }
        return GameAlgoFileCacheStorage(directory: directory, fallback: nil)
    }
    private func template(_ session: String, context: String = "ctx") -> GameAlgoEvent {
        GameAlgoEvent(eventId: "template", contextId: context, userId: "user", sessionId: session, eventType: "session_end")
    }
    private func date(_ seconds: Double) -> Date { Date(timeIntervalSince1970: seconds) }

    func testSessionEndReentrySharesManualAndLifecycleWindowAndClosesRapidResume() throws {
        let storage = storage()
        let journal = GameAlgoLifecycleJournal(storage: storage, key: "reentry")
        journal.activate(template("session"), startedAt: date(1000), hasEnd: false, foreground: true, pending: [])
        var manual = template("session")
        manual.eventId = "manual"
        XCTAssertTrue(journal.record(manual, at: date(1001)))
        journal.observe(foreground: false, at: date(1001.2))
        manual.eventId = "manual-again"
        XCTAssertFalse(journal.record(manual, at: date(1001.3)))
        XCTAssertEqual(journal.pending().count, 1)
        journal.acknowledge(journal.pending())
        journal.observe(foreground: true, at: date(1001.4))
        journal.observe(foreground: false, at: date(1001.5))
        XCTAssertTrue(journal.pending().isEmpty, "ACK does not disable reentry protection")
        let restarted = GameAlgoLifecycleJournal(storage: storage, key: "reentry")
        restarted.activate(template("new"), startedAt: date(1001.6), hasEnd: false, foreground: true, pending: [])
        XCTAssertTrue(restarted.pending().isEmpty, "a suppressed rapid end still durably closes the old marker")
        journal.observe(foreground: true, at: date(1001.9))
        journal.observe(foreground: false, at: date(1002))
        XCTAssertEqual(journal.pending().count, 1, "suppressed calls do not slide the window")
        manual.eventId = "after-auto"
        XCTAssertFalse(journal.record(manual, at: date(1002.1)))
        journal.activate(template("next"), startedAt: date(1002.1), hasEnd: false, foreground: true, pending: [])
        XCTAssertTrue(journal.record(template("next"), at: date(1002.1)), "new sessions are independent")
        XCTAssertEqual(journal.pending().count, 2)
    }

    func testManualSessionEndReentryStillFlushesAndOrdinaryEventsAreUnaffected() async throws {
        let uploader = LifecycleUploader()
        let tracker = GameAlgoEventTracker(uploader: uploader, flushInterval: 0,
                                          now: { Date(timeIntervalSince1970: 1000) })
        await tracker.identify(userId: "user", sessionId: "session")
        await tracker.setContextId("ctx")
        _ = await tracker.trackSessionEnd()
        _ = await tracker.trackLevelStart()
        let repeated = await tracker.trackSessionEnd()
        XCTAssertTrue(repeated)
        let events = await uploader.events
        XCTAssertEqual(events.map(\.eventType), ["session_end", "level_start"], "duplicate ends still flush other pending events")
        await tracker.newSession("next")
        await tracker.setContextId("next-ctx")
        _ = await tracker.trackSessionEnd()
        let afterRotation = await uploader.events
        XCTAssertEqual(afterRotation.filter { $0.eventType == "session_end" }.map(\.sessionId), ["session", "next"])
    }

    func testForegroundClockIsReadOnlyAndOutlivesSessions() throws {
        let storage = storage()
        let journal = GameAlgoLifecycleJournal(storage: storage, key: "journal")
        XCTAssertEqual(journal.getForegroundTimeMs(), 0)
        journal.activate(template("old"), startedAt: date(1000), hasEnd: false, foreground: true, pending: [])
        journal.sample(foreground: true, at: date(1001))
        let start = journal.getForegroundTimeMs()
        let saved = try storage.loadValue(cacheKey: "journal")
        for _ in 0..<100 { XCTAssertEqual(journal.getForegroundTimeMs(), 1000) }
        XCTAssertEqual(try storage.loadValue(cacheKey: "journal"), saved)
        journal.activate(template("next"), startedAt: date(1001), hasEnd: false, foreground: nil, pending: [])
        XCTAssertEqual(journal.getForegroundTimeMs(), start)
        journal.sample(foreground: true, at: date(1002))
        XCTAssertEqual(journal.getForegroundTimeMs() - start, 1000)
        XCTAssertEqual(journal.duration(sessionId: "next"), 1000)
        journal.observe(foreground: false, at: date(1002))
        journal.sample(foreground: false, at: date(9000))
        XCTAssertEqual(journal.getForegroundTimeMs(), 2000)
        XCTAssertEqual(journal.pending().last?.payload["sessionDurationMs"], .number(1000))
        journal.sample(foreground: true, at: date(9001)) // no foreground notification
        journal.sample(foreground: true, at: date(9002))
        let before = journal.getForegroundTimeMs()
        journal.activate(template("third"), startedAt: date(9002), hasEnd: false, foreground: nil, pending: [])
        journal.sample(foreground: true, at: date(9003))
        XCTAssertEqual(journal.getForegroundTimeMs(), before + 1000, "rotation preserves live sample state")
        let restarted = GameAlgoLifecycleJournal(storage: storage, key: "journal")
        XCTAssertEqual(restarted.getForegroundTimeMs(), 0, "previous process totals are never restored")
    }

    func testRecoveryUsesLastHeartbeatAndAnIdempotentEvent() throws {
        let storage = storage()
        let first = GameAlgoLifecycleJournal(storage: storage, key: "journal")
        first.activate(template("old"), startedAt: date(1000), hasEnd: false, foreground: true, pending: [])
        for second in 1001...1010 { first.sample(foreground: true, at: date(Double(second))) }
        first.observe(foreground: true, at: date(1010))
        let second = GameAlgoLifecycleJournal(storage: storage, key: "journal")
        second.activate(template("new"), startedAt: date(9000), hasEnd: false, foreground: true, pending: [])
        let recovered = try XCTUnwrap(second.pending().first)
        XCTAssertEqual(recovered.sessionId, "old")
        XCTAssertEqual(recovered.payload["reason"], .string("process_restart"))
        XCTAssertEqual(recovered.payload["sessionDurationMs"], .number(10_000))
        XCTAssertEqual(recovered.payload["endTimeEstimated"], .bool(true))
        XCTAssertEqual(recovered.timestamp, GameAlgoEventBatchUploader.isoTimestamp(date(1010)))
        let third = GameAlgoLifecycleJournal(storage: storage, key: "journal")
        third.activate(template("third"), startedAt: date(10_000), hasEnd: false, foreground: true, pending: [])
        let old = third.pending().filter { $0.sessionId == "old" }
        XCTAssertEqual(old, [recovered])
        third.acknowledge(old)
        let fourth = GameAlgoLifecycleJournal(storage: storage, key: "journal")
        fourth.activate(template("fourth"), startedAt: date(11_000), hasEnd: false, foreground: true, pending: [])
        XCTAssertFalse(fourth.pending().contains { $0.sessionId == "old" })
    }

    func testBackgroundIsDurableBeforeUploadAndResumeKeepsIdentity() async throws {
        let storage = storage()
        let uploader = LifecycleUploader()
        let tracker = GameAlgoEventTracker(uploader: uploader, flushInterval: 0, storage: storage,
                                          persistenceKey: "queue", now: { Date(timeIntervalSince1970: 1000) })
        await tracker.identify(userId: "user", sessionId: "same-session")
        await tracker.setContextId("ctx")
        await tracker.enableLifecycle(foreground: true)
        for second in 1001...1003 { tracker.lifecycleJournal.sample(foreground: true, at: date(Double(second))) }
        tracker.lifecycleJournal.observe(foreground: false, at: date(1003))
        let committed = GameAlgoLifecycleJournal(storage: storage, key: "queue:lifecycle")
        XCTAssertEqual(committed.pending().last?.eventType, "session_end", "UIKit commits the end synchronously before an actor task runs")
        await tracker.flush()
        tracker.lifecycleJournal.observe(foreground: true, at: date(1010))
        for second in 1011...1013 { tracker.lifecycleJournal.sample(foreground: true, at: date(Double(second))) }
        tracker.lifecycleJournal.observe(foreground: false, at: date(1013))
        await tracker.flush()
        let events = await uploader.events
        XCTAssertEqual(events.count, 2)
        XCTAssertEqual(events.map(\.sessionId), ["same-session", "same-session"])
        XCTAssertEqual(events.map { $0.payload["sessionDurationMs"] }, [.number(3000), .number(6000)])
        XCTAssertNotEqual(events[0].eventId, events[1].eventId)
        let current = await tracker.currentSessionId()
        XCTAssertEqual(current, "same-session")
        await tracker.newSession("explicit")
        await tracker.flush()
        let afterSwitch = await uploader.events
        XCTAssertEqual(afterSwitch.count, 2, "an already-backgrounded old session must not gain an extended end")
        let restart = GameAlgoLifecycleJournal(storage: storage, key: "queue:lifecycle")
        restart.activate(template("new"), startedAt: date(9000), hasEnd: false, foreground: true, pending: [])
        XCTAssertFalse(restart.pending().contains { $0.sessionId == "same-session" }, "normal background and ACK leave a closed old marker")
    }

    func testSamplesRecoverWithoutResumeAndDoNotWriteEverySecond() throws {
        let storage = storage()
        let journal = GameAlgoLifecycleJournal(storage: storage, key: "journal")
        journal.activate(template("same"), startedAt: date(1000), hasEnd: false, foreground: true, pending: [])
        let initial = try storage.loadValue(cacheKey: "journal")
        journal.sample(foreground: true, at: date(1001))
        journal.sample(foreground: true, at: date(1042)) // delayed callback, no catch-up
        XCTAssertEqual(journal.duration(sessionId: "same"), 2000)
        XCTAssertEqual(try storage.loadValue(cacheKey: "journal"), initial)
        journal.observe(foreground: false, at: date(1042))
        journal.sample(foreground: false, at: date(1100)) // native timer can run in background
        XCTAssertEqual(journal.duration(sessionId: "same"), 2000)
        journal.sample(foreground: true, at: date(1200)) // no foreground notification
        journal.sample(foreground: true, at: date(1201))
        XCTAssertEqual(journal.duration(sessionId: "same"), 3000)
        journal.observe(foreground: true, at: date(1201)) // checkpoint rearms recovery
        journal.sample(foreground: true, at: date(1202))
        let restored = GameAlgoLifecycleJournal(storage: storage, key: "journal")
        restored.activate(template("next"), startedAt: date(9000), hasEnd: false, foreground: true, pending: [])
        let recovered = try XCTUnwrap(restored.pending().first { $0.payload["reason"] == .string("process_restart") })
        XCTAssertEqual(recovered.payload["sessionDurationMs"], .number(3000), "only the last durable duration is recovered")
        journal.activate(template("same"), startedAt: date(1000), hasEnd: false, foreground: nil, pending: [])
        XCTAssertEqual(journal.duration(sessionId: "same"), 4000, "metadata refresh keeps duration")
        journal.activate(template("next"), startedAt: date(1202), hasEnd: false, foreground: nil, pending: [])
        XCTAssertEqual(journal.duration(sessionId: "next"), 0)
    }

    func testBackgroundDuringAnInflightUploadIsNotLostOrRemovedByItsAck() async throws {
        let uploader = LifecycleUploader(blockFirst: true)
        let tracker = GameAlgoEventTracker(uploader: uploader, flushInterval: 0, storage: storage(),
                                          persistenceKey: "queue", now: { Date(timeIntervalSince1970: 1000) })
        await tracker.identify(userId: "user", sessionId: "session")
        await tracker.setContextId("ctx")
        await tracker.enableLifecycle(foreground: true)
        _ = await tracker.trackLevelStart()
        let first = Task { await tracker.flush() }
        while !(await uploader.started) { await Task.yield() }
        tracker.lifecycleJournal.observe(foreground: false, at: date(1010))
        let background = Task { await tracker.flush() }
        XCTAssertEqual(tracker.lifecycleJournal.pending().count, 2, "both the in-flight row and new end are durable")
        await uploader.release()
        await first.value
        await background.value
        let events = await uploader.events
        XCTAssertEqual(events.map(\.eventType), ["level_start", "session_end"])
        XCTAssertTrue(tracker.lifecycleJournal.pending().isEmpty)
    }

    func testUnboundRecoveryRetainsTheOldConfigRequestAndContextOwnership() async throws {
        let storage = storage()
        let first = GameAlgoLifecycleJournal(storage: storage, key: "queue:lifecycle")
        first.activate(template("old", context: ""), startedAt: date(1000), hasEnd: false, foreground: true, pending: [])
        first.retainConfig(sessionId: "old", body: Data("{\"sessionId\":\"old\",\"userId\":\"user\"}".utf8))
        first.observe(foreground: true, at: date(1010))
        let uploader = LifecycleUploader()
        let tracker = GameAlgoEventTracker(uploader: uploader, flushInterval: 0, storage: storage,
                                          persistenceKey: "queue", now: { Date(timeIntervalSince1970: 9000) })
        await tracker.identify(userId: "user", sessionId: "new")
        await tracker.enableLifecycle(foreground: true)
        await tracker.setLifecycleContextRecovery { body in
            let request = try JSONSerialization.jsonObject(with: body) as! [String: String]
            XCTAssertEqual(request["sessionId"], "old")
            return "old-context"
        }
        await tracker.flush()
        let events = await uploader.events
        XCTAssertEqual(events.count, 1)
        XCTAssertEqual(events[0].sessionId, "old")
        XCTAssertEqual(events[0].contextId, "old-context")
        let session = await tracker.currentSessionId()
        XCTAssertEqual(session, "new")
    }

    func testAnonymousToExplicitUserOfflineRecoveryAcrossRestart() async throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("gamealgo-anon-switch-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }

        let suiteName = "gamealgo.test.anon.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        final class SwitchTransport: GameAlgoHTTPClient, @unchecked Sendable {
            private let lock = NSLock()
            var offline = false
            var uploadedEvents: [[String: Any]] = []
            func send(_ request: GameAlgoHTTPRequest) async throws -> GameAlgoHTTPResponse {
                if request.url.path.hasSuffix("/v1/config") {
                    let body = Data("{\"contextId\":\"ctx-ios-explicit-1\",\"gameId\":\"g1\",\"environment\":\"test\",\"configVersion\":\"v1\",\"ttlSeconds\":60,\"serverTime\":\"2026-12-14T00:00:00.000Z\",\"experiments\":[],\"configFiles\":[]}".utf8)
                    return GameAlgoHTTPResponse(statusCode: 200, headers: [:], body: body)
                }
                if request.url.path.hasSuffix("/v1/events/batch") {
                    let isOffline = lock.withLock { offline }
                    if isOffline {
                        throw URLError(.notConnectedToInternet)
                    }
                    let json = try JSONSerialization.jsonObject(with: request.body ?? Data()) as? [String: Any]
                    let events = json?["events"] as? [[String: Any]] ?? []
                    lock.withLock { uploadedEvents.append(contentsOf: events) }
                    let body = Data("{\"ok\":true,\"accepted\":\(events.count)}".utf8)
                    return GameAlgoHTTPResponse(statusCode: 200, headers: [:], body: body)
                }
                throw URLError(.badURL)
            }
        }

        let transport = SwitchTransport()
        let storage1 = GameAlgoFileCacheStorage(directory: dir, fallback: nil)
        let identityStore1 = GameAlgoUserIdentityStore(userDefaults: defaults)
        let first = GameAlgoSDK(
            gameKey: "ga_live_ios_anon_switch",
            baseURL: URL(string: "https://local.test")!,
            experimentIntegrationVersion: 1,
            httpClient: transport,
            cacheStorage: storage1,
            userIdentityStore: identityStore1,
            userId: nil,
            eventFlushInterval: 0,
            logger: nil
        )
        _ = try await first.fetchConfig(userId: "ios-explicit-1", sessionId: "session-1", isDebug: true, forceRefresh: true)
        transport.offline = true
        for i in 0..<3 {
            let tracked = await first.tracker.track(
                "_sdk_perf_fault",
                payload: .object(["fault_kind": .string("error"), "error_message": .string("offline-\(i)")]),
                userId: "ios-explicit-1",
                sessionId: "session-1",
                contextId: "ctx-ios-explicit-1"
            )
            XCTAssertTrue(tracked)
        }
        for _ in 0..<3 {
            await first.tracker.flush()
        }

        transport.offline = false
        let storage2 = GameAlgoFileCacheStorage(directory: dir, fallback: nil)
        let identityStore2 = GameAlgoUserIdentityStore(userDefaults: defaults)
        let second = GameAlgoSDK(
            gameKey: "ga_live_ios_anon_switch",
            baseURL: URL(string: "https://local.test")!,
            experimentIntegrationVersion: 1,
            httpClient: transport,
            cacheStorage: storage2,
            userIdentityStore: identityStore2,
            userId: nil,
            eventFlushInterval: 0,
            logger: nil
        )
        _ = try await second.fetchConfig(userId: "ios-explicit-1", sessionId: "session-2", isDebug: true, forceRefresh: true)
        await second.tracker.flush()

        let recovered = transport.uploadedEvents.filter { ($0["eventType"] as? String) == "_sdk_perf_fault" }
        XCTAssertEqual(recovered.count, 3)
        for event in recovered {
            XCTAssertEqual(event["userId"] as? String, "ios-explicit-1")
            XCTAssertEqual(event["sessionId"] as? String, "session-1")
            XCTAssertEqual(event["contextId"] as? String, "ctx-ios-explicit-1")
        }
    }

    func testPerformanceTruncationPreservesCoreFieldsAndForwardsOccurredAt() async throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("gamealgo-perf-trunc-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }

        let fixedWallMs: Double = 1_765_000_000_123
        var options = GameAlgoPerformance.Options(sessionId: "perf-ios-1", buildId: "build-core-preserved")
        options.enabled = true
        options.sampleRate = 1
        options.wallNow = { fixedWallMs }
        options.snapshot = {
            var dict: [String: Any] = [:]
            for i in 0..<16 { dict["snap_\(i)"] = String(repeating: "x", count: 150) }
            return dict
        }
        options.context = {
            var dict: [String: Any] = [:]
            for i in 0..<16 { dict["ctx_\(i)"] = String(repeating: "y", count: 150) }
            return dict
        }

        let monitor = try GameAlgoPerformance(options)
        for _ in 0..<8 { monitor.breadcrumb(String(repeating: "b", count: 60)) }
        monitor.reportError(name: "HugeError", message: String(repeating: "m", count: 280), stack: String(repeating: "s", count: 1100))

        let fault = try XCTUnwrap(monitor.pendingEvents().first(where: { $0.type == "_sdk_perf_fault" }))
        XCTAssertEqual(fault.payload["build_id"] as? String, "build-core-preserved")
        XCTAssertEqual(fault.payload["fault_kind"] as? String, "error")
        XCTAssertFalse((fault.payload["fingerprint"] as? String ?? "").isEmpty)
        XCTAssertEqual(fault.occurredAt, "2025-12-06T05:46:40.123Z")
        XCTAssertLessThanOrEqual(fault.jsonData()?.count ?? Int.max, 4096)

        let uploader = LifecycleUploader()
        let tracker = GameAlgoEventTracker(uploader: uploader, flushInterval: 0, now: { Date(timeIntervalSince1970: 9999) })
        await tracker.identify(userId: "u1", sessionId: "perf-ios-1")
        await tracker.setContextId("ctx-ios-ts")

        let delivery = try GameAlgoPerformanceDelivery(
            directory: dir,
            scope: "g1/u1",
            sessionId: "perf-ios-1",
            isCurrentIdentity: { true },
            now: { fixedWallMs },
            trackEvent: { event in
                let data = try JSONSerialization.data(withJSONObject: event.payload)
                let json = try JSONDecoder().decode(JSONValue.self, from: data)
                return await tracker.track(
                    event.type,
                    payload: json,
                    userId: "u1",
                    sessionId: "perf-ios-1",
                    contextId: "ctx-ios-ts",
                    timestamp: event.occurredAt
                )
            }
        )
        XCTAssertEqual(delivery.accept(fault), .accepted)
        for _ in 0..<500 {
            if delivery.pendingCount == 0 { break }
            try await Task.sleep(nanoseconds: 2_000_000)
        }
        XCTAssertEqual(delivery.acceptedByTrackerCount, 1)
        await tracker.flush()
        let uploaded = await uploader.events
        XCTAssertEqual(uploaded.count, 1)
        XCTAssertEqual(uploaded[0].timestamp, "2025-12-06T05:46:40.123Z")
    }
}

private actor LifecycleUploader: GameAlgoEventBatchUploading {
    private(set) var events: [GameAlgoEvent] = []
    private(set) var started = false
    private var blockFirst: Bool
    private var waiter: CheckedContinuation<Void, Never>?
    init(blockFirst: Bool = false) { self.blockFirst = blockFirst }
    func uploadEvents(_ batch: [GameAlgoEvent]) async throws -> GameAlgoEventBatchResponse {
        started = true
        if blockFirst { blockFirst = false; await withCheckedContinuation { waiter = $0 } }
        events.append(contentsOf: batch)
        return GameAlgoEventBatchResponse(ok: true, accepted: batch.count)
    }
    func release() { waiter?.resume(); waiter = nil }
}
