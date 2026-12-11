import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

/// Explicit, independent HTTP delivery. Admission only copies to bounded memory.
public final class GameAlgoPerformanceDelivery: @unchecked Sendable {
    private final class NoRedirect: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
        func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) { completionHandler(nil) }
    }
    private struct Item { let id: String; let data: Data; let time: Double; var attempts = 0 }
    private let lock = NSLock()
    private let endpoint: URL, key: String, user: String, context: String, identitySession: String, platform: String
    private let now: () -> Double
    private var client: URLSession!
    private var queue: [Item] = [], task: URLSessionDataTask?, timer: DispatchSourceTimer?
    private var busy = false, closed = false, next = 0.0, failures = 0, delivered = 0, dropped = 0
    public init(baseURL: URL, gameKey: String, userId: String, contextId: String, sessionId: String, platform: String, allowLocalHTTP: Bool = false, autoStart: Bool = true, now: @escaping () -> Double = { Date().timeIntervalSince1970*1000 }) throws {
        let local = ["localhost","127.0.0.1","::1","[::1]"].contains(baseURL.host ?? "")
        guard baseURL.user == nil, baseURL.password == nil, baseURL.query == nil, baseURL.fragment == nil,
              baseURL.scheme == "https" || (allowLocalHTTP && local && baseURL.scheme == "http"),
              [gameKey,userId,contextId,sessionId,platform].allSatisfy({ !$0.isEmpty && $0.count <= 256 }) else { throw NSError(domain:"PerformanceDelivery",code:1,userInfo:[NSLocalizedDescriptionKey:"Invalid HTTPS endpoint or identity"]) }
        endpoint = baseURL.appendingPathComponent("v1/performance/batch"); key=gameKey; user=userId; context=contextId; identitySession=sessionId; self.platform=platform; self.now=now
        let config = URLSessionConfiguration.ephemeral; config.timeoutIntervalForRequest=10; config.timeoutIntervalForResource=10; config.httpShouldSetCookies=false; config.httpCookieStorage=nil; config.urlCredentialStorage=nil; config.urlCache=nil
        client=URLSession(configuration:config,delegate:NoRedirect(),delegateQueue:nil)
        if autoStart { let t=DispatchSource.makeTimerSource(queue:DispatchQueue(label:"GameAlgoPerformanceDelivery")); t.schedule(deadline:.now()+5,repeating:5); t.setEventHandler { [weak self] in self?.flush() }; timer=t; t.resume() }
    }
    private func locked<T>(_ fn: () -> T) -> T { lock.lock(); defer { lock.unlock() }; return fn() }
    public func accept(_ event: GameAlgoPerformance.Event) -> GameAlgoPerformance.Admission {
        locked {
            if closed { return .drop }
            let formatter=ISO8601DateFormatter(); formatter.formatOptions=[.withInternetDateTime,.withFractionalSeconds]
            guard event.sessionId == identitySession, let data=event.jsonData(), data.count<=4096, let date=formatter.date(from:event.occurredAt), now()-date.timeIntervalSince1970*1000<86400000 else { dropped+=1;return .drop }
            if let existing=queue.first(where:{$0.id==event.id}) { return existing.data==data ? .accepted : .drop }
            prune(); if queue.count>=64 { return .retry }
            queue.append(Item(id:event.id,data:data,time:date.timeIntervalSince1970*1000));return .accepted
        }
    }
    private func prune() { if busy { return }; let before=queue.count;queue.removeAll { now()-$0.time>=86400000 || $0.attempts>=8 };dropped+=before-queue.count }
    public func flush() {
        locked {
            if closed || busy || now()<next { return };prune();if queue.isEmpty { return }
            let count=min(16,queue.count);for i in 0..<count { queue[i].attempts+=1 };let batch=Array(queue.prefix(count));let ids=Set(batch.map(\.id))
            guard let objects=try? batch.map({try JSONSerialization.jsonObject(with:$0.data)}),let data=try? JSONSerialization.data(withJSONObject:["version":1,"userId":user,"contextId":context,"platform":platform,"events":objects]) else { return }
            var request=URLRequest(url:endpoint);request.httpMethod="POST";request.httpBody=data;request.setValue("application/json",forHTTPHeaderField:"Content-Type");request.setValue(key,forHTTPHeaderField:"X-GameAlgo-Key")
            busy=true
            task=client.dataTask(with:request) { [weak self] data,response,error in
                guard let self=self else { return }
                self.locked {
                    defer { self.busy=false;self.task=nil };if self.closed { return }
                    let http=response as? HTTPURLResponse,status=http?.statusCode ?? 0
                    var results:[String:String]=[:], valid=false
                    if error==nil,status>=200,status<300,let data=data,data.count<=16384,let root=(try? JSONSerialization.jsonObject(with:data)) as? [String:Any],root["version"] as? Int==1,let rows=root["results"] as? [[String:Any]],rows.count==batch.count {
                        valid=true
                        for r in rows { guard let id=r["id"] as? String,let state=r["status"] as? String,ids.contains(id),results[id]==nil,["stored","duplicate","dropped"].contains(state) else { valid=false;break };results[id]=state }
                    }
                    let terminal=status>=400 && status<500 && ![408,425,429].contains(status)
                    if valid || terminal {
                        self.queue.removeAll { ids.contains($0.id) }
                        for id in ids { if valid && results[id] != "dropped" { self.delivered+=1 } else { self.dropped+=1 } }
                        self.failures=0;self.next=0
                    } else {
                        self.failures+=1
                        let retry=min(300000,max(0,(Double(http?.value(forHTTPHeaderField:"Retry-After") ?? "") ?? 0)*1000))
                        self.next=self.now()+max(retry,min(60000,1000*pow(2,Double(min(self.failures-1,6))))*Double.random(in:0.8...1.2))
                    }
                }
            };task?.resume()
        }
    }
    public var pendingCount: Int { locked { queue.count } }
    public var deliveredCount: Int { locked { delivered } }
    public var droppedCount: Int { locked { dropped } }
    public func dispose() { locked { if closed { return };closed=true;timer?.cancel();timer=nil;task?.cancel();dropped+=queue.count;queue.removeAll();client.invalidateAndCancel() } }
    deinit { timer?.cancel();task?.cancel();client?.invalidateAndCancel() }
}
