import Foundation
import CryptoKit

/// Optional admission bridge. The original SDK actor/queue owns HTTP and ACK handling.
public final class GameAlgoPerformanceDelivery: @unchecked Sendable {
    private static let budgetLock = NSLock()

    private let lock = NSLock()
    private let file: URL
    private let session: String
    private let trackEvent: (GameAlgoPerformance.Event) async throws -> Bool
    private let current: () -> Bool
    private let now: () -> Double
    private var queue: [GameAlgoPerformance.Event] = []
    private var draining = false
    private var stopped = false
    private var accepted = 0
    private var dropped = 0

    private struct Budget: Codable {
        var day: String
        var diagnostics = 0
        var errors = 0
        var minute = 0
        var minuteErrors = 0
        var types: [String: Int] = [:]
        var keys: [String] = []
    }

    public convenience init(
        directory: URL,
        scope: String,
        sessionId: String,
        isCurrentIdentity: @escaping () -> Bool,
        now: @escaping () -> Double = { Date().timeIntervalSince1970 * 1000 },
        track: @escaping (String, [String: Any]) async throws -> Bool
    ) throws {
        try self.init(
            directory: directory,
            scope: scope,
            sessionId: sessionId,
            isCurrentIdentity: isCurrentIdentity,
            now: now,
            trackEvent: { event in
                try await track(event.type, event.payload)
            }
        )
    }

    public init(
        directory: URL,
        scope: String,
        sessionId: String,
        isCurrentIdentity: @escaping () -> Bool,
        now: @escaping () -> Double = { Date().timeIntervalSince1970 * 1000 },
        trackEvent: @escaping (GameAlgoPerformance.Event) async throws -> Bool
    ) throws {
        guard !scope.isEmpty, scope.count <= 256, !sessionId.isEmpty else {
            throw NSError(domain: "PerformanceIdentity", code: 1)
        }
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        self.file = directory.appendingPathComponent(Self.sha(scope) + ".json")
        self.session = sessionId
        self.current = isCurrentIdentity
        self.trackEvent = trackEvent
        self.now = now
    }

    private func locked<T>(_ work: () -> T) -> T {
        lock.lock()
        defer { lock.unlock() }
        return work()
    }

    public func accept(_ event: GameAlgoPerformance.Event) -> GameAlgoPerformance.Admission {
        locked {
            if stopped || event.sessionId != session {
                return .drop
            }
            if queue.contains(where: { $0.id == event.id }) {
                return .accepted
            }
            if queue.count >= 64 {
                return .retry
            }
            queue.append(event)
            if !draining {
                draining = true
                Task { await self.drain() }
            }
            return .accepted
        }
    }

    private func drain() async {
        while let event = locked({ () -> GameAlgoPerformance.Event? in
            if stopped || queue.isEmpty {
                draining = false
                return nil
            }
            return queue.first
        }) {
            var ok = false
            do {
                if current(), try reserve(event), !locked({ stopped }), current() {
                    ok = try await trackEvent(event)
                }
            } catch {
                // Fail closed; never bypass a broken persistent quota store.
            }
            locked {
                if !stopped {
                    queue.removeAll { $0.id == event.id }
                    if ok {
                        accepted += 1
                    } else {
                        dropped += 1
                    }
                }
            }
        }
    }

    private func reserve(_ event: GameAlgoPerformance.Event) throws -> Bool {
        Self.budgetLock.lock()
        defer { Self.budgetLock.unlock() }

        let date = Date(timeIntervalSince1970: now() / 1000)
        let formatter = ISO8601DateFormatter()
        let day = String(formatter.string(from: date).prefix(10))
        var state = Budget(day: day)
        if FileManager.default.fileExists(atPath: file.path) {
            let data = try Data(contentsOf: file)
            guard data.count <= 16384 else { return false }
            state = try JSONDecoder().decode(Budget.self, from: data)
        }
        if state.day > day {
            return false
        }
        if state.day < day {
            state = Budget(day: day)
        }
        guard state.diagnostics >= 0,
              state.errors >= 0,
              state.minuteErrors >= 0,
              state.keys.count <= 64,
              state.types.values.allSatisfy({ $0 >= 0 }) else {
            return false
        }

        let payload = event.payload
        let kind = payload["fault_kind"] as? String ?? ""
        let isError = event.type == "_sdk_perf_fault" && ["error", "unhandledrejection"].contains(kind)
        let type = isError ? "error" : event.type == "_sdk_perf_fault" ? "render" : event.type

        let signature: String
        if isError {
            signature = "error:\(kind):\(payload["fingerprint"] ?? "")"
        } else if type == "_sdk_perf_window" {
            signature = "window"
        } else if type == "_sdk_perf_loading" {
            signature = "loading:\(payload["build_id"] ?? ""):\(payload["loading_name"] ?? "")"
        } else if type == "render" {
            signature = "render:\(payload["build_id"] ?? ""):\(kind)"
        } else {
            let envParts = ["build_id", "render_backend", "gl_version", "gpu_renderer", "antialias", "render_resolution"]
                .map { String(describing: payload[$0] ?? "") }
                .joined(separator: "|")
            signature = "env:\(envParts)"
        }

        let key = Self.sha(signature)
        if state.keys.contains(key) {
            return false
        }

        let minute = Int(now() / 60000)
        if minute > state.minute {
            state.minute = minute
            state.minuteErrors = 0
        }
        if isError {
            if state.errors >= 20 || state.minuteErrors >= 3 {
                return false
            }
            state.errors += 1
            state.minuteErrors += 1
        } else {
            let cap = type == "_sdk_perf_window" ? 1 : 4
            guard ["_sdk_perf_environment", "_sdk_perf_window", "_sdk_perf_loading", "render"].contains(type),
                  state.diagnostics < 24,
                  state.types[type, default: 0] < cap else {
                return false
            }
            state.diagnostics += 1
            state.types[type, default: 0] += 1
        }

        state.keys.append(key)
        try JSONEncoder().encode(state).write(to: file, options: .atomic)
        return true
    }

    private static func sha(_ value: String) -> String {
        SHA256.hash(data: Data(value.utf8))
            .map { String(format: "%02x", $0) }
            .joined()
    }

    public var pendingCount: Int {
        locked { queue.count }
    }

    public var acceptedByTrackerCount: Int {
        locked { accepted }
    }

    public var droppedCount: Int {
        locked { dropped }
    }

    public func dispose() {
        locked {
            stopped = true
            dropped += queue.count
            queue.removeAll()
        }
    }
}
