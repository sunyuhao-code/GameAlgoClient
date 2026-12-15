import UIKit

@main
final class App: UIResponder, UIApplicationDelegate {
    func application(
        _ application: UIApplication,
        configurationForConnecting session: UISceneSession,
        options: UIScene.ConnectionOptions
    ) -> UISceneConfiguration {
        let config = UISceneConfiguration(name: "Perf tracker", sessionRole: session.role)
        config.delegateClass = Scene.self
        return config
    }
}

final class Scene: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?

    func scene(
        _ scene: UIScene,
        willConnectTo session: UISceneSession,
        options: UIScene.ConnectionOptions
    ) {
        guard let windowScene = scene as? UIWindowScene else { return }
        window = UIWindow(windowScene: windowScene)
        window?.rootViewController = Probe()
        window?.makeKeyAndVisible()
    }
}

final class IdentityFlag: @unchecked Sendable {
    private let lock = NSLock()
    private var valid = true

    func current() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return valid
    }

    func stop() {
        lock.lock()
        valid = false
        lock.unlock()
    }
}

final class Probe: UIViewController {
    let label = UILabel()
    var sdk: GameAlgoSDK?
    var perf: GameAlgoPerformance?
    var driver: GameAlgoPerformanceDisplayLink?
    var delivery: GameAlgoPerformanceDelivery?
    var flag: IdentityFlag?
    var phase = "Ready"
    var session = ""
    var context = ""
    var events: [[String: Any]] = []
    var history: [[[String: Any]]] = []
    var timer: Timer?
    var tick = 0
    let user = "ios-v2"

    lazy var config = (try! JSONSerialization.jsonObject(
        with: Data(contentsOf: Bundle.main.url(forResource: "connection", withExtension: "json")!)
    )) as! [String: String]

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground

        let box = UIStackView()
        box.axis = .vertical
        box.spacing = 8
        box.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(box)
        NSLayoutConstraint.activate([
            box.leadingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.leadingAnchor, constant: 20),
            box.trailingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.trailingAnchor, constant: -20),
            box.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor, constant: 16),
        ])

        let title = UILabel()
        title.text = "iOS Perf / Existing Tracker"
        box.addArrangedSubview(title)

        label.numberOfLines = 0
        label.font = .monospacedSystemFont(ofSize: 13, weight: .regular)
        box.addArrangedSubview(label)

        let buttons: [(String, Selector)] = [
            ("Start / New session", #selector(start)),
            ("Error storm", #selector(storm)),
            ("Render recovery", #selector(render)),
            ("Flush", #selector(flush)),
            ("Pause ad", #selector(pause)),
            ("Resume ad", #selector(resume)),
            ("Dispose", #selector(dispose)),
        ]
        for (text, action) in buttons {
            let button = UIButton(type: .system)
            button.setTitle(text, for: .normal)
            button.accessibilityIdentifier = text
            button.heightAnchor.constraint(equalToConstant: 38).isActive = true
            button.addTarget(self, action: action, for: .touchUpInside)
            box.addArrangedSubview(button)
        }

        timer = Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { [weak self] _ in
            guard let self else { return }
            self.tick += 1
            if self.tick % 5 == 0 {
                self.flush()
            }
            self.save()
        }
        save()
    }

    @objc func start() {
        flag?.stop()
        driver?.stop()
        delivery?.dispose()
        if !events.isEmpty {
            history.append(events)
        }
        events = []
        session = "ios-" + UUID().uuidString
        phase = "Fetching config"
        let currentSession = session

        let client = sdk ?? GameAlgoSDK(
            gameKey: config["gameKey"]!,
            baseURL: URL(string: config["baseUrl"]!)!,
            experimentIntegrationVersion: 1,
            cacheStorage: GameAlgoFileCacheStorage(),
            cacheKey: nil,
            userId: user,
            sessionId: currentSession,
            eventFlushInterval: 5,
            logger: nil
        )
        sdk = client

        Task {
            do {
                let response = try await client.fetchConfig(
                    userId: user,
                    sessionId: currentSession,
                    isDebug: true,
                    forceRefresh: true
                )
                await MainActor.run {
                    guard self.session == currentSession else { return }
                    self.context = response.contextId
                    do {
                        let active = IdentityFlag()
                        self.flag = active
                        let capturedUser = self.user
                        let capturedContext = response.contextId
                        let directory = FileManager.default
                            .urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
                            .appendingPathComponent("perf-budget")
                        let bridge = try GameAlgoPerformanceDelivery(
                            directory: directory,
                            scope: self.config["gameId"]! + "/" + capturedUser,
                            sessionId: currentSession,
                            isCurrentIdentity: active.current,
                            trackEvent: { event in
                                let data = try JSONSerialization.data(withJSONObject: event.payload)
                                let json = try JSONDecoder().decode(JSONValue.self, from: data)
                                return await client.tracker.track(
                                    event.type,
                                    payload: json,
                                    userId: capturedUser,
                                    sessionId: currentSession,
                                    contextId: capturedContext,
                                    timestamp: event.occurredAt
                                )
                            }
                        )
                        self.delivery = bridge

                        var options = GameAlgoPerformance.Options(sessionId: currentSession, buildId: "tracker-v2-ios")
                        options.enabled = true
                        options.sampleRate = 1
                        options.frameSource = "display"
                        options.context = { [weak self] in ["phase": self?.phase ?? ""] }
                        options.sink = { [weak self] event in
                            if let data = event.jsonData(),
                               let record = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] {
                                self?.events.append(record)
                            }
                            return bridge.accept(event)
                        }
                        let monitor = try GameAlgoPerformance(options)
                        self.perf = monitor
                        self.driver = GameAlgoPerformanceDisplayLink(monitor: monitor)
                        self.driver?.resume()
                        monitor.markReady()
                        monitor.breadcrumb("probe:ready")
                        for _ in 0..<10000 {
                            monitor.reportError(name: "Error", message: "repeated fixture error", stack: "fixture")
                        }
                        self.phase = "Collecting default 5-minute window"
                        self.flush()
                    } catch {
                        self.phase = "FAILED: \(error)"
                    }
                    self.save()
                }
            } catch {
                await MainActor.run {
                    self.phase = "CONFIG FAILED: \(error)"
                    self.save()
                }
            }
        }
    }

    @objc func storm() {
        let count = UserDefaults.standard.integer(forKey: "storm") + 1
        UserDefaults.standard.set(count, forKey: "storm")
        for i in 0..<1000 {
            perf?.reportError(name: "Error", message: "storm-\(count)-\(i)", stack: "fixture")
        }
        phase = "Error storm complete"
        flush()
    }

    @objc func render() {
        perf?.reportRenderFault("webgl_context_lost", elapsedMs: 0)
        perf?.reportRenderFault("webgl_context_restored", elapsedMs: 100)
        perf?.reportRenderFault("renderer_ready", elapsedMs: 150)
        flush()
    }

    @objc func flush() {
        perf?.flush()
        if let sdk {
            Task { await sdk.tracker.flush() }
        }
        save()
    }

    @objc func pause() {
        perf?.pause("game:ad")
        phase = "Paused ad"
        save()
    }

    @objc func resume() {
        perf?.resume("game:ad")
        phase = "Resumed"
        save()
    }

    @objc func dispose() {
        driver?.stop()
        driver = nil
        flag?.stop()
        delivery?.dispose()
        phase = "Disposed"
        save()
    }

    func save() {
        let state: [String: Any] = [
            "phase": phase,
            "events": events,
            "history": history,
            "session": session,
            "context": context,
            "collecting": perf?.isCollecting ?? false,
            "pending": delivery?.pendingCount ?? 0,
            "acceptedByTracker": delivery?.acceptedByTrackerCount ?? 0,
            "dropped": delivery?.droppedCount ?? 0,
            "time": Date().timeIntervalSince1970,
        ]
        let windows = events.filter { ($0["type"] as? String) == "_sdk_perf_window" }
        label.text = "\(phase)\nwindows: \(windows.count) captured: \(events.count)\naccepted: \(delivery?.acceptedByTrackerCount ?? 0) dropped: \(delivery?.droppedCount ?? 0)\ncollecting: \(perf?.isCollecting ?? false)\nsession: \(session.prefix(16))"
        let url = FileManager.default
            .urls(for: .documentDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("performance.json")
        if let data = try? JSONSerialization.data(withJSONObject: state, options: [.prettyPrinted, .sortedKeys]) {
            try? data.write(to: url, options: .atomic)
        }
    }
}
