import Foundation
@main struct DeliveryHarness {
 static func main() throws {
  let q=try GameAlgoPerformanceDelivery(baseURL:URL(string:CommandLine.arguments[1])!,gameKey:"ga_live_performance_e2e",userId:"user",contextId:"context",sessionId:"swift",platform:"ios",allowLocalHTTP:true,autoStart:false)
  defer { q.dispose() }
  var o=GameAlgoPerformance.Options(sessionId:"swift",buildId:"perf-e2e-swift");o.enabled=true;o.sampleRate=1;o.monitoringId="swift";o.sink=q.accept
  let p=try GameAlgoPerformance(o);p.markReady();p.frame(0);p.frame(16);p.flush()
  for _ in 0..<150 { if q.pendingCount==0 { break };q.flush();Thread.sleep(forTimeInterval:0.1) }
  precondition(q.pendingCount==0 && q.deliveredCount==3 && q.droppedCount==0,"Swift delivery failed")
  print("SWIFT_DELIVERY_PASS")
 }
}
