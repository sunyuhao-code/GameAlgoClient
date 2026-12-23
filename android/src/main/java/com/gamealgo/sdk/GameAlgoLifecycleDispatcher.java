package com.gamealgo.sdk;

import java.lang.ref.WeakReference;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.Executor;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Serializes Android lifecycle persistence and tracker callbacks off the main thread.
 *
 * <p>Main-thread lifecycle hooks only capture visibility/timestamps and enqueue work;
 * periodic 1-second samples and 10-second checkpoints coalesce when disk I/O is slow,
 * while attach, pause-sample, and foreground/background transitions preserve strict FIFO order.
 */
final class GameAlgoLifecycleDispatcher {
    interface ForegroundCheck {
        boolean isProcessForeground();
    }

    private static final class SampleTick {
        final long sequence;
        final boolean visible;
        final long nowMs;

        SampleTick(long sequence, boolean visible, long nowMs) {
            this.sequence = sequence;
            this.visible = visible;
            this.nowMs = nowMs;
        }
    }

    private static final class CheckpointTick {
        final long sequence;
        final long nowMs;

        CheckpointTick(long sequence, long nowMs) {
            this.sequence = sequence;
            this.nowMs = nowMs;
        }
    }

    private final Executor worker;
    private final ForegroundCheck foregroundCheck;
    private final CopyOnWriteArrayList<WeakReference<GameAlgoEventTracker>> trackers =
            new CopyOnWriteArrayList<>();
    private final Object queueLock = new Object();
    private long transitionSeq;
    private SampleTick pendingSample;
    private CheckpointTick pendingCheckpoint;
    private volatile boolean desiredForeground = true;

    GameAlgoLifecycleDispatcher(ForegroundCheck foregroundCheck) {
        this(defaultWorker(), foregroundCheck);
    }

    GameAlgoLifecycleDispatcher(Executor worker, ForegroundCheck foregroundCheck) {
        this.worker = worker;
        this.foregroundCheck = foregroundCheck;
    }

    private static Executor defaultWorker() {
        return Executors.newSingleThreadExecutor(runnable -> {
            Thread thread = new Thread(runnable, "GameAlgoAndroidLifecycle");
            thread.setDaemon(true);
            return thread;
        });
    }

    boolean hasTrackers() {
        return !trackers.isEmpty();
    }

    void attach(
            GameAlgoEventTracker tracker,
            WeakReference<GameAlgoEventTracker> reference,
            boolean visibleForeground,
            AtomicBoolean detached) {
        if (detached.get()) return;
        trackers.add(reference);
        worker.execute(() -> {
            if (detached.get()) return;
            tracker.enableLifecycle(visibleForeground || foregroundCheck.isProcessForeground());
        });
    }

    void detach(WeakReference<GameAlgoEventTracker> reference, AtomicBoolean detached) {
        detached.set(true);
        trackers.remove(reference);
    }

    void dispatchHeartbeatSample(boolean visible, long nowMs) {
        if (trackers.isEmpty()) return;
        final long seq;
        final boolean enqueue;
        synchronized (queueLock) {
            seq = transitionSeq;
            enqueue = (pendingSample == null);
            pendingSample = new SampleTick(seq, visible, nowMs);
        }
        if (enqueue) {
            worker.execute(() -> drainSampleOnWorker(seq));
        }
    }

    void dispatchImmediateSample(boolean foreground, long nowMs) {
        if (trackers.isEmpty()) return;
        worker.execute(() -> sampleTrackersOnWorker(foreground, nowMs));
    }

    void dispatchCheckpoint(long nowMs) {
        if (trackers.isEmpty() || !desiredForeground) return;
        final long seq;
        final boolean enqueue;
        synchronized (queueLock) {
            if (!desiredForeground) return;
            seq = transitionSeq;
            enqueue = (pendingCheckpoint == null);
            pendingCheckpoint = new CheckpointTick(seq, nowMs);
        }
        if (enqueue) {
            worker.execute(() -> drainCheckpointOnWorker(seq));
        }
    }

    void dispatchTransition(boolean foreground, long nowMs, long monotonicNowMs) {
        final SampleTick priorSample;
        synchronized (queueLock) {
            desiredForeground = foreground;
            priorSample = pendingSample;
            pendingSample = null;
            pendingCheckpoint = null;
            transitionSeq += 1L;
        }
        if (trackers.isEmpty()) return;
        worker.execute(() -> {
            if (priorSample != null) {
                executeSampleOnWorker(priorSample);
            }
            for (WeakReference<GameAlgoEventTracker> reference : trackers) {
                GameAlgoEventTracker tracker = reference.get();
                if (tracker == null) trackers.remove(reference);
                else tracker.observeLifecycle(foreground, nowMs, monotonicNowMs);
            }
        });
    }

    private void drainSampleOnWorker(long expectedSeq) {
        final SampleTick tick;
        synchronized (queueLock) {
            if (pendingSample == null || pendingSample.sequence != expectedSeq || transitionSeq != expectedSeq) {
                return;
            }
            tick = pendingSample;
            pendingSample = null;
        }
        executeSampleOnWorker(tick);
    }

    private void executeSampleOnWorker(SampleTick tick) {
        boolean foreground = tick.visible && foregroundCheck.isProcessForeground();
        sampleTrackersOnWorker(foreground, tick.nowMs);
    }

    private void drainCheckpointOnWorker(long expectedSeq) {
        final CheckpointTick tick;
        synchronized (queueLock) {
            if (pendingCheckpoint == null
                    || pendingCheckpoint.sequence != expectedSeq
                    || transitionSeq != expectedSeq
                    || !desiredForeground) {
                return;
            }
            tick = pendingCheckpoint;
            pendingCheckpoint = null;
        }
        for (WeakReference<GameAlgoEventTracker> reference : trackers) {
            GameAlgoEventTracker tracker = reference.get();
            if (tracker == null) trackers.remove(reference);
            else tracker.checkpointLifecycle(tick.nowMs);
        }
    }

    private void sampleTrackersOnWorker(boolean foreground, long nowMs) {
        for (WeakReference<GameAlgoEventTracker> reference : trackers) {
            GameAlgoEventTracker tracker = reference.get();
            if (tracker == null) trackers.remove(reference);
            else tracker.sampleSessionDuration(foreground, nowMs);
        }
    }
}
