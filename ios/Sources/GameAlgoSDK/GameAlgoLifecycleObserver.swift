#if canImport(UIKit)
import Foundation
import UIKit

@MainActor
final class GameAlgoLifecycleObserver {
    private let journal: GameAlgoLifecycleJournal
    private weak var tracker: GameAlgoEventTracker?
    private let now: @Sendable () -> Date
    private var tokens: [NSObjectProtocol] = []
    private var heartbeat: Timer?
    private var lastCheckpoint: Date
    private var backgroundTask: UIBackgroundTaskIdentifier = .invalid
    private var upload: Task<Void, Never>?
    private var generation = 0

    init(journal: GameAlgoLifecycleJournal, tracker: GameAlgoEventTracker, now: @escaping @Sendable () -> Date) {
        self.journal = journal
        self.tracker = tracker
        self.now = now
        lastCheckpoint = now()
        let center = NotificationCenter.default
        tokens.append(center.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main) {
            [weak self] _ in MainActor.assumeIsolated { self?.background() }
        })
        tokens.append(center.addObserver(forName: UIApplication.willEnterForegroundNotification, object: nil, queue: .main) {
            [weak self] _ in MainActor.assumeIsolated { self?.resume() }
        })
        tokens.append(center.addObserver(forName: UIApplication.willTerminateNotification, object: nil, queue: .main) {
            [weak self] _ in MainActor.assumeIsolated { self?.background() }
        })
        tokens.append(center.addObserver(forName: UIScene.didEnterBackgroundNotification, object: nil, queue: .main) {
            [weak self] notification in MainActor.assumeIsolated {
                guard let scene = notification.object as? UIScene else { return }
                let anotherForegroundScene = UIApplication.shared.connectedScenes.contains {
                    $0 !== scene && ($0.activationState == .foregroundActive || $0.activationState == .foregroundInactive)
                }
                if !anotherForegroundScene { self?.background() }
            }
        })
        tokens.append(center.addObserver(forName: UIScene.willEnterForegroundNotification, object: nil, queue: .main) {
            [weak self] _ in MainActor.assumeIsolated { self?.resume() }
        })
        let timer = Timer(timeInterval: 1, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self else { return }
                let date = self.now()
                let foreground = UIApplication.shared.applicationState != .background
                self.journal.sample(foreground: foreground, at: date)
                if date.timeIntervalSince(self.lastCheckpoint) >= 10 {
                    self.lastCheckpoint = date
                    let result = self.journal.observeLifecycle(
                        foreground: foreground,
                        at: date,
                        monotonicNowMs: GameAlgoLifecycleJournal.monotonicNowMs()
                    )
                    if foreground && result.shouldRotate {
                        Task { [weak tracker = self.tracker] in
                            await tracker?.handleBackgroundIdleRotation()
                        }
                    }
                }
            }
        }
        heartbeat = timer
        RunLoop.main.add(timer, forMode: .common)
        _ = journal.observeLifecycle(
            foreground: UIApplication.shared.applicationState != .background,
            at: now(),
            monotonicNowMs: GameAlgoLifecycleJournal.monotonicNowMs()
        )
    }

    private func resume() {
        let result = journal.observeLifecycle(
            foreground: true,
            at: now(),
            monotonicNowMs: GameAlgoLifecycleJournal.monotonicNowMs()
        )
        if result.shouldRotate {
            Task { [weak tracker = self.tracker] in
                await tracker?.handleBackgroundIdleRotation()
            }
        }
    }

    private func background() {
        // The durable end exists before scheduling any actor or network work.
        let generatedEnd = journal.observeLifecycle(
            foreground: false,
            at: now(),
            monotonicNowMs: GameAlgoLifecycleJournal.monotonicNowMs()
        ).generatedEnd
        // App and Scene callbacks may describe the same transition. Keep the
        // active upload instead of cancelling it to start an identical one.
        guard upload == nil || generatedEnd else { return }
        finishUpload()
        generation += 1
        let current = generation
        backgroundTask = UIApplication.shared.beginBackgroundTask(withName: "GameAlgo session end") { [weak self] in
            Task { @MainActor in self?.finishUpload(generation: current) }
        }
        upload = Task { [weak self] in
            guard let self else { return }
            await self.tracker?.flush()
            self.finishUpload(generation: current)
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 2.5) { [weak self] in self?.finishUpload(generation: current) }
    }

    private func finishUpload(generation expected: Int? = nil) {
        if let expected, expected != generation { return }
        upload?.cancel()
        upload = nil
        if backgroundTask != .invalid {
            UIApplication.shared.endBackgroundTask(backgroundTask)
            backgroundTask = .invalid
        }
    }

    func stop() {
        for token in tokens { NotificationCenter.default.removeObserver(token) }
        tokens.removeAll()
        heartbeat?.invalidate()
        heartbeat = nil
        finishUpload()
    }
}
#endif
