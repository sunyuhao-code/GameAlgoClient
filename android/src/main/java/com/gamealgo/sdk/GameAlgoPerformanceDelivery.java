package com.gamealgo.sdk;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.RandomAccessFile;
import java.nio.channels.FileLock;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.text.SimpleDateFormat;
import java.util.ArrayDeque;
import java.util.Arrays;
import java.util.Date;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.Properties;
import java.util.TimeZone;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.function.BooleanSupplier;
import java.util.function.LongSupplier;

/** Optional bounded admission bridge. The existing tracker owns HTTP, persistence and ACKs. */
public final class GameAlgoPerformanceDelivery implements AutoCloseable {
    public interface Tracker {
        boolean track(String type, Map<String, Object> payload) throws Exception;
    }

    public interface EventTracker {
        boolean track(GameAlgoPerformance.Event event) throws Exception;
    }

    private static final Object BUDGET_LOCK = new Object();
    private final ArrayDeque<GameAlgoPerformance.Event> queue = new ArrayDeque<>();
    private final ExecutorService worker = Executors.newSingleThreadExecutor(runnable -> {
        Thread thread = new Thread(runnable, "GameAlgoPerformanceAdmission");
        thread.setDaemon(true);
        return thread;
    });
    private final File file;
    private final File lockFile;
    private final EventTracker eventTracker;
    private final BooleanSupplier current;
    private final LongSupplier now;
    private final String session;
    private boolean closed;
    private boolean draining;
    private long accepted;
    private long dropped;

    public GameAlgoPerformanceDelivery(
            File directory,
            String scope,
            String session,
            Tracker tracker,
            BooleanSupplier isCurrentIdentity) {
        this(directory, scope, session, tracker, isCurrentIdentity, System::currentTimeMillis);
    }

    public GameAlgoPerformanceDelivery(
            File directory,
            String scope,
            String session,
            Tracker tracker,
            BooleanSupplier isCurrentIdentity,
            LongSupplier clock) {
        this(directory, scope, session, wrapTracker(tracker), isCurrentIdentity, clock);
    }

    public static GameAlgoPerformanceDelivery forEvents(
            File directory,
            String scope,
            String session,
            EventTracker eventTracker,
            BooleanSupplier isCurrentIdentity) {
        return new GameAlgoPerformanceDelivery(
                directory,
                scope,
                session,
                eventTracker,
                isCurrentIdentity,
                System::currentTimeMillis);
    }

    public static GameAlgoPerformanceDelivery forEvents(
            File directory,
            String scope,
            String session,
            EventTracker eventTracker,
            BooleanSupplier isCurrentIdentity,
            LongSupplier clock) {
        return new GameAlgoPerformanceDelivery(
                directory,
                scope,
                session,
                eventTracker,
                isCurrentIdentity,
                clock);
    }

    private GameAlgoPerformanceDelivery(
            File directory,
            String scope,
            String session,
            EventTracker eventTracker,
            BooleanSupplier isCurrentIdentity,
            LongSupplier clock) {
        if (scope == null || scope.trim().isEmpty() || scope.length() > 256
                || session == null || session.trim().isEmpty()) {
            throw new IllegalArgumentException("Invalid performance scope/session");
        }
        this.session = session;
        this.eventTracker = Objects.requireNonNull(eventTracker);
        this.current = Objects.requireNonNull(isCurrentIdentity);
        this.now = Objects.requireNonNull(clock);
        if (!directory.isDirectory() && !directory.mkdirs()) {
            throw new IllegalArgumentException("Cannot create performance budget directory");
        }
        String name = sha(scope);
        this.file = new File(directory, name + ".budget");
        this.lockFile = new File(directory, name + ".lock");
    }

    private static EventTracker wrapTracker(Tracker tracker) {
        Objects.requireNonNull(tracker);
        return event -> tracker.track(event.type, event.payload);
    }

    public synchronized GameAlgoPerformance.Admission accept(GameAlgoPerformance.Event event) {
        if (closed || !session.equals(event.sessionId)) {
            return GameAlgoPerformance.Admission.DROP;
        }
        if (queue.size() >= 64) {
            return GameAlgoPerformance.Admission.RETRY;
        }
        for (GameAlgoPerformance.Event existing : queue) {
            if (existing.id.equals(event.id)) {
                return GameAlgoPerformance.Admission.ACCEPTED;
            }
        }
        queue.add(event);
        if (!draining) {
            draining = true;
            worker.execute(this::drain);
        }
        return GameAlgoPerformance.Admission.ACCEPTED;
    }

    private void drain() {
        for (;;) {
            GameAlgoPerformance.Event event;
            synchronized (this) {
                if (closed || queue.isEmpty()) {
                    draining = false;
                    return;
                }
                event = queue.peek();
            }
            boolean ok = false;
            try {
                ok = current.getAsBoolean()
                        && reserve(event)
                        && !isClosed()
                        && current.getAsBoolean()
                        && eventTracker.track(event);
            } catch (Exception ignored) {
                // Fail closed; never bypass a broken persistent quota store.
            }
            synchronized (this) {
                if (closed) {
                    draining = false;
                    return;
                }
                queue.remove(event);
                if (ok) {
                    accepted++;
                } else {
                    dropped++;
                }
            }
        }
    }

    private boolean reserve(GameAlgoPerformance.Event event) throws Exception {
        synchronized (BUDGET_LOCK) {
            try (RandomAccessFile lock = new RandomAccessFile(lockFile, "rw");
                 FileLock ignoredLock = lock.getChannel().lock()) {
                Properties state = new Properties();
                if (file.exists()) {
                    if (file.length() > 16384) {
                        return false;
                    }
                    try (InputStream input = new FileInputStream(file)) {
                        state.load(input);
                    }
                    if (!state.containsKey("day")) {
                        return false;
                    }
                }
                SimpleDateFormat format = new SimpleDateFormat("yyyy-MM-dd", Locale.ROOT);
                format.setTimeZone(TimeZone.getTimeZone("UTC"));
                String day = format.format(new Date(now.getAsLong()));
                String oldDay = state.getProperty("day", day);
                if (oldDay.compareTo(day) > 0) {
                    return false;
                }
                if (oldDay.compareTo(day) < 0) {
                    state.clear();
                }
                state.setProperty("day", day);

                String kind = String.valueOf(event.payload.get("fault_kind"));
                boolean isError = event.type.equals("_sdk_perf_fault")
                        && (kind.equals("error") || kind.equals("unhandledrejection"));
                String type = isError
                        ? "error"
                        : event.type.equals("_sdk_perf_fault") ? "render" : event.type;
                String signature = buildSignature(event, type, kind, isError);
                String key = "key." + sha(signature);
                if (state.containsKey(key)) {
                    return false;
                }

                long minute = now.getAsLong() / 60000;
                long oldMinute = number(state, "minute");
                if (minute > oldMinute) {
                    state.setProperty("minute", Long.toString(minute));
                    state.setProperty("minuteErrors", "0");
                }
                if (isError) {
                    if (number(state, "errors") >= 20 || number(state, "minuteErrors") >= 3) {
                        return false;
                    }
                    increment(state, "errors");
                    increment(state, "minuteErrors");
                } else {
                    if (!Arrays.asList("_sdk_perf_environment", "_sdk_perf_window", "_sdk_perf_loading", "render")
                            .contains(type)) {
                        return false;
                    }
                    int cap = type.equals("_sdk_perf_window") ? 1 : 4;
                    if (number(state, "diagnostics") >= 24 || number(state, type) >= cap) {
                        return false;
                    }
                    increment(state, "diagnostics");
                    increment(state, type);
                }

                state.setProperty(key, "1");
                File tmp = new File(file.getPath() + ".tmp");
                try (FileOutputStream output = new FileOutputStream(tmp)) {
                    state.store(output, "Performance daily admission");
                    output.getFD().sync();
                }
                if (!tmp.renameTo(file)) {
                    tmp.delete();
                    throw new IOException("Cannot commit performance budget");
                }
                return true;
            }
        }
    }

    private static String buildSignature(
            GameAlgoPerformance.Event event,
            String type,
            String kind,
            boolean isError) {
        if (isError) {
            return "error:" + kind + ":" + event.payload.get("fingerprint");
        }
        if (type.equals("_sdk_perf_window")) {
            return "window";
        }
        if (type.equals("_sdk_perf_loading")) {
            return "loading:" + event.payload.get("build_id") + ":" + event.payload.get("loading_name");
        }
        if (type.equals("render")) {
            return "render:" + event.payload.get("build_id") + ":" + kind;
        }
        return "env:" + Arrays.asList(
                event.payload.get("build_id"),
                event.payload.get("render_backend"),
                event.payload.get("gl_version"),
                event.payload.get("gpu_renderer"),
                event.payload.get("antialias"),
                event.payload.get("render_resolution"));
    }

    private static long number(Properties state, String key) {
        long value = Long.parseLong(state.getProperty(key, "0"));
        if (value < 0) {
            throw new IllegalArgumentException("Corrupt performance budget");
        }
        return value;
    }

    private static void increment(Properties state, String key) {
        state.setProperty(key, Long.toString(number(state, key) + 1));
    }

    private static String sha(String value) {
        try {
            StringBuilder hex = new StringBuilder();
            byte[] digest = MessageDigest.getInstance("SHA-256")
                    .digest(value.getBytes(StandardCharsets.UTF_8));
            for (byte b : digest) {
                hex.append(String.format(Locale.ROOT, "%02x", b & 255));
            }
            return hex.toString();
        } catch (Exception error) {
            throw new IllegalStateException(error);
        }
    }

    private synchronized boolean isClosed() {
        return closed;
    }

    public synchronized int pending() {
        return queue.size();
    }

    public synchronized long acceptedByTracker() {
        return accepted;
    }

    public synchronized long dropped() {
        return dropped;
    }

    @Override
    public synchronized void close() {
        closed = true;
        dropped += queue.size();
        queue.clear();
        worker.shutdownNow();
    }
}
