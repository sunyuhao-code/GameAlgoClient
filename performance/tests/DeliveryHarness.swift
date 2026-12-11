import Foundation
@main struct DeliveryHarness {
 static func main() async throws {
  let dir=FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString);defer{try? FileManager.default.removeItem(at:dir)}
  var seen=0,seq=0,time=1800000000000.0
  func event(_ type:String,_ session:String,_ b:String,_ kind:String="")->GameAlgoPerformance.Event{seq+=1;return .init(id:"e:\(seq)",type:type,sessionId:session,occurredAt:ISO8601DateFormatter().string(from:Date()),payload:["build_id":b,"loading_name":b,"fault_kind":kind,"fingerprint":b])}
  func drain(_ q:GameAlgoPerformanceDelivery) async throws {for _ in 0..<5000{if q.pendingCount==0{return};try await Task.sleep(nanoseconds:1_000_000)};fatalError("drain deadline")}
  for i in 0..<40 {
   time=1800000000000+Double(i/3)*60000;let s="s\(i)",b="b\(i)"
   let q=try GameAlgoPerformanceDelivery(directory:dir,scope:"g/u",sessionId:s,isCurrentIdentity:{true},now:{time},track:{_,_ in seen+=1;return true})
   for e in [event("_sdk_perf_environment",s,b),event("_sdk_perf_window",s,b),event("_sdk_perf_loading",s,b),event("_sdk_perf_fault",s,b,"webgl_context_lost"),event("_sdk_perf_fault",s,b,"error")]{_ = q.accept(e)}
   try await drain(q);q.dispose()
  }
  precondition(seen==33,"daily cap: \(seen)");time+=86400000
  let q=try GameAlgoPerformanceDelivery(directory:dir,scope:"g/u",sessionId:"new",isCurrentIdentity:{true},now:{time},track:{_,_ in seen+=1;return true})
  _=q.accept(event("_sdk_perf_window","new","b"));try await drain(q);q.dispose();precondition(seen==34)
  let stale=try GameAlgoPerformanceDelivery(directory:dir,scope:"g/u",sessionId:"new",isCurrentIdentity:{false},now:{time},track:{_,_ in fatalError("stale identity")})
  _=stale.accept(event("_sdk_perf_environment","new","b"));try await drain(stale);precondition(stale.droppedCount==1);stale.dispose()
  print("SWIFT_ADMISSION_PASS: 33/day across 40 sessions, persistence, next day, identity")
 }
}
