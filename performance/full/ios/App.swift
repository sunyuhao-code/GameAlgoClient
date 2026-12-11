import UIKit
@main final class App:UIResponder,UIApplicationDelegate {
 func application(_ application:UIApplication,configurationForConnecting session:UISceneSession,options:UIScene.ConnectionOptions)->UISceneConfiguration{let c=UISceneConfiguration(name:"Perf tracker",sessionRole:session.role);c.delegateClass=Scene.self;return c}
}
final class Scene:UIResponder,UIWindowSceneDelegate {
 var window:UIWindow?
 func scene(_ scene:UIScene,willConnectTo session:UISceneSession,options:UIScene.ConnectionOptions){guard let s=scene as? UIWindowScene else{return};window=UIWindow(windowScene:s);window?.rootViewController=Probe();window?.makeKeyAndVisible()}
}
final class IdentityFlag:@unchecked Sendable {private let lock=NSLock();private var valid=true;func current()->Bool{lock.lock();defer{lock.unlock()};return valid};func stop(){lock.lock();valid=false;lock.unlock()}}
final class Probe:UIViewController {
 let label=UILabel();var sdk:GameAlgoSDK?,perf:GameAlgoPerformance?,driver:GameAlgoPerformanceDisplayLink?,delivery:GameAlgoPerformanceDelivery?,flag:IdentityFlag?
 var phase="Ready",session="",context="",events:[[String:Any]]=[],history:[[[String:Any]]]=[],timer:Timer?,tick=0
 let user="ios-v2"
 lazy var config=(try! JSONSerialization.jsonObject(with:Data(contentsOf:Bundle.main.url(forResource:"connection",withExtension:"json")!))) as! [String:String]
 override func viewDidLoad(){super.viewDidLoad();view.backgroundColor = .systemBackground;let box=UIStackView();box.axis = .vertical;box.spacing=8;box.translatesAutoresizingMaskIntoConstraints=false;view.addSubview(box)
 NSLayoutConstraint.activate([box.leadingAnchor.constraint(equalTo:view.safeAreaLayoutGuide.leadingAnchor,constant:20),box.trailingAnchor.constraint(equalTo:view.safeAreaLayoutGuide.trailingAnchor,constant:-20),box.topAnchor.constraint(equalTo:view.safeAreaLayoutGuide.topAnchor,constant:16)])
 let title=UILabel();title.text="iOS Perf / Existing Tracker";box.addArrangedSubview(title);label.numberOfLines=0;label.font = .monospacedSystemFont(ofSize:13,weight:.regular);box.addArrangedSubview(label)
 for (text,action) in [("Start / New session",#selector(start)),("Error storm",#selector(storm)),("Render recovery",#selector(render)),("Flush",#selector(flush)),("Pause ad",#selector(pause)),("Resume ad",#selector(resume)),("Dispose",#selector(dispose))]{let b=UIButton(type:.system);b.setTitle(text,for:.normal);b.accessibilityIdentifier=text;b.heightAnchor.constraint(equalToConstant:38).isActive=true;b.addTarget(self,action:action,for:.touchUpInside);box.addArrangedSubview(b)}
 timer=Timer.scheduledTimer(withTimeInterval:1,repeats:true){[weak self] _ in guard let self else{return};self.tick+=1;if self.tick%5==0{self.flush()};self.save()};save()
 }
 @objc func start(){flag?.stop();driver?.stop();delivery?.dispose();if !events.isEmpty{history.append(events)};events=[];session="ios-"+UUID().uuidString;phase="Fetching config";let s=session
 let client=sdk ?? GameAlgoSDK(gameKey:config["gameKey"]!,baseURL:URL(string:config["baseUrl"]!)!,experimentIntegrationVersion:1,cacheStorage:GameAlgoFileCacheStorage(),cacheKey:nil,userId:user,sessionId:s,eventFlushInterval:5,logger:nil);sdk=client
 Task {do{let response=try await client.fetchConfig(userId:user,sessionId:s,isDebug:true,forceRefresh:true);await MainActor.run {guard self.session==s else{return};self.context=response.contextId;do{
 let active=IdentityFlag();self.flag=active;let user=self.user,context=response.contextId
 let directory=FileManager.default.urls(for:.applicationSupportDirectory,in:.userDomainMask)[0].appendingPathComponent("perf-budget")
 let q=try GameAlgoPerformanceDelivery(directory:directory,scope:self.config["gameId"]!+"/"+user,sessionId:s,isCurrentIdentity:active.current,track:{type,payload in
 let data=try JSONSerialization.data(withJSONObject:payload);let json=try JSONDecoder().decode(JSONValue.self,from:data)
 return await client.tracker.track(type,payload:json,userId:user,sessionId:s,contextId:context)
 });self.delivery=q;var o=GameAlgoPerformance.Options(sessionId:s,buildId:"tracker-v2-ios");o.enabled=true;o.sampleRate=1;o.frameSource="display";o.context={ [weak self] in ["phase":self?.phase ?? ""] };o.sink={ [weak self] e in if let data=e.jsonData(),let record=(try? JSONSerialization.jsonObject(with:data)) as? [String:Any]{self?.events.append(record)};return q.accept(e)}
 let p=try GameAlgoPerformance(o);self.perf=p;self.driver=GameAlgoPerformanceDisplayLink(monitor:p);self.driver?.resume();p.markReady();p.breadcrumb("probe:ready");for _ in 0..<10000{p.reportError(name:"Error",message:"repeated fixture error",stack:"fixture")};self.phase="Collecting default 5-minute window";self.flush()
 }catch{self.phase="FAILED: \(error)"};self.save()}}
 catch{await MainActor.run{self.phase="CONFIG FAILED: \(error)";self.save()}}}
 }
 @objc func storm(){let n=UserDefaults.standard.integer(forKey:"storm")+1;UserDefaults.standard.set(n,forKey:"storm");for i in 0..<1000{perf?.reportError(name:"Error",message:"storm-\(n)-\(i)",stack:"fixture")};phase="Error storm complete";flush()}
 @objc func render(){perf?.reportRenderFault("webgl_context_lost",elapsedMs:0);perf?.reportRenderFault("webgl_context_restored",elapsedMs:100);perf?.reportRenderFault("renderer_ready",elapsedMs:150);flush()}
 @objc func flush(){perf?.flush();if let sdk{Task{await sdk.tracker.flush()}};save()}
 @objc func pause(){perf?.pause("game:ad");phase="Paused ad";save()}
 @objc func resume(){perf?.resume("game:ad");phase="Resumed";save()}
 @objc func dispose(){driver?.stop();driver=nil;flag?.stop();delivery?.dispose();phase="Disposed";save()}
 func save(){let state:[String:Any]=["phase":phase,"events":events,"history":history,"session":session,"context":context,"collecting":perf?.isCollecting ?? false,"pending":delivery?.pendingCount ?? 0,"acceptedByTracker":delivery?.acceptedByTrackerCount ?? 0,"dropped":delivery?.droppedCount ?? 0,"time":Date().timeIntervalSince1970]
 let windows=events.filter{($0["type"] as? String)=="_sdk_perf_window"};label.text="\(phase)\nwindows: \(windows.count) captured: \(events.count)\naccepted: \(delivery?.acceptedByTrackerCount ?? 0) dropped: \(delivery?.droppedCount ?? 0)\ncollecting: \(perf?.isCollecting ?? false)\nsession: \(session.prefix(16))"
 let url=FileManager.default.urls(for:.documentDirectory,in:.userDomainMask)[0].appendingPathComponent("performance.json");if let data=try? JSONSerialization.data(withJSONObject:state,options:[.prettyPrinted,.sortedKeys]){try? data.write(to:url,options:.atomic)}
 }
}
