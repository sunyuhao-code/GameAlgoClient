package com.gamealgo.sdk;

import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.*;
import java.util.function.DoubleSupplier;
import java.util.function.Supplier;
import java.util.function.LongSupplier;

/** Optional, thread-confined collector. No SDK client, network, storage or Android dependency. */
public final class GameAlgoPerformance implements AutoCloseable {
    public enum Admission { ACCEPTED, RETRY, DROP }
    public interface Sink { Admission accept(Event event); }
    public static final class Options {
        public boolean enabled = false, emitPartialWindows = false;
        public double sampleRate = .1, faultSampleRate = 1, targetFps = 0, firstWindowMs = 300000, windowMs = 300000;
        public Double bootStartMs = null;
        public int maxWindows = 1, maxFaults = 20, maxLoadings = 4;
        public String sessionId, buildId, monitoringId = UUID.randomUUID().toString(), scene = "unknown", frameSource = "engine", policyVersion = "local-v2", sampleKey;
        public DoubleSupplier now = () -> System.nanoTime() / 1000000.0;
        public Sink sink;
        public Supplier<Map<String,Object>> context, snapshot;
        public LongSupplier wallNow = System::currentTimeMillis;
    }
    public static final class Event {
        public final String id, type, sessionId, occurredAt;
        public final Map<String, Object> payload;
        Event(String id, String type, String sessionId, Map<String, Object> payload) {
            this(id, type, sessionId, payload, System.currentTimeMillis());
        }
        Event(String id, String type, String sessionId, Map<String, Object> payload, long wallTimeMs) {
            this.id = id;
            this.type = type;
            this.sessionId = sessionId;
            SimpleDateFormat format = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.ROOT);
            format.setTimeZone(TimeZone.getTimeZone("UTC"));
            occurredAt = format.format(new Date(wallTimeMs));
            this.payload = Collections.unmodifiableMap(new LinkedHashMap<>(payload));
        }
        public String toJson() {
            Map<String, Object> value = map("id", id, "type", type, "sessionId", sessionId, "occurredAt", occurredAt, "payload", payload);
            return json(value);
        }
    }
    private static final Set<String> PROTECTED_FIELDS = new HashSet<>(Arrays.asList(
            "schema_version", "policy_version", "monitoring_id", "sequence", "build_id",
            "sample_rate", "fault_sample_rate", "uptime_seconds", "frame_source", "scene",
            "target_fps", "fault_kind", "fingerprint", "loading_name", "measurement_scope",
            "close_reason", "platform"));
    private static final double[] BOUNDS = {1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,25,34,50,75,100,150,250,500,1000,2000,5000,Double.POSITIVE_INFINITY};
    private final String sessionId, monitoringId, buildId, frameSource, policyVersion;
    private final double sampleRate, targetFps, firstWindowMs, windowMs, startedAt;
    private final Double bootStart;
    private final int maxWindows, maxFaults, maxLoadings;
    private final DoubleSupplier now;
    private final Sink sink;
    private final boolean sampled, faultsSampled, partial;
    private final double faultSampleRate;
    private final Supplier<Map<String,Object>> context, snapshot;
    private final LongSupplier wallNow;
    private long faultMinute = -1;
    private int minuteFaults, renderFaults, losses, restores;
    private boolean mixedScenes;
    private final ArrayList<String> breadcrumbs = new ArrayList<>();
    private final long[] bins = new long[32];
    private final Set<String> pauses = new HashSet<>();
    private final List<Event> queue = new ArrayList<>();
    private final Map<String, Fault> faults = new LinkedHashMap<>();
    private final Map<String, double[]> loadings = new HashMap<>();
    private String scene;
    private double previous = Double.NaN, totalMs, maxMs;
    private long count, over50, over100, over250, gaps, invalid, errors, suppressed;
    private int sequence, windows, faultEvents, loadingEvents, pauseEpoch;
    private boolean disposed, exhausted, ready, draining, pauseLimitReached;

    public GameAlgoPerformance(Options o) {
        sessionId = required(o.sessionId); monitoringId = required(o.monitoringId); buildId = required(o.buildId);
        frameSource = "display".equals(o.frameSource) ? "display" : "engine";
        policyVersion = text(o.policyVersion, 64); scene = text(o.scene, 64); now = o.now; sink = o.sink;
        sampleRate = finite(o.sampleRate) ? Math.max(0, Math.min(1, o.sampleRate)) : 0;
        faultSampleRate = finite(o.faultSampleRate) ? Math.max(0,Math.min(1,o.faultSampleRate)) : 0;
        faultsSampled = o.enabled && hash(o.sampleKey == null ? sessionId : o.sampleKey)/4294967296.0 < faultSampleRate;
        partial=o.emitPartialWindows;context=o.context;snapshot=o.snapshot;wallNow=o.wallNow;
        targetFps = finite(o.targetFps) && o.targetFps > 0 ? o.targetFps : 0;
        sampled = o.enabled && hash(o.sampleKey == null ? sessionId : o.sampleKey) / 4294967296.0 < sampleRate;
        firstWindowMs = duration(o.firstWindowMs, 300000); windowMs = duration(o.windowMs, 300000);
        maxWindows = Math.max(1, Math.min(20, o.maxWindows)); maxFaults = Math.max(0, Math.min(20, o.maxFaults)); maxLoadings = Math.max(0, Math.min(4, o.maxLoadings));
        startedAt = now.getAsDouble(); bootStart = o.bootStartMs;
        if (sampled) emit("_sdk_perf_environment", map("platform", "android", "long_tasks_supported", false));
    }
    public boolean isActive() { return !disposed && (isMeasuring() || faultsSampled); }
    public boolean isMeasuring() { return sampled && !disposed && !exhausted; }
    public boolean faultsActive() { return faultsSampled && !disposed; }
    public boolean isCollecting() { return isMeasuring() && pauses.isEmpty() && !pauseLimitReached; }
    public boolean hasPauseLimitReached() { return pauseLimitReached; }
    public String getFrameSource() { return frameSource; }
    public boolean isBudgetExhausted() { return exhausted; }
    public List<Event> pendingEvents() { return Collections.unmodifiableList(new ArrayList<>(queue)); }
    public void settle(String id, boolean accepted) { queue.removeIf(event -> event.id.equals(id)); }

    public void frame() { frame(now.getAsDouble()); }
    public void frame(double timestampMs) {
        if (!isCollecting()) return;
        if (!finite(timestampMs) || timestampMs < 0) { invalid++; previous = Double.NaN; return; }
        double old = previous; previous = timestampMs;
        if (!finite(old)) return;
        double dt = timestampMs - old;
        if (dt <= 0) { invalid++; return; }
        count++; totalMs += dt; maxMs = Math.max(maxMs, dt);
        if (dt > 50) over50++; if (dt > 100) over100++; if (dt > 250) over250++; if (dt > 1000) gaps++;
        int lo = 0, hi = 31;
        while (lo < hi) { int mid = (lo + hi) >>> 1; if (dt <= BOUNDS[mid]) hi = mid; else lo = mid + 1; }
        bins[lo]++;
        if (totalMs >= (windows == 0 ? firstWindowMs : windowMs)) { closeWindow("interval"); transfer(); }
    }
    public void setScene(String value) { String next = text(value, 64); if (isActive() && !next.equals(scene)) { closeWindow("scene"); if(count>0)mixedScenes=true; previous=Double.NaN; scene = next; breadcrumb("scene:"+next); } }
    public void pause(String reason) {
        String key = text(reason, 64);
        if (!isActive() || pauses.contains(key)) return;
        if (pauses.size() >= 16) { pauseLimitReached = true; return; }
        if (pauses.isEmpty()) closeWindow("pause"); pauses.add(key); pauseEpoch++; previous = Double.NaN; transfer();
    }
    public void resume(String reason) { if (pauses.remove(text(reason, 64)) && pauses.isEmpty()) previous = Double.NaN; }
    public void markReady() {
        if (!sampled || disposed || ready) return; ready = true;
        boolean valid = bootStart != null && finite(bootStart) && bootStart >= 0 && bootStart <= startedAt;
        loading("startup", valid ? bootStart : startedAt, 0, valid ? "boot_to_ready" : "monitor_to_ready");
    }
    public void startLoading(String name) { String key = text(name, 64); if (sampled && !disposed && loadings.size() < 4 && !loadings.containsKey(key)) loadings.put(key, new double[]{now.getAsDouble(), pauseEpoch}); }
    public void endLoading(String name) { String key = text(name, 64); double[] start = loadings.remove(key); if (sampled && !disposed && start != null) loading(key, start[0], (int)start[1], "explicit_span"); }
    private void loading(String name, double start, int epoch, String scope) {
        double elapsed = now.getAsDouble() - start;
        if (loadingEvents >= maxLoadings || !finite(elapsed) || elapsed < 0) return;
        loadingEvents++; emit("_sdk_perf_loading", map("loading_name", name, "duration_ms", elapsed, "measurement_scope", scope, "crossed_pause", pauseEpoch != epoch));
    }
    public void reportError(String name, String message, String stack) {
        if (!faultsActive()) return; if(isCollecting())errors++;
        String n = scrub(name, 80), m = scrub(message, 300), s = scrub(stack, 1200);
        String key = Long.toHexString(hash("error|" + n + "|" + m + "|" + s));
        Fault fault = faults.get(key);
        if (fault == null) { if (faults.size() >= 20) { suppressed++; return; } fault = new Fault(key, n, m, s); faults.put(key, fault); }
        fault.count++; fault.pending++;
        if (fault.count == 1) emitFault(fault); transfer();
    }
    private void emitFault(Fault f) {
        if (f.pending == 0) return;
        long minute=wallNow.getAsLong()/60000;if(minute!=faultMinute){faultMinute=minute;minuteFaults=0;}if(minuteFaults>=3)return;
        if (faultEvents >= maxFaults) { suppressed += f.pending; f.pending = 0; return; }
        faultEvents++; minuteFaults++; emit("_sdk_perf_fault", map("breadcrumbs",String.join(" | ",breadcrumbs),"fault_kind", "error", "fingerprint", f.key, "error_name", f.name, "error_message", f.message, "error_stack", f.stack, "count_delta", f.pending)); f.pending = 0;
    }
    public void flush() { closeWindow("manual"); transfer(); }
    @Override public void close() { if (disposed) return; closeWindow("dispose"); disposed = true; pauses.clear(); faults.clear(); loadings.clear(); transfer(); }
    private void closeWindow(String reason) {
        if (!isActive()) return;
        for (Fault f : faults.values()) emitFault(f);
        if(!isMeasuring())return;
        if(!"interval".equals(reason)&&!partial){if(!"manual".equals(reason))previous=Double.NaN;return;}
        if (count > 0 || errors > 0 || suppressed > 0) {
            windows++; exhausted = windows >= maxWindows;
            Map<String, Object> p = map("window_seq", windows, "observed_ms", totalMs, "interval_count", count, "interval_sum_ms", totalMs,
                "interval_max_ms", maxMs, "fps_mean", totalMs > 0 && finite(1000*count/totalMs) ? 1000 * count / totalMs : null,
                "over_50ms_count", over50, "over_100ms_count", over100, "over_250ms_count", over250,
                "unclassified_large_gap_count", gaps, "invalid_interval_count", invalid, "histogram_version", 1,
                "close_reason", exhausted ? "budget_exhausted" : reason, "partial", !"interval".equals(reason), "mixed_scenes", mixedScenes,
                "runtime_error_count", errors, "suppressed_fault_count", suppressed, "runtime_errors_available", false,
                "long_tasks_available", false, "long_task_count", 0, "long_task_sum_ms", 0, "long_task_max_ms", 0, "unattributed_long_task_count", 0);
            for (int i = 0; i < bins.length; i++) p.put(String.format(Locale.ROOT, "hist_%02d", i), bins[i]);
            emit("_sdk_perf_window", p);
        }
        if (exhausted || !("interval".equals(reason) || "manual".equals(reason))) previous = Double.NaN;
        mixedScenes=false; Arrays.fill(bins, 0); count = over50 = over100 = over250 = gaps = invalid = errors = suppressed = 0; totalMs = maxMs = 0;
    }
    private void transfer() {
        if (sink == null || draining) return; draining = true;
        try { for (int i = 0; i < 32 && !queue.isEmpty(); i++) { Event event = queue.get(0); Admission result = sink.accept(event); if (result == null || result == Admission.RETRY) break; settle(event.id, result == Admission.ACCEPTED); } }
        catch (RuntimeException ignored) { /* optional sink cannot break gameplay */ }
        finally { draining = false; }
    }
    private void emit(String type, Map<String, Object> fields) {
        int seq = ++sequence;
        Map<String,Object> extra=new LinkedHashMap<>();
        addContext(extra,snapshot,"");addContext(extra,context,"ctx_");extra.putAll(fields);fields=extra;
        fields.putAll(map("schema_version", 1, "policy_version", policyVersion, "monitoring_id", monitoringId, "sequence", seq,
            "build_id", buildId, "sample_rate", "_sdk_perf_fault".equals(type)?faultSampleRate:sampleRate, "fault_sample_rate",faultSampleRate,"uptime_seconds",Math.max(0,Math.floor((now.getAsDouble()-startedAt)/1000)), "frame_source", frameSource, "scene", scene, "target_fps", targetFps > 0 ? targetFps : null));
        long wallTimeMs = wallNow.getAsLong();
        Event event = new Event(monitoringId + ":" + seq, type, sessionId, fields, wallTimeMs);
        List<String> truncatableKeys = new ArrayList<>(Arrays.asList("error_stack", "breadcrumbs", "error_message"));
        for (String key : fields.keySet()) {
            if (!PROTECTED_FIELDS.contains(key) && !truncatableKeys.contains(key)) {
                truncatableKeys.add(key);
            }
        }
        for (String key : truncatableKeys) {
            while (event.toJson().getBytes(StandardCharsets.UTF_8).length > 4096
                    && fields.get(key) instanceof String
                    && !((String) fields.get(key)).isEmpty()) {
                fields.put(key, text((String) fields.get(key), ((String) fields.get(key)).length() / 2));
                event = new Event(event.id, type, sessionId, fields, wallTimeMs);
            }
        }
        if (event.toJson().getBytes(StandardCharsets.UTF_8).length > 4096) return;
        if (queue.size() == 32) queue.remove(0); queue.add(event);
    }
    public void breadcrumb(String label){if(!isActive())return;breadcrumbs.add(scrub(label,64));if(breadcrumbs.size()>8)breadcrumbs.remove(0);}
    public void reportRenderFault(String kind,double elapsedMs){
        if(!faultsActive()||!Arrays.asList("webgl_context_lost","webgl_context_restored","renderer_ready","restore_timeout","restore_failed").contains(kind))return;
        if(kind.equals("webgl_context_lost"))losses++;if(kind.equals("webgl_context_restored"))restores++;
        if(renderFaults>=4){suppressed++;return;}renderFaults++;
        emit("_sdk_perf_fault",map("fault_kind",kind,"duration_ms",finite(elapsedMs)&&elapsedMs>=0?elapsedMs:null,"count_delta",1,"context_loss_count",losses,"context_restore_count",restores));transfer();
    }
    private static void addContext(Map<String,Object> out,Supplier<Map<String,Object>> provider,String prefix){
        if(provider==null)return;try{int n=0;for(Map.Entry<String,Object> e:provider.get().entrySet()){
            if(n++>=16)break;if(!e.getKey().matches("[a-z][a-z0-9_]{0,39}"))continue;Object v=e.getValue();
            if(v instanceof String)v=scrub((String)v,160);else if(!(v==null||v instanceof Boolean||v instanceof Number&&finite(((Number)v).doubleValue())))continue;
            out.put(prefix+e.getKey(),v);
        }}catch(RuntimeException ignored){}
    }
    public static long hash(String text) { long h = 2166136261L; for (int i = 0; i < text.length(); i++) h = ((h ^ text.charAt(i)) * 16777619L) & 0xffffffffL; return h; }
    private static boolean finite(double n) { return !Double.isNaN(n) && !Double.isInfinite(n); }
    private static double duration(double n, double fallback) { return finite(n) ? Math.max(1, Math.min(300000, n)) : fallback; }
    private static String text(String s, int size) { return s == null ? "" : s.substring(0, Math.min(size, s.length())); }
    private static String required(String s) { if (s == null || s.trim().isEmpty() || s.length() > 128) throw new IllegalArgumentException("Performance IDs must contain 1–128 characters"); return s; }
    private static String scrub(String s, int size) {
        String clean = text(s, 4096).replaceAll("(?i)(https?://[^\\s?#)]+)[?#][^\\s)]*", "$1")
            .replaceAll("(?i)\\bga_(live|test|admin|org|setup|game)_[a-z0-9_-]+", "[redacted]")
            .replaceAll("(?i)\\bBearer\\s+[^\\s,;]+", "Bearer [redacted]");
        return text(clean, size);
    }
    private static Map<String, Object> map(Object... pairs) { Map<String, Object> m = new LinkedHashMap<>(); for (int i = 0; i < pairs.length; i += 2) m.put((String)pairs[i], pairs[i+1]); return m; }
    private static String json(Object value) {
        if (value == null) return "null";
        if (value instanceof Number || value instanceof Boolean) return value.toString();
        if (value instanceof Map) { StringBuilder s = new StringBuilder("{"); for (Map.Entry<?, ?> entry : ((Map<?, ?>)value).entrySet()) { if (s.length() > 1) s.append(','); s.append(json(entry.getKey())).append(':').append(json(entry.getValue())); } return s.append('}').toString(); }
        StringBuilder s = new StringBuilder("\"");
        for (char c : value.toString().toCharArray()) { if (c == '"' || c == '\\') s.append('\\').append(c); else if (c < 32 || Character.isSurrogate(c)) s.append(String.format(Locale.ROOT, "\\u%04x", (int)c)); else s.append(c); }
        return s.append('"').toString();
    }
    private static final class Fault { final String key, name, message, stack; long count, pending; Fault(String k, String n, String m, String s) { key=k; name=n; message=m; stack=s; } }
}
