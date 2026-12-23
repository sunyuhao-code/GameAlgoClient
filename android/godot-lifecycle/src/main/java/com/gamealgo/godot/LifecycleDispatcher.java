package com.gamealgo.godot;

import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;
import java.util.TimeZone;
import java.util.UUID;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;

/**
 * Serializes all JNI lifecycle calls and disk persistence off the Android main thread.
 *
 * <p>Main-thread callers only record lightweight state and enqueue work; periodic
 * 1-second samples and 10-second checkpoints coalesce when I/O is slow, explicit
 * foreground/background transitions preserve strict FIFO order, and persistence
 * failures back off exponentially on the worker thread instead of retrying every
 * 100ms on the UI thread.
 */
final class LifecycleDispatcher {
    static final long INITIAL_RETRY_DELAY_MS = 250L;
    static final long MAX_RETRY_DELAY_MS = 10_000L;

    interface NativeBridge {
        void nativeSample(boolean foreground, long nowMs, String timestamp, String local);
        boolean nativeUpdate(
                boolean foreground,
                long nowMs,
                String timestamp,
                String createdLocalAt,
                String nextEventId);
    }

    interface ForegroundCheck {
        boolean isProcessForeground();
    }

    interface Clock {
        long nowMs();
    }

    interface Logger {
        void error(String message, Throwable error);
    }

    private static final class SampleRequest {
        final long sequence;
        final boolean visible;
        final long nowMs;

        SampleRequest(long sequence, boolean visible, long nowMs) {
            this.sequence = sequence;
            this.visible = visible;
            this.nowMs = nowMs;
        }
    }

    private static final class CheckpointRequest {
        final long sequence;
        final long nowMs;

        CheckpointRequest(long sequence, long nowMs) {
            this.sequence = sequence;
            this.nowMs = nowMs;
        }
    }

    private final ScheduledExecutorService worker;
    private final NativeBridge bridge;
    private final ForegroundCheck foregroundCheck;
    private final Clock clock;
    private final Logger logger;
    private final Runnable onLinkageError;

    // Accessed only on the single serial worker thread.
    private final SimpleDateFormat utcFormat;
    private final SimpleDateFormat localFormat;
    private ScheduledFuture<?> pendingRetry;
    private int retryFailures;

    // Guards only the tiny in-memory coalescing pointers (never held during JNI or I/O).
    private final Object queueLock = new Object();
    private long transitionSeq;
    private SampleRequest pendingSample;
    private CheckpointRequest pendingCheckpoint;
    private volatile boolean desiredForeground = true;
    private volatile boolean disabled;

    LifecycleDispatcher(
            NativeBridge bridge,
            ForegroundCheck foregroundCheck,
            Clock clock,
            Logger logger,
            Runnable onLinkageError) {
        this(defaultWorker(), bridge, foregroundCheck, clock, logger, onLinkageError);
    }

    LifecycleDispatcher(
            ScheduledExecutorService worker,
            NativeBridge bridge,
            ForegroundCheck foregroundCheck,
            Clock clock,
            Logger logger,
            Runnable onLinkageError) {
        this.worker = worker;
        this.bridge = bridge;
        this.foregroundCheck = foregroundCheck;
        this.clock = clock;
        this.logger = logger;
        this.onLinkageError = onLinkageError;
        this.utcFormat = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US);
        this.utcFormat.setTimeZone(TimeZone.getTimeZone("UTC"));
        this.localFormat = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSSXXX", Locale.US);
    }

    private static ScheduledExecutorService defaultWorker() {
        return Executors.newSingleThreadScheduledExecutor(runnable -> {
            Thread thread = new Thread(runnable, "GameAlgoLifecycle");
            thread.setDaemon(true);
            return thread;
        });
    }

    static long backoffDelayMs(int failures) {
        int exponent = Math.min(Math.max(failures - 1, 0), 6);
        return Math.min(MAX_RETRY_DELAY_MS, INITIAL_RETRY_DELAY_MS << exponent);
    }

    void reset() {
        disabled = false;
    }

    void dispatchSample(boolean visible, long nowMs) {
        if (disabled) return;
        final long seq;
        final boolean enqueue;
        synchronized (queueLock) {
            seq = transitionSeq;
            enqueue = (pendingSample == null);
            pendingSample = new SampleRequest(seq, visible, nowMs);
        }
        if (enqueue) {
            worker.execute(() -> drainSampleOnWorker(seq));
        }
    }

    void dispatchCheckpoint(long nowMs) {
        if (disabled || !desiredForeground) return;
        final long seq;
        final boolean enqueue;
        synchronized (queueLock) {
            if (!desiredForeground) return;
            seq = transitionSeq;
            enqueue = (pendingCheckpoint == null);
            pendingCheckpoint = new CheckpointRequest(seq, nowMs);
        }
        if (enqueue) {
            worker.execute(() -> drainCheckpointOnWorker(seq));
        }
    }

    void dispatchTransition(boolean foreground, long nowMs) {
        if (disabled) return;
        final SampleRequest priorSample;
        final long seq;
        synchronized (queueLock) {
            desiredForeground = foreground;
            priorSample = pendingSample;
            pendingSample = null;
            pendingCheckpoint = null;
            seq = ++transitionSeq;
        }
        worker.execute(() -> {
            if (disabled) return;
            if (priorSample != null) {
                executeSampleOnWorker(priorSample);
            }
            if (disabled) return;
            cancelRetryOnWorker();
            retryFailures = 0;
            runUpdateOnWorker(foreground, nowMs, seq);
        });
    }

    private void drainSampleOnWorker(long expectedSeq) {
        if (disabled) return;
        final SampleRequest request;
        synchronized (queueLock) {
            if (pendingSample == null || pendingSample.sequence != expectedSeq || transitionSeq != expectedSeq) {
                return;
            }
            request = pendingSample;
            pendingSample = null;
        }
        executeSampleOnWorker(request);
    }

    private void executeSampleOnWorker(SampleRequest request) {
        if (disabled) return;
        boolean foreground = request.visible && foregroundCheck.isProcessForeground();
        Date date = new Date(request.nowMs);
        String utc = formatUtcOnWorker(date);
        String local = formatLocalOnWorker(date);
        try {
            bridge.nativeSample(foreground, request.nowMs, utc, local);
        } catch (LinkageError error) {
            handleLinkageErrorOnWorker("Duration bridge and GDExtension versions do not match", error);
        }
    }

    private void drainCheckpointOnWorker(long expectedSeq) {
        if (disabled) return;
        final CheckpointRequest request;
        synchronized (queueLock) {
            if (pendingCheckpoint == null
                    || pendingCheckpoint.sequence != expectedSeq
                    || transitionSeq != expectedSeq
                    || !desiredForeground) {
                return;
            }
            request = pendingCheckpoint;
            pendingCheckpoint = null;
        }
        cancelRetryOnWorker();
        runUpdateOnWorker(true, request.nowMs, expectedSeq);
    }

    private void runUpdateOnWorker(boolean foreground, long nowMs, long seq) {
        if (disabled) return;
        Date date = new Date(nowMs);
        String utc = formatUtcOnWorker(date);
        String local = formatLocalOnWorker(date);
        try {
            if (bridge.nativeUpdate(foreground, nowMs, utc, local, UUID.randomUUID().toString())) {
                retryFailures = 0;
                cancelRetryOnWorker();
            } else {
                scheduleRetryOnWorker(seq);
            }
        } catch (LinkageError error) {
            handleLinkageErrorOnWorker("Lifecycle bridge and GDExtension versions do not match", error);
        }
    }

    private void scheduleRetryOnWorker(long seq) {
        if (disabled || currentTransitionSeq() != seq) return;
        retryFailures += 1;
        long delayMs = backoffDelayMs(retryFailures);
        logger.error("Lifecycle persistence failed; retrying in " + delayMs + "ms", null);
        cancelRetryOnWorker();
        pendingRetry = worker.schedule(() -> {
            pendingRetry = null;
            if (disabled || currentTransitionSeq() != seq) return;
            runUpdateOnWorker(desiredForeground, clock.nowMs(), seq);
        }, delayMs, TimeUnit.MILLISECONDS);
    }

    private long currentTransitionSeq() {
        synchronized (queueLock) {
            return transitionSeq;
        }
    }

    private void cancelRetryOnWorker() {
        if (pendingRetry != null) {
            pendingRetry.cancel(false);
            pendingRetry = null;
        }
    }

    private void handleLinkageErrorOnWorker(String message, LinkageError error) {
        disabled = true;
        cancelRetryOnWorker();
        synchronized (queueLock) {
            pendingSample = null;
            pendingCheckpoint = null;
        }
        logger.error(message, error);
        if (onLinkageError != null) {
            onLinkageError.run();
        }
    }

    private String formatUtcOnWorker(Date date) {
        return utcFormat.format(date);
    }

    private String formatLocalOnWorker(Date date) {
        localFormat.setTimeZone(TimeZone.getDefault());
        return localFormat.format(date);
    }
}
