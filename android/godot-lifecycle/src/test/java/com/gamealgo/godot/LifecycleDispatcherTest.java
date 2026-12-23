package com.gamealgo.godot;

import org.junit.Test;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.AbstractExecutorService;
import java.util.concurrent.Callable;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Delayed;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.Assert.*;

public class LifecycleDispatcherTest {
    @Test
    public void dispatchesSampleAndUpdateOffCallerThreadInFifoOrder() throws Exception {
        long callerThreadId = Thread.currentThread().getId();
        List<String> calls = Collections.synchronizedList(new ArrayList<>());
        CountDownLatch done = new CountDownLatch(3);

        ScheduledExecutorService worker = Executors.newSingleThreadScheduledExecutor(r -> {
            Thread t = new Thread(r, "GameAlgoLifecycle-Test");
            t.setDaemon(true);
            return t;
        });
        try {
            LifecycleDispatcher dispatcher = new LifecycleDispatcher(
                    worker,
                    new LifecycleDispatcher.NativeBridge() {
                        @Override
                        public void nativeSample(boolean foreground, long nowMs, String timestamp, String local) {
                            assertNotEquals("nativeSample must not run on caller thread",
                                    callerThreadId, Thread.currentThread().getId());
                            calls.add("sample:" + foreground + ":" + nowMs);
                            done.countDown();
                        }

                        @Override
                        public boolean nativeUpdate(
                                boolean foreground,
                                long nowMs,
                                String timestamp,
                                String createdLocalAt,
                                String nextEventId) {
                            assertNotEquals("nativeUpdate must not run on caller thread",
                                    callerThreadId, Thread.currentThread().getId());
                            assertFalse(timestamp.isEmpty());
                            assertFalse(createdLocalAt.isEmpty());
                            assertFalse(nextEventId.isEmpty());
                            calls.add("update:" + foreground + ":" + nowMs);
                            done.countDown();
                            return true;
                        }
                    },
                    () -> true,
                    () -> 1_000L,
                    (msg, err) -> {},
                    () -> {});

            dispatcher.dispatchTransition(true, 1_000L);
            dispatcher.dispatchSample(true, 2_000L);
            dispatcher.dispatchTransition(false, 3_000L);

            assertTrue("worker should complete all calls", done.await(5, TimeUnit.SECONDS));
            assertEquals(
                    Arrays.asList("update:true:1000", "sample:true:2000", "update:false:3000"),
                    calls);
        } finally {
            worker.shutdownNow();
        }
    }

    @Test
    public void coalescesSlowCheckpointsAndDropsStaleCheckpointsAfterBackground() throws Exception {
        CountDownLatch blocked = new CountDownLatch(1);
        CountDownLatch release = new CountDownLatch(1);
        List<String> updates = Collections.synchronizedList(new ArrayList<>());
        CountDownLatch finished = new CountDownLatch(3);

        ScheduledExecutorService worker = Executors.newSingleThreadScheduledExecutor(r -> {
            Thread t = new Thread(r, "GameAlgoLifecycle-Coalesce");
            t.setDaemon(true);
            return t;
        });
        try {
            LifecycleDispatcher dispatcher = new LifecycleDispatcher(
                    worker,
                    new LifecycleDispatcher.NativeBridge() {
                        @Override
                        public void nativeSample(boolean foreground, long nowMs, String timestamp, String local) {}

                        @Override
                        public boolean nativeUpdate(
                                boolean foreground,
                                long nowMs,
                                String timestamp,
                                String createdLocalAt,
                                String nextEventId) {
                            updates.add(foreground + ":" + nowMs);
                            if (nowMs == 1_000L) {
                                blocked.countDown();
                                try {
                                    assertTrue(release.await(5, TimeUnit.SECONDS));
                                } catch (InterruptedException ignored) {
                                    Thread.currentThread().interrupt();
                                }
                            }
                            finished.countDown();
                            return true;
                        }
                    },
                    () -> true,
                    () -> 50_000L,
                    (msg, err) -> {},
                    () -> {});

            dispatcher.dispatchTransition(true, 1_000L);
            assertTrue(blocked.await(5, TimeUnit.SECONDS));

            // Burst 4 foreground checkpoints while worker is stalled on slow I/O.
            dispatcher.dispatchCheckpoint(11_000L);
            dispatcher.dispatchCheckpoint(21_000L);
            dispatcher.dispatchCheckpoint(31_000L);
            dispatcher.dispatchCheckpoint(41_000L);
            release.countDown();

            // Wait for initial transition + single coalesced checkpoint (41_000L).
            long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5);
            while (updates.size() < 2 && System.nanoTime() < deadline) {
                Thread.sleep(5);
            }
            assertEquals(Arrays.asList("true:1000", "true:41000"), updates);

            // Now verify a background transition drops any stale pending foreground checkpoint.
            CountDownLatch secondBlock = new CountDownLatch(1);
            CountDownLatch secondRelease = new CountDownLatch(1);
            worker.execute(() -> {
                secondBlock.countDown();
                try {
                    secondRelease.await(5, TimeUnit.SECONDS);
                } catch (InterruptedException ignored) {
                    Thread.currentThread().interrupt();
                }
            });
            assertTrue(secondBlock.await(5, TimeUnit.SECONDS));
            dispatcher.dispatchCheckpoint(51_000L);
            dispatcher.dispatchTransition(false, 52_000L);
            secondRelease.countDown();

            assertTrue(finished.await(5, TimeUnit.SECONDS));
            assertEquals(Arrays.asList("true:1000", "true:41000", "false:52000"), updates);
        } finally {
            worker.shutdownNow();
        }
    }

    @Test
    public void retriesFailedPersistenceWithExponentialBackoffAndResetsOnTransition() {
        assertEquals(250L, LifecycleDispatcher.backoffDelayMs(1));
        assertEquals(500L, LifecycleDispatcher.backoffDelayMs(2));
        assertEquals(1_000L, LifecycleDispatcher.backoffDelayMs(3));
        assertEquals(2_000L, LifecycleDispatcher.backoffDelayMs(4));
        assertEquals(4_000L, LifecycleDispatcher.backoffDelayMs(5));
        assertEquals(8_000L, LifecycleDispatcher.backoffDelayMs(6));
        assertEquals(10_000L, LifecycleDispatcher.backoffDelayMs(7));
        assertEquals(10_000L, LifecycleDispatcher.backoffDelayMs(10));

        RecordingScheduledExecutor executor = new RecordingScheduledExecutor();
        AtomicBoolean shouldSucceed = new AtomicBoolean(false);
        AtomicLong clockMs = new AtomicLong(10_000L);
        List<String> attempts = new ArrayList<>();

        LifecycleDispatcher dispatcher = new LifecycleDispatcher(
                executor,
                new LifecycleDispatcher.NativeBridge() {
                    @Override
                    public void nativeSample(boolean foreground, long nowMs, String timestamp, String local) {}

                    @Override
                    public boolean nativeUpdate(
                            boolean foreground,
                            long nowMs,
                            String timestamp,
                            String createdLocalAt,
                            String nextEventId) {
                        attempts.add(foreground + ":" + nowMs);
                        return shouldSucceed.get();
                    }
                },
                () -> true,
                clockMs::get,
                (msg, err) -> {},
                () -> {});

        dispatcher.dispatchTransition(false, 10_000L);
        executor.drainImmediate();
        assertEquals(Collections.singletonList(250L), executor.scheduledDelaysMs);

        clockMs.set(10_250L);
        executor.runNextScheduled();
        assertEquals(Arrays.asList(250L, 500L), executor.scheduledDelaysMs);

        clockMs.set(10_750L);
        executor.runNextScheduled();
        assertEquals(Arrays.asList(250L, 500L, 1_000L), executor.scheduledDelaysMs);

        // A new transition cancels the pending retry and resets backoff.
        RecordingFuture staleRetry = executor.lastFuture;
        dispatcher.dispatchTransition(true, 11_000L);
        executor.drainImmediate();
        assertTrue("stale retry must be cancelled on transition", staleRetry.cancelled);
        assertEquals(Arrays.asList(250L, 500L, 1_000L, 250L), executor.scheduledDelaysMs);

        // Succeeding clears retries.
        shouldSucceed.set(true);
        clockMs.set(11_250L);
        executor.runNextScheduled();
        assertEquals(4, executor.scheduledDelaysMs.size());
        assertEquals(
                Arrays.asList("false:10000", "false:10250", "false:10750", "true:11000", "true:11250"),
                attempts);
    }

    @Test
    public void linkageErrorDisablesBridgeAndNotifiesCallback() {
        RecordingScheduledExecutor executor = new RecordingScheduledExecutor();
        AtomicInteger callbackCount = new AtomicInteger();
        AtomicInteger updateCalls = new AtomicInteger();

        LifecycleDispatcher dispatcher = new LifecycleDispatcher(
                executor,
                new LifecycleDispatcher.NativeBridge() {
                    @Override
                    public void nativeSample(boolean foreground, long nowMs, String timestamp, String local) {}

                    @Override
                    public boolean nativeUpdate(
                            boolean foreground,
                            long nowMs,
                            String timestamp,
                            String createdLocalAt,
                            String nextEventId) {
                        updateCalls.incrementAndGet();
                        throw new UnsatisfiedLinkError("missing symbol");
                    }
                },
                () -> true,
                () -> 1_000L,
                (msg, err) -> {},
                callbackCount::incrementAndGet);

        dispatcher.dispatchTransition(true, 1_000L);
        executor.drainImmediate();
        assertEquals(1, callbackCount.get());
        assertTrue(executor.scheduledDelaysMs.isEmpty());

        // Subsequent calls are ignored once disabled.
        dispatcher.dispatchTransition(false, 2_000L);
        dispatcher.dispatchCheckpoint(3_000L);
        executor.drainImmediate();
        assertEquals(1, updateCalls.get());
    }

    private static final class RecordingFuture implements ScheduledFuture<Object> {
        final Runnable task;
        boolean cancelled;

        RecordingFuture(Runnable task) {
            this.task = task;
        }

        @Override public long getDelay(TimeUnit unit) { return 0; }
        @Override public int compareTo(Delayed o) { return 0; }
        @Override public boolean cancel(boolean mayInterruptIfRunning) { cancelled = true; return true; }
        @Override public boolean isCancelled() { return cancelled; }
        @Override public boolean isDone() { return cancelled; }
        @Override public Object get() { return null; }
        @Override public Object get(long timeout, TimeUnit unit) { return null; }
    }

    private static final class RecordingScheduledExecutor extends AbstractExecutorService
            implements ScheduledExecutorService {
        final List<Runnable> immediate = new ArrayList<>();
        final List<Long> scheduledDelaysMs = new ArrayList<>();
        final AtomicReference<RecordingFuture> scheduled = new AtomicReference<>();
        RecordingFuture lastFuture;

        void drainImmediate() {
            while (!immediate.isEmpty()) {
                immediate.remove(0).run();
            }
        }

        void runNextScheduled() {
            RecordingFuture future = scheduled.getAndSet(null);
            if (future != null && !future.cancelled) {
                future.task.run();
            }
        }

        @Override
        public void execute(Runnable command) {
            immediate.add(command);
        }

        @Override
        public ScheduledFuture<?> schedule(Runnable command, long delay, TimeUnit unit) {
            scheduledDelaysMs.add(unit.toMillis(delay));
            RecordingFuture future = new RecordingFuture(command);
            lastFuture = future;
            scheduled.set(future);
            return future;
        }

        @Override public <V> ScheduledFuture<V> schedule(Callable<V> callable, long delay, TimeUnit unit) { throw new UnsupportedOperationException(); }
        @Override public ScheduledFuture<?> scheduleAtFixedRate(Runnable command, long initialDelay, long period, TimeUnit unit) { throw new UnsupportedOperationException(); }
        @Override public ScheduledFuture<?> scheduleWithFixedDelay(Runnable command, long initialDelay, long delay, TimeUnit unit) { throw new UnsupportedOperationException(); }
        @Override public void shutdown() {}
        @Override public List<Runnable> shutdownNow() { return Collections.emptyList(); }
        @Override public boolean isShutdown() { return false; }
        @Override public boolean isTerminated() { return false; }
        @Override public boolean awaitTermination(long timeout, TimeUnit unit) { return true; }
    }
}
