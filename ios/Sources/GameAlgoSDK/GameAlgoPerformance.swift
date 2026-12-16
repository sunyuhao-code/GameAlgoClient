import Foundation

/// Optional, thread-confined collector. It owns no SDK client, transport, storage or global observer.
public final class GameAlgoPerformance {
    public enum Admission { case accepted, retry, drop }
    public struct Options {
        public var enabled = false, emitPartialWindows = false
        public var sampleRate = 0.1, faultSampleRate = 1.0, targetFps = 0.0, firstWindowMs = 300_000.0, windowMs = 300_000.0
        public var maxWindows = 1, maxFaults = 20, maxLoadings = 4
        public var sessionId: String, buildId: String
        public var monitoringId = UUID().uuidString, scene = "unknown", frameSource = "engine", policyVersion = "local-v2"
        public var sampleKey: String?, bootStartMs: Double?
        public var now: () -> Double = { ProcessInfo.processInfo.systemUptime * 1000 }
        public var context: (() -> [String: Any])?, snapshot: (() -> [String: Any])?
        public var wallNow: () -> Double = { Date().timeIntervalSince1970*1000 }
        public var sink: ((Event) -> Admission)?
        public init(sessionId: String, buildId: String) { self.sessionId = sessionId; self.buildId = buildId }
    }
    public struct Event {
        public let id: String, type: String, sessionId: String, occurredAt: String
        public let payload: [String: Any]
        public func jsonData() -> Data? {
            try? JSONSerialization.data(withJSONObject: ["id": id, "type": type, "sessionId": sessionId, "occurredAt": occurredAt, "payload": payload], options: [.sortedKeys, .fragmentsAllowed])
        }
    }
    private static let bounds: [Double] = [1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,25,34,50,75,100,150,250,500,1000,2000,5000,.infinity]
    private let options: Options
    private let startedAt: Double
    private let sampled: Bool, faultsSampled: Bool
    private var mixedScenes=false, breadcrumbs:[String]=[], minuteFaults=0, faultMinute = -1, renderFaults=0, losses=0, restores=0
    private var scene: String
    private var previous: Double?, totalMs = 0.0, maxMs = 0.0
    private var bins = [Int](repeating: 0, count: 32)
    private var count = 0, over50 = 0, over100 = 0, over250 = 0, gaps = 0, invalid = 0, errors = 0, suppressed = 0
    private var sequence = 0, windows = 0, faultEvents = 0, loadingEvents = 0, pauseEpoch = 0
    private var disposed = false, exhausted = false, ready = false, draining = false, pauseOverflow = false
    private var pauses = Set<String>(), queue: [Event] = [], faults: [String: Fault] = [:], faultOrder: [String] = []
    private var loadings: [String: (Double, Int)] = [:]
    private struct Fault { let key: String, name: String, message: String, stack: String; var count = 0, pending = 0 }

    public init(_ input: Options) throws {
        guard [input.sessionId, input.buildId, input.monitoringId].allSatisfy({ !$0.trimmingCharacters(in: .whitespaces).isEmpty && $0.utf16.count <= 128 }) else {
            throw NSError(domain: "GameAlgoPerformance", code: 1, userInfo: [NSLocalizedDescriptionKey: "Performance IDs must contain 1–128 characters"])
        }
        var o = input
        o.sampleRate = o.sampleRate.isFinite ? max(0, min(1, o.sampleRate)) : 0
        o.faultSampleRate = o.faultSampleRate.isFinite ? max(0,min(1,o.faultSampleRate)) : 0
        o.targetFps = o.targetFps.isFinite && o.targetFps > 0 ? o.targetFps : 0
        o.firstWindowMs = Self.duration(o.firstWindowMs, 300000); o.windowMs = Self.duration(o.windowMs, 300000)
        o.maxWindows = max(1, min(20, o.maxWindows)); o.maxFaults = max(0, min(20, o.maxFaults)); o.maxLoadings = max(0, min(4, o.maxLoadings))
        o.frameSource = o.frameSource == "display" ? "display" : "engine"
        options = o; startedAt = o.now(); scene = Self.text(o.scene, 64)
        sampled = o.enabled && Double(Self.hash(o.sampleKey ?? o.sessionId)) / 4294967296 < o.sampleRate
        faultsSampled = o.enabled && Double(Self.hash(o.sampleKey ?? o.sessionId)) / 4294967296 < o.faultSampleRate
        if sampled { emit("_sdk_perf_environment", ["platform": "ios", "long_tasks_supported": false]) }
    }
    public var isActive: Bool { !disposed && (isMeasuring || faultsSampled) }
    public var isMeasuring: Bool { sampled && !disposed && !exhausted }
    public var faultsActive: Bool { faultsSampled && !disposed }
    public var isCollecting: Bool { isMeasuring && pauses.isEmpty && !pauseOverflow }
    public var pauseLimitReached: Bool { pauseOverflow }
    public var frameSource: String { options.frameSource }
    public var budgetExhausted: Bool { exhausted }
    public func pendingEvents() -> [Event] { queue }
    public func settle(_ id: String, accepted: Bool) { queue.removeAll { $0.id == id } }
    public func frame(_ timestampMs: Double? = nil) {
        guard isCollecting else { return }
        let timestamp = timestampMs ?? options.now()
        guard timestamp.isFinite && timestamp >= 0 else { invalid += 1; previous = nil; return }
        let old = previous; previous = timestamp
        guard let old else { return }
        let dt = timestamp - old
        guard dt > 0 else { invalid += 1; return }
        count += 1; totalMs += dt; maxMs = max(maxMs, dt)
        if dt > 50 { over50 += 1 }; if dt > 100 { over100 += 1 }; if dt > 250 { over250 += 1 }; if dt > 1000 { gaps += 1 }
        var low = 0, high = 31
        while low < high { let mid = (low + high) / 2; if dt <= Self.bounds[mid] { high = mid } else { low = mid + 1 } }
        bins[low] += 1
        if totalMs >= (windows == 0 ? options.firstWindowMs : options.windowMs) { closeWindow("interval"); transfer() }
    }
    public func setScene(_ value: String) { let next = Self.text(value, 64); if isActive && scene != next { closeWindow("scene"); if count>0 { mixedScenes=true }; previous=nil; scene = next; breadcrumb("scene:"+next) } }
    public func pause(_ reason: String) {
        let key = Self.text(reason, 64)
        guard isActive && !pauses.contains(key) else { return }
        guard pauses.count < 16 else { pauseOverflow = true; return }
        if pauses.isEmpty { closeWindow("pause") }; pauses.insert(key); pauseEpoch += 1; previous = nil; transfer()
    }
    public func resume(_ reason: String) { if pauses.remove(Self.text(reason, 64)) != nil && pauses.isEmpty { previous = nil } }
    public func markReady() {
        guard sampled && !disposed && !ready else { return }; ready = true
        let boot = options.bootStartMs
        let valid = boot != nil && boot!.isFinite && boot! >= 0 && boot! <= startedAt
        loading("startup", valid ? boot! : startedAt, 0, valid ? "boot_to_ready" : "monitor_to_ready")
    }
    public func startLoading(_ name: String) { let key = Self.text(name, 64); if sampled && !disposed && loadings.count < 4 && loadings[key] == nil { loadings[key] = (options.now(), pauseEpoch) } }
    public func endLoading(_ name: String) { let key = Self.text(name, 64); if let start = loadings.removeValue(forKey: key), sampled && !disposed { loading(key, start.0, start.1, "explicit_span") } }
    private func loading(_ name: String, _ start: Double, _ epoch: Int, _ scope: String) {
        let elapsed = options.now() - start
        guard loadingEvents < options.maxLoadings && elapsed.isFinite && elapsed >= 0 else { return }
        loadingEvents += 1; emit("_sdk_perf_loading", ["loading_name": name, "duration_ms": elapsed, "measurement_scope": scope, "crossed_pause": pauseEpoch != epoch])
    }
    /// Explicit errors only: does not install exception/signal handlers or claim crash coverage.
    public func reportError(name: String = "Error", message: String, stack: String = "") {
        guard faultsActive else { return }; if isCollecting { errors += 1 }
        let n = Self.scrub(name, 80), m = Self.scrub(message, 300), s = Self.scrub(stack, 1200)
        let key = String(Self.hash("error|\(n)|\(m)|\(s)"), radix: 16)
        if faults[key] == nil {
            guard faults.count < 20 else { suppressed += 1; return }
            faults[key] = Fault(key: key, name: n, message: m, stack: s); faultOrder.append(key)
        }
        faults[key]!.count += 1; faults[key]!.pending += 1
        if faults[key]!.count == 1 { emitFault(key) }; transfer()
    }
    private func emitFault(_ key: String) {
        guard let f = faults[key], f.pending > 0 else { return }
        let minute=Int(options.wallNow()/60000); if minute != faultMinute { faultMinute=minute;minuteFaults=0 };if minuteFaults>=3 { return }
        if faultEvents >= options.maxFaults { suppressed += f.pending; faults[key]!.pending = 0; return }
        faultEvents += 1; minuteFaults += 1
        emit("_sdk_perf_fault", ["breadcrumbs":breadcrumbs.joined(separator:" | "),"fault_kind": "error", "fingerprint": f.key, "error_name": f.name, "error_message": f.message, "error_stack": f.stack, "count_delta": f.pending])
        faults[key]!.pending = 0
    }
    public func flush() { closeWindow("manual"); transfer() }
    public func dispose() { guard !disposed else { return }; closeWindow("dispose"); disposed = true; pauses.removeAll(); faults.removeAll(); faultOrder.removeAll(); loadings.removeAll(); transfer() }
    private func closeWindow(_ reason: String) {
        guard isActive else { return }
        for key in faultOrder { emitFault(key) }
        if !isMeasuring { return }
        if reason != "interval" && !options.emitPartialWindows { if reason != "manual" { previous=nil }; return }
        if count > 0 || errors > 0 || suppressed > 0 {
            windows += 1; exhausted = windows >= options.maxWindows
            var p: [String: Any] = ["window_seq": windows, "observed_ms": totalMs, "interval_count": count, "interval_sum_ms": totalMs, "interval_max_ms": maxMs,
                "fps_mean": totalMs > 0 && (1000*Double(count)/totalMs).isFinite ? 1000 * Double(count) / totalMs : NSNull(), "over_50ms_count": over50, "over_100ms_count": over100, "over_250ms_count": over250,
                "unclassified_large_gap_count": gaps, "invalid_interval_count": invalid, "histogram_version": 1, "close_reason": exhausted ? "budget_exhausted" : reason,
                "partial": reason != "interval", "mixed_scenes":mixedScenes, "runtime_error_count": errors, "suppressed_fault_count": suppressed, "runtime_errors_available": false,
                "long_tasks_available": false, "long_task_count": 0, "long_task_sum_ms": 0, "long_task_max_ms": 0, "unattributed_long_task_count": 0]
            for i in 0..<32 { p[String(format: "hist_%02d", i)] = bins[i] }; emit("_sdk_perf_window", p)
        }
        if exhausted || (reason != "interval" && reason != "manual") { previous = nil }
        for i in 0..<32 { bins[i] = 0 }
        mixedScenes=false; count = 0; totalMs = 0; maxMs = 0; over50 = 0; over100 = 0; over250 = 0; gaps = 0; invalid = 0; errors = 0; suppressed = 0
    }
    private func transfer() {
        guard let sink = options.sink, !draining else { return }; draining = true
        defer { draining = false }
        for _ in 0..<32 { guard let event = queue.first else { break }; let result = sink(event); if result == .retry { break }; settle(event.id, accepted: result == .accepted) }
    }
    private func emit(_ type: String, _ fields: [String: Any]) {
        sequence += 1
        var p=Self.safeFields(options.snapshot?() ?? [:]);for (k,v) in Self.safeFields(options.context?() ?? [:]) { p["ctx_"+k]=v };p.merge(fields){_,v in v}
        let common: [String: Any] = ["schema_version": 1, "policy_version": Self.text(options.policyVersion, 64), "monitoring_id": options.monitoringId, "sequence": sequence,
            "build_id": options.buildId, "sample_rate": type == "_sdk_perf_fault" ? options.faultSampleRate : options.sampleRate, "fault_sample_rate":options.faultSampleRate,"uptime_seconds":max(0,floor((options.now()-startedAt)/1000)), "frame_source": options.frameSource, "scene": scene, "target_fps": options.targetFps > 0 ? options.targetFps : NSNull()]
        p.merge(common) { _, latest in latest }
        let format = ISO8601DateFormatter(); format.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let wallDate = Date(timeIntervalSince1970: options.wallNow() / 1000.0)
        let date = format.string(from: wallDate), id = "\(options.monitoringId):\(sequence)"
        func record() -> Event { Event(id: id, type: type, sessionId: options.sessionId, occurredAt: date, payload: p) }
        let protectedKeys: Set<String> = [
            "schema_version", "policy_version", "monitoring_id", "sequence", "build_id",
            "sample_rate", "fault_sample_rate", "uptime_seconds", "frame_source", "scene",
            "target_fps", "fault_kind", "fingerprint", "loading_name", "measurement_scope",
            "close_reason", "platform",
        ]
        var truncatableKeys = ["error_stack", "breadcrumbs", "error_message"]
        for key in Array(p.keys).sorted() where !protectedKeys.contains(key) && !truncatableKeys.contains(key) {
            truncatableKeys.append(key)
        }
        for key in truncatableKeys {
            while (record().jsonData()?.count ?? Int.max) > 4096, let value = p[key] as? String, !value.isEmpty {
                p[key] = Self.text(value, value.count / 2)
            }
        }
        let event = record()
        guard let bytes = event.jsonData(), bytes.count <= 4096 else { return }
        if queue.count == 32 { queue.removeFirst() }; queue.append(event)
    }
    public func breadcrumb(_ label:String) { guard isActive else{return};breadcrumbs.append(Self.scrub(label,64));if breadcrumbs.count>8{breadcrumbs.removeFirst()} }
    public func reportRenderFault(_ kind:String, elapsedMs:Double?=nil) {
        guard faultsActive,["webgl_context_lost","webgl_context_restored","renderer_ready","restore_timeout","restore_failed"].contains(kind) else{return}
        if kind == "webgl_context_lost"{losses+=1};if kind == "webgl_context_restored"{restores+=1}
        if renderFaults>=4{suppressed+=1;return};renderFaults+=1
        emit("_sdk_perf_fault",["fault_kind":kind,"duration_ms":elapsedMs != nil && elapsedMs!.isFinite && elapsedMs!>=0 ? elapsedMs! : NSNull(),"count_delta":1,"context_loss_count":losses,"context_restore_count":restores]);transfer()
    }
    private static func safeFields(_ fields:[String:Any])->[String:Any]{
        var out:[String:Any]=[:];for (k,v) in fields.sorted(by:{$0.key<$1.key}).prefix(16){
            guard k.range(of:"^[a-z][a-z0-9_]{0,39}$",options:.regularExpression) != nil else{continue}
            if let s=v as? String{out[k]=scrub(s,160)}else if v is NSNull{out[k]=v}else if let n=v as? NSNumber,n.doubleValue.isFinite{out[k]=v}
        };return out
    }
    public static func hash(_ value: String) -> UInt32 { var h: UInt32 = 2166136261; for c in value.utf16 { h = (h ^ UInt32(c)) &* 16777619 }; return h }
    private static func duration(_ n: Double, _ fallback: Double) -> Double { n.isFinite ? max(1, min(300000, n)) : fallback }
    private static func text(_ value: String, _ size: Int) -> String { String(value.prefix(size)) }
    private static func scrub(_ value: String, _ size: Int) -> String {
        let clean = text(value, 4096).replacingOccurrences(of: "(?i)(https?://[^\\s?#)]+)[?#][^\\s)]*", with: "$1", options: .regularExpression)
            .replacingOccurrences(of: "(?i)\\bga_(live|test|admin|org|setup|game)_[a-z0-9_-]+", with: "[redacted]", options: .regularExpression)
            .replacingOccurrences(of: "(?i)\\bBearer\\s+[^\\s,;]+", with: "Bearer [redacted]", options: .regularExpression)
        return text(clean, size)
    }
}
