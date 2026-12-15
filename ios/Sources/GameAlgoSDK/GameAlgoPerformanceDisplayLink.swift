#if canImport(UIKit)
import UIKit

/// Explicitly retained opt-in driver; the default SDK never constructs it.
public final class GameAlgoPerformanceDisplayLink {
    private let monitor: GameAlgoPerformance
    private var link: CADisplayLink?
    private var observers: [NSObjectProtocol] = []
    private let target = Target()
    private final class Target: NSObject {
        weak var owner: GameAlgoPerformanceDisplayLink?
        @objc func tick(_ link: CADisplayLink) { owner?.tick(link) }
    }
    public init(monitor: GameAlgoPerformance) {
        precondition(Thread.isMainThread && monitor.frameSource == "display", "Use frameSource=display on the main thread")
        self.monitor = monitor
        guard monitor.isActive else { return }
        target.owner = self
        let link = CADisplayLink(target: target, selector: #selector(Target.tick(_:)))
        self.link = link
        link.add(to: .main, forMode: .common)
        observers.append(NotificationCenter.default.addObserver(forName: UIApplication.willResignActiveNotification, object: nil, queue: .main) { [weak self] _ in self?.pause() })
        observers.append(NotificationCenter.default.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in self?.resume() })
        if UIApplication.shared.applicationState != .active { pause() }
    }
    private func tick(_ link: CADisplayLink) {
        monitor.frame(link.timestamp * 1000)
        if !monitor.isMeasuring { self.link?.invalidate(); self.link=nil }
    }
    public func pause() { monitor.pause("host:application"); link?.isPaused = true }
    public func resume() { monitor.resume("host:application"); link?.isPaused = !monitor.isMeasuring }
    public func stop() {
        link?.invalidate(); link = nil
        for observer in observers { NotificationCenter.default.removeObserver(observer) }; observers.removeAll()
        monitor.dispose()
    }
    deinit { stop() }
}
#endif
