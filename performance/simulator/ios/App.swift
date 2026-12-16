import UIKit

@main final class App: UIResponder, UIApplicationDelegate {
    func application(_ application: UIApplication, configurationForConnecting session: UISceneSession, options: UIScene.ConnectionOptions) -> UISceneConfiguration {
        let config = UISceneConfiguration(name: "Probe", sessionRole: session.role)
        config.delegateClass = Scene.self
        return config
    }
}
final class Scene: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?
    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options: UIScene.ConnectionOptions) {
        guard let scene = scene as? UIWindowScene else { return }
        window = UIWindow(windowScene: scene)
        window?.rootViewController = Probe()
        window?.makeKeyAndVisible()
    }
}

final class Probe: UIViewController {
    var monitor: GameAlgoPerformance?
    var driver: GameAlgoPerformanceDisplayLink?
    var records: [[String: Any]] = []
    var history: [[[String: Any]]] = []
    var checks: [[String: Any]] = []
    var phase = "Ready"
    var timer: Timer?
    var run = 0
    let label = UILabel()
    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground
        let stack = UIStackView(); stack.axis = .vertical; stack.spacing = 18
        stack.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(stack)
        NSLayoutConstraint.activate([stack.leadingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.leadingAnchor, constant: 24),
            stack.trailingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.trailingAnchor, constant: -24),
            stack.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor, constant: 24)])
        let title = UILabel(); title.text = "Native iOS Performance"; title.font = .boldSystemFont(ofSize: 24); stack.addArrangedSubview(title)
        label.numberOfLines = 0; label.font = .monospacedSystemFont(ofSize: 16, weight: .regular); stack.addArrangedSubview(label)
        for (name, selector) in [("Run suite", #selector(suite)), ("Start lifecycle", #selector(lifecycle)),
            ("Pause ad", #selector(pauseAd)), ("Resume ad", #selector(resumeAd)), ("Flush", #selector(flush)), ("Dispose", #selector(dispose))] {
            let button = UIButton(type: .system); button.setTitle(name, for: .normal); button.accessibilityIdentifier = name
            button.titleLabel?.font = .systemFont(ofSize: 21); button.heightAnchor.constraint(equalToConstant: 45).isActive = true
            button.addTarget(self, action: selector, for: .touchUpInside); stack.addArrangedSubview(button)
        }
        timer = Timer.scheduledTimer(withTimeInterval: 0.5, repeats: true) { [weak self] _ in self?.save() }
        save()
    }
    func start(first: Double = 1000, max: Int = 20) {
        driver?.stop(); driver = nil
        if !records.isEmpty { history.append(records); if history.count > 10 { history.removeFirst() } }
        records = []
        var o = GameAlgoPerformance.Options(sessionId: "simulator-session", buildId: "performance-probe")
        o.enabled = true; o.sampleRate = 1; o.frameSource = "display"; o.firstWindowMs = first; o.windowMs = 10000; o.maxWindows = max
        o.sink = { [weak self] event in
            if let data = event.jsonData(), let value = try? JSONSerialization.jsonObject(with: data) as? [String: Any] { self?.records.append(value) }
            return .accepted
        }
        monitor = try! GameAlgoPerformance(o)
        driver = GameAlgoPerformanceDisplayLink(monitor: monitor!)
        monitor?.markReady()
    }
    func check(_ name: String, _ value: Bool) { checks.append(["name": name, "passed": value]); save() }
    func total(_ key: String) -> Double { records.reduce(0) { sum, event in sum + (((event["payload"] as? [String: Any])?[key] as? NSNumber)?.doubleValue ?? 0) } }
    func after(_ seconds: Double, _ action: @escaping () -> Void) {
        let expected = run
        DispatchQueue.main.asyncAfter(deadline: .now() + seconds) { [weak self] in if self?.run == expected { action() } }
    }
    @objc func suite() {
        run += 1; checks = []; phase = "Suite: real CADisplayLink"; start()
        after(2) { [self] in
            monitor?.flush(); check("real_display_frames", total("interval_count") > 20)
            Thread.sleep(forTimeInterval: 0.25) // deliberately stall the UI thread
            after(0.3) { [self] in
                monitor?.flush(); check("real_stall_recorded", total("over_100ms_count") >= 1)
                monitor?.setScene("battle"); monitor?.pause("game:ad"); let before = records.count
                after(0.7) { [self] in
                    check("ad_pause_stops_collection", monitor?.isCollecting == false && records.count == before)
                    monitor?.resume("game:ad")
                    let count = total("interval_count")
                    after(1) { [self] in
                        monitor?.flush(); check("ad_resume_restarts_frames", total("interval_count") > count)
                        weak var released = driver
                        driver?.stop(); driver = nil
                        check("display_link_released", released == nil)
                        let closed = records.count
                        after(0.7) { [self] in
                            check("disposed_no_more_records", records.count == closed && monitor?.isActive == false)
                            start(first: 250, max: 1)
                            after(0.8) { [self] in
                                check("window_budget_stops_capture", monitor?.budgetExhausted == true && monitor?.isActive == false)
                                driver?.stop(); driver = nil
                                var retained = 0
                                for _ in 0..<200 {
                                    var o = GameAlgoPerformance.Options(sessionId: "churn", buildId: "probe")
                                    o.enabled = true; o.sampleRate = 1; o.frameSource = "display"
                                    var d: GameAlgoPerformanceDisplayLink? = GameAlgoPerformanceDisplayLink(monitor: try! GameAlgoPerformance(o))
                                    weak var weakDriver = d; d?.stop(); d = nil
                                    if weakDriver != nil { retained += 1 }
                                }
                                check("200_drivers_released", retained == 0)
                                phase = checks.allSatisfy { $0["passed"] as? Bool == true } ? "SUITE PASS" : "SUITE FAIL"; save()
                            }
                        }
                    }
                }
            }
        }
    }
    @objc func lifecycle() { run += 1; phase = "Lifecycle running"; start(first: 5000); save() }
    @objc func pauseAd() { monitor?.pause("game:ad"); phase = "Ad paused"; save() }
    @objc func resumeAd() { monitor?.resume("game:ad"); phase = "Ad resumed"; save() }
    @objc func flush() { monitor?.flush(); save() }
    @objc func dispose() { run += 1; driver?.stop(); driver = nil; phase = "Disposed"; save() }
    func save() {
        let state: [String: Any] = ["phase": phase, "checks": checks, "events": records, "history": history,
            "active": monitor?.isActive ?? false, "collecting": monitor?.isCollecting ?? false,
            "budgetExhausted": monitor?.budgetExhausted ?? false, "time": Date().timeIntervalSince1970]
        label.text = "\(phase)\nchecks: \(checks.count)\nevents: \(records.count)\nactive: \(monitor?.isActive ?? false)\ncollecting: \(monitor?.isCollecting ?? false)"
        let file = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0].appendingPathComponent("performance.json")
        if let data = try? JSONSerialization.data(withJSONObject: state, options: [.prettyPrinted, .sortedKeys]) { try? data.write(to: file, options: .atomic) }
    }
}
