package com.gamealgo.sdk;

import android.view.Choreographer;
import android.os.Looper;

/** Opt-in display-callback driver. Call pause/resume with the Activity lifecycle. */
public final class GameAlgoPerformanceFrameDriver implements Choreographer.FrameCallback, AutoCloseable {
    private final GameAlgoPerformance monitor;
    private boolean posted, closed, hostPaused;
    public GameAlgoPerformanceFrameDriver(GameAlgoPerformance monitor) {
        if (Looper.myLooper() != Looper.getMainLooper()) throw new IllegalStateException("Performance driver requires the main thread");
        if (!"display".equals(monitor.getFrameSource())) throw new IllegalArgumentException("Set frameSource=display for Choreographer");
        this.monitor = monitor;
    }
    public void resume() { if (closed) return; hostPaused = false; monitor.resume("host:activity"); post(); }
    public void pause() { hostPaused = true; monitor.pause("host:activity"); cancel(); }
    private void post() { if (!closed && !hostPaused && !posted && monitor.isMeasuring()) { posted = true; Choreographer.getInstance().postFrameCallback(this); } }
    private void cancel() { if (posted) Choreographer.getInstance().removeFrameCallback(this); posted = false; }
    @Override public void doFrame(long timestampNanos) { posted = false; monitor.frame(timestampNanos / 1000000.0); post(); }
    @Override public void close() { if (closed) return; closed = true; cancel(); monitor.close(); }
}
