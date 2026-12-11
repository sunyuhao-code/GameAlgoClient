import Foundation

@main struct NativeHarness {
    static func main() throws {
        let fixture = try JSONSerialization.jsonObject(with: Data(contentsOf: URL(fileURLWithPath: CommandLine.arguments[1]))) as! [String: Any]
        var hashes: [String: UInt32] = [:], cases: [String: [[String: Any]]] = [:]
        for key in fixture["hashKeys"] as! [String] { hashes[key] = GameAlgoPerformance.hash(key) }
        for item in fixture["cases"] as! [[String: Any]] {
            let input = item["options"] as! [String: Any]
            var now = 0.0, o = GameAlgoPerformance.Options(sessionId: "session", buildId: "fixture")
            o.monitoringId = item["name"] as! String; o.enabled = input["enabled"] as? Bool ?? true
            o.sampleRate = input["sampleRate"] as? Double ?? 1; o.sampleKey = input["sampleKey"] as? String; o.now = { now }
            o.wallNow = { now }; o.faultSampleRate = input["faultSampleRate"] as? Double ?? 1; o.emitPartialWindows = input["emitPartialWindows"] as? Bool ?? false
            o.firstWindowMs = input["firstWindowMs"] as? Double ?? 300000; o.windowMs = input["windowMs"] as? Double ?? 300000
            o.maxWindows = input["maxWindows"] as? Int ?? 1; o.maxFaults = input["maxFaults"] as? Int ?? 20
            o.context = { item["context"] as? [String:Any] ?? [:] }; o.snapshot = { item["snapshot"] as? [String:Any] ?? [:] }
            let p = try GameAlgoPerformance(o)
            for op in item["ops"] as! [[Any]] {
                switch op[0] as! String {
                case "frame": now = op[1] as! Double; p.frame(now)
                case "frames": for i in 0...(op[1] as! Int) { now = Double(i) * (op[2] as! Double); p.frame(now) }
                case "breadcrumb": p.breadcrumb(op[1] as! String)
                case "render": p.reportRenderFault(op[1] as! String, elapsedMs:op[2] as! Double)
                case "invalid": p.frame(.nan)
                case "clock": now = op[1] as! Double
                case "scene": p.setScene(op[1] as! String)
                case "pause": p.pause(op[1] as! String)
                case "resume": p.resume(op[1] as! String)
                case "loadingStart": p.startLoading(op[1] as! String)
                case "loadingEnd": p.endLoading(op[1] as! String)
                case "ready": p.markReady()
                case "error": for _ in 0..<(op[1] as! Int) { p.reportError(name: op[2] as! String, message: op[3] as! String, stack: op[4] as! String) }
                case "flush": p.flush()
                default: fatalError("Unknown operation")
                }
            }
            p.dispose()
            cases[item["name"] as! String] = try p.pendingEvents().map { try JSONSerialization.jsonObject(with: $0.jsonData()!) as! [String: Any] }
        }
        let data = try JSONSerialization.data(withJSONObject: ["hashes": hashes, "cases": cases], options: [.sortedKeys])
        print(String(data: data, encoding: .utf8)!)
    }
}
