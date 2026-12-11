import Foundation
import CryptoKit

/// Optional admission bridge. The original SDK actor/queue owns HTTP and ACK handling.
public final class GameAlgoPerformanceDelivery: @unchecked Sendable {
    private static let budgetLock=NSLock()
    private let lock=NSLock(), file:URL, session:String
    private let track: (String,[String:Any]) async throws -> Bool
    private let current: () -> Bool
    private let now: () -> Double
    private var queue:[GameAlgoPerformance.Event]=[], draining=false, stopped=false, accepted=0, dropped=0
    private struct Budget: Codable {
        var day:String;var diagnostics=0,errors=0,minute=0,minuteErrors=0
        var types:[String:Int]=[:];var keys:[String]=[]
    }
    public init(directory:URL, scope:String, sessionId:String, isCurrentIdentity:@escaping ()->Bool,
                now:@escaping ()->Double = {Date().timeIntervalSince1970*1000},
                track:@escaping (String,[String:Any]) async throws -> Bool) throws {
        guard !scope.isEmpty,scope.count<=256,!sessionId.isEmpty else{throw NSError(domain:"PerformanceIdentity",code:1)}
        try FileManager.default.createDirectory(at:directory,withIntermediateDirectories:true)
        file=directory.appendingPathComponent(Self.sha(scope)+".json");session=sessionId;current=isCurrentIdentity;self.track=track;self.now=now
    }
    private func locked<T>(_ work:()->T)->T{lock.lock();defer{lock.unlock()};return work()}
    public func accept(_ event:GameAlgoPerformance.Event)->GameAlgoPerformance.Admission {
        locked {
            if stopped || event.sessionId != session{return .drop}
            if queue.contains(where:{$0.id==event.id}){return .accepted}
            if queue.count>=64{return .retry}
            queue.append(event)
            if !draining{draining=true;Task{await self.drain()}}
            return .accepted
        }
    }
    private func drain() async {
        while let event=locked({()->GameAlgoPerformance.Event? in
            if stopped || queue.isEmpty{draining=false;return nil};return queue.first
        }) {
            var ok=false
            do{if current(),try reserve(event),!locked({stopped}),current(){ok=try await track(event.type,event.payload)}}catch{}
            locked { if !stopped{queue.removeAll{$0.id==event.id};if ok{accepted+=1}else{dropped+=1}} }
        }
    }
    private func reserve(_ event:GameAlgoPerformance.Event)throws->Bool {
        Self.budgetLock.lock();defer{Self.budgetLock.unlock()}
        let date=Date(timeIntervalSince1970:now()/1000), formatter=ISO8601DateFormatter()
        let day=String(formatter.string(from:date).prefix(10))
        var s=Budget(day:day)
        if FileManager.default.fileExists(atPath:file.path){let data=try Data(contentsOf:file);guard data.count<=16384 else{return false};s=try JSONDecoder().decode(Budget.self,from:data)}
        if s.day>day{return false};if s.day<day{s=Budget(day:day)}
        guard s.diagnostics>=0,s.errors>=0,s.minuteErrors>=0,s.keys.count<=64,s.types.values.allSatisfy({$0>=0}) else{return false}
        let p=event.payload,kind=p["fault_kind"] as? String ?? "",error=event.type=="_sdk_perf_fault" && ["error","unhandledrejection"].contains(kind)
        let type=error ? "error" : event.type=="_sdk_perf_fault" ? "render" : event.type
        let signature:String
        if error{signature="error:\(kind):\(p["fingerprint"] ?? "")"}
        else if type=="_sdk_perf_window"{signature="window"}
        else if type=="_sdk_perf_loading"{signature="loading:\(p["build_id"] ?? ""):\(p["loading_name"] ?? "")"}
        else if type=="render"{signature="render:\(p["build_id"] ?? ""):\(kind)"}
        else{signature="env:"+["build_id","render_backend","gl_version","gpu_renderer","antialias","render_resolution"].map{String(describing:p[$0] ?? "")}.joined(separator:"|")}
        let key=Self.sha(signature);if s.keys.contains(key){return false}
        let minute=Int(now()/60000);if minute>s.minute{s.minute=minute;s.minuteErrors=0}
        if error{if s.errors>=20 || s.minuteErrors>=3{return false};s.errors+=1;s.minuteErrors+=1}
        else{guard ["_sdk_perf_environment","_sdk_perf_window","_sdk_perf_loading","render"].contains(type),s.diagnostics<24,s.types[type,default:0]<(type=="_sdk_perf_window" ? 1:4) else{return false};s.diagnostics+=1;s.types[type,default:0]+=1}
        s.keys.append(key);try JSONEncoder().encode(s).write(to:file,options:.atomic);return true
    }
    private static func sha(_ value:String)->String{SHA256.hash(data:Data(value.utf8)).map{String(format:"%02x",$0)}.joined()}
    public var pendingCount:Int{locked{queue.count}}
    public var acceptedByTrackerCount:Int{locked{accepted}}
    public var droppedCount:Int{locked{dropped}}
    public func dispose(){locked{stopped=true;dropped+=queue.count;queue.removeAll()}}
}
