using System;
using System.Collections.Generic;
using System.Collections.ObjectModel;
using System.Diagnostics;
using System.Globalization;
using System.Text;
using System.Text.RegularExpressions;

namespace GamePropel
{
    /// <summary>Optional thread-confined collector. No Unity, SDK client, transport or storage dependency.</summary>
    public sealed class GamePropelPerformance : IDisposable
    {
        public enum Admission { Accepted, Retry, Drop }
        public sealed class Options
        {
            public bool Enabled, EmitPartialWindows;
            public double SampleRate = .1, FaultSampleRate=1, TargetFps, FirstWindowMs = 300000, WindowMs = 300000;
            public double? BootStartMs;
            public int MaxWindows = 1, MaxFaults = 20, MaxLoadings = 4;
            public string SessionId, BuildId, MonitoringId = Guid.NewGuid().ToString(), Scene = "unknown", FrameSource = "engine", PolicyVersion = "local-v2", SampleKey;
            public Func<double> Now = () => Stopwatch.GetTimestamp() * 1000.0 / Stopwatch.Frequency;
            public Func<Event, Admission> Sink;
            public Func<IDictionary<string,object>> Context, Snapshot;
            public Func<double> WallNow=()=>DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        }
        public sealed class Event
        {
            public readonly string Id, Type, SessionId, OccurredAt;
            public readonly IReadOnlyDictionary<string, object> Payload;
            internal Event(string id, string type, string session, Dictionary<string, object> payload)
                : this(id, type, session, payload, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds())
            {
            }
            internal Event(string id, string type, string session, Dictionary<string, object> payload, double wallTimeMs)
            {
                Id = id;
                Type = type;
                SessionId = session;
                OccurredAt = DateTimeOffset.FromUnixTimeMilliseconds((long)wallTimeMs).UtcDateTime
                    .ToString("yyyy-MM-ddTHH:mm:ss.fffZ", CultureInfo.InvariantCulture);
                Payload = new ReadOnlyDictionary<string, object>(new Dictionary<string, object>(payload));
            }
            public string ToJson() => Json(Map("id", Id, "type", Type, "sessionId", SessionId, "occurredAt", OccurredAt, "payload", Payload));
        }
        private static readonly HashSet<string> ProtectedFields = new HashSet<string>
        {
            "schema_version", "policy_version", "monitoring_id", "sequence", "build_id",
            "sample_rate", "fault_sample_rate", "uptime_seconds", "frame_source", "scene",
            "target_fps", "fault_kind", "fingerprint", "loading_name", "measurement_scope",
            "close_reason", "platform"
        };
        private static readonly double[] Bounds = {1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,25,34,50,75,100,150,250,500,1000,2000,5000,double.PositiveInfinity};
        private readonly Options o;
        private readonly bool sampled, faultsSampled;
        private bool mixedScenes;private int minuteFaults,renderFaults,losses,restores;private double faultMinute=-1;private readonly List<string> breadcrumbs=new List<string>();
        private readonly double startedAt;
        private readonly long[] bins = new long[32];
        private readonly HashSet<string> pauses = new HashSet<string>();
        private readonly List<Event> queue = new List<Event>();
        private readonly Dictionary<string, Fault> faults = new Dictionary<string, Fault>();
        private readonly List<string> faultOrder = new List<string>();
        private readonly Dictionary<string, double[]> loadings = new Dictionary<string, double[]>();
        private string scene;
        private double previous = double.NaN, totalMs, maxMs;
        private long count, over50, over100, over250, gaps, invalid, errors, suppressed;
        private int sequence, windows, faultEvents, loadingEvents, pauseEpoch;
        private bool disposed, exhausted, ready, draining, runtimeErrorsAvailable, pauseLimitReached;

        public GamePropelPerformance(Options input)
        {
            if (input == null) throw new ArgumentNullException(nameof(input));
            o = new Options {
                SessionId = Required(input.SessionId), MonitoringId = Required(input.MonitoringId), BuildId = Required(input.BuildId),
                SampleRate = Finite(input.SampleRate) ? Math.Max(0, Math.Min(1, input.SampleRate)) : 0,
                FaultSampleRate=Finite(input.FaultSampleRate)?Math.Max(0,Math.Min(1,input.FaultSampleRate)):0, EmitPartialWindows=input.EmitPartialWindows, Context=input.Context,Snapshot=input.Snapshot,WallNow=input.WallNow,
                TargetFps = Finite(input.TargetFps) && input.TargetFps > 0 ? input.TargetFps : 0,
                FrameSource = input.FrameSource == "display" ? "display" : "engine", PolicyVersion = Text(input.PolicyVersion, 64),
                FirstWindowMs = Duration(input.FirstWindowMs, 300000), WindowMs = Duration(input.WindowMs, 300000),
                MaxWindows = Math.Max(1, Math.Min(20, input.MaxWindows)), MaxFaults = Math.Max(0, Math.Min(20, input.MaxFaults)), MaxLoadings = Math.Max(0, Math.Min(4, input.MaxLoadings)),
                Now = input.Now, Sink = input.Sink, BootStartMs = input.BootStartMs
            };
            scene = Text(input.Scene, 64); startedAt = o.Now();
            sampled = input.Enabled && Hash(input.SampleKey ?? o.SessionId) / 4294967296.0 < o.SampleRate;
            faultsSampled=input.Enabled && Hash(input.SampleKey??o.SessionId)/4294967296.0<o.FaultSampleRate;
            if (sampled) Emit("_sdk_perf_environment", Map("platform", "unity", "long_tasks_supported", false));
        }
        public bool IsActive => !disposed && (IsMeasuring||faultsSampled);
        public bool IsMeasuring => sampled && !disposed && !exhausted;
        public bool FaultsActive => faultsSampled && !disposed;
        public bool IsCollecting => IsMeasuring && pauses.Count == 0 && !pauseLimitReached;
        public bool PauseLimitReached => pauseLimitReached;
        public bool BudgetExhausted => exhausted;
        public string FrameSource => o.FrameSource;
        public void SetErrorObservation(bool available) { runtimeErrorsAvailable = available; }
        public IReadOnlyList<Event> PendingEvents() => queue.ToArray();
        public void Settle(string id, bool accepted) { queue.RemoveAll(e => e.Id == id); }
        public void Frame() { Frame(o.Now()); }
        public void Frame(double timestamp)
        {
            if (!IsCollecting) return;
            if (!Finite(timestamp) || timestamp < 0) { invalid++; previous = double.NaN; return; }
            double old = previous; previous = timestamp;
            if (!Finite(old)) return;
            double dt = timestamp - old;
            if (dt <= 0) { invalid++; return; }
            count++; totalMs += dt; maxMs = Math.Max(maxMs, dt);
            if (dt > 50) over50++; if (dt > 100) over100++; if (dt > 250) over250++; if (dt > 1000) gaps++;
            int low = 0, high = 31;
            while (low < high) { int mid = (low + high) / 2; if (dt <= Bounds[mid]) high = mid; else low = mid + 1; }
            bins[low]++;
            if (totalMs >= (windows == 0 ? o.FirstWindowMs : o.WindowMs)) { CloseWindow("interval"); Transfer(); }
        }
        public void SetScene(string value) { string next = Text(value, 64); if (IsActive && scene != next) { CloseWindow("scene");if(count>0)mixedScenes=true;previous=double.NaN;scene = next;Breadcrumb("scene:"+next); } }
        public void Pause(string reason)
        {
            string key = Text(reason, 64);
            if (!IsActive || pauses.Contains(key)) return;
            if (pauses.Count >= 16) { pauseLimitReached = true; return; }
            if (pauses.Count == 0) CloseWindow("pause"); pauses.Add(key); pauseEpoch++; previous = double.NaN; Transfer();
        }
        public void Resume(string reason) { if (pauses.Remove(Text(reason, 64)) && pauses.Count == 0) previous = double.NaN; }
        public void MarkReady()
        {
            if (!sampled || disposed || ready) return; ready = true;
            bool valid = o.BootStartMs.HasValue && Finite(o.BootStartMs.Value) && o.BootStartMs >= 0 && o.BootStartMs <= startedAt;
            Loading("startup", valid ? o.BootStartMs.Value : startedAt, 0, valid ? "boot_to_ready" : "monitor_to_ready");
        }
        public void StartLoading(string name) { string key = Text(name, 64); if (sampled && !disposed && loadings.Count < 4 && !loadings.ContainsKey(key)) loadings[key] = new[] { o.Now(), pauseEpoch }; }
        public void EndLoading(string name) { string key = Text(name, 64); if (!loadings.TryGetValue(key, out var value)) return; loadings.Remove(key); if (sampled && !disposed) Loading(key, value[0], (int)value[1], "explicit_span"); }
        private void Loading(string name, double start, int epoch, string scope)
        {
            double elapsed = o.Now() - start;
            if (loadingEvents >= o.MaxLoadings || !Finite(elapsed) || elapsed < 0) return;
            loadingEvents++; Emit("_sdk_perf_loading", Map("loading_name", name, "duration_ms", elapsed, "measurement_scope", scope, "crossed_pause", pauseEpoch != epoch));
        }
        public void ReportError(string name, string message, string stack = "")
        {
            if(!FaultsActive)return;if(IsCollecting)errors++;
            string n = Scrub(name, 80), m = Scrub(message, 300), s = Scrub(stack, 1200), key = Hash("error|" + n + "|" + m + "|" + s).ToString("x", CultureInfo.InvariantCulture);
            if (!faults.TryGetValue(key, out var fault)) {
                if (faults.Count >= 20) { suppressed++; return; }
                fault = new Fault { Key = key, Name = n, Message = m, Stack = s }; faults[key] = fault; faultOrder.Add(key);
            }
            fault.Count++; fault.Pending++; if (fault.Count == 1) EmitFault(fault);
        }
        private void EmitFault(Fault f)
        {
            if (f.Pending == 0) return;double minute=Math.Floor(o.WallNow()/60000);if(minute!=faultMinute){faultMinute=minute;minuteFaults=0;}if(minuteFaults>=3)return;
            if (faultEvents >= o.MaxFaults) { suppressed += f.Pending; f.Pending = 0; return; }
            faultEvents++;minuteFaults++; Emit("_sdk_perf_fault", Map("breadcrumbs",string.Join(" | ",breadcrumbs),"fault_kind", "error", "fingerprint", f.Key, "error_name", f.Name, "error_message", f.Message, "error_stack", f.Stack, "count_delta", f.Pending)); f.Pending = 0;
        }
        public void Flush() { CloseWindow("manual"); Transfer(); }
        public void Dispose() { if (disposed) return; CloseWindow("dispose"); disposed = true; pauses.Clear(); faults.Clear(); faultOrder.Clear(); loadings.Clear(); Transfer(); }
        private void CloseWindow(string reason)
        {
            if (!IsActive) return;
            foreach (var key in faultOrder) EmitFault(faults[key]);
            if(!IsMeasuring)return;
            if(reason!="interval"&&!o.EmitPartialWindows){if(reason!="manual")previous=double.NaN;return;}
            if (count > 0 || errors > 0 || suppressed > 0) {
                windows++; exhausted = windows >= o.MaxWindows;
                var p = Map("window_seq", windows, "observed_ms", totalMs, "interval_count", count, "interval_sum_ms", totalMs, "interval_max_ms", maxMs,
                    "fps_mean", totalMs > 0 && Finite(1000*count/totalMs) ? (object)(1000 * count / totalMs) : null, "over_50ms_count", over50, "over_100ms_count", over100, "over_250ms_count", over250,
                    "unclassified_large_gap_count", gaps, "invalid_interval_count", invalid, "histogram_version", 1, "close_reason", exhausted ? "budget_exhausted" : reason,
                    "partial", reason != "interval","mixed_scenes",mixedScenes, "runtime_error_count", errors, "suppressed_fault_count", suppressed, "runtime_errors_available", runtimeErrorsAvailable,
                    "long_tasks_available", false, "long_task_count", 0, "long_task_sum_ms", 0, "long_task_max_ms", 0, "unattributed_long_task_count", 0);
                for (int i = 0; i < bins.Length; i++) p["hist_" + i.ToString("D2", CultureInfo.InvariantCulture)] = bins[i];
                Emit("_sdk_perf_window", p);
            }
            if (exhausted || (reason != "interval" && reason != "manual")) previous = double.NaN;
            mixedScenes=false; Array.Clear(bins, 0, bins.Length); count = over50 = over100 = over250 = gaps = invalid = errors = suppressed = 0; totalMs = maxMs = 0;
        }
        private void Transfer()
        {
            if (o.Sink == null || draining) return; draining = true;
            try { for (int i = 0; i < 32 && queue.Count > 0; i++) { var e = queue[0]; var result = o.Sink(e); if (result == Admission.Retry) break; Settle(e.Id, result == Admission.Accepted); } }
            catch (Exception) { /* optional sink cannot break gameplay */ }
            finally { draining = false; }
        }
        private void Emit(string type, Dictionary<string, object> fields)
        {
            int seq = ++sequence;
            var extra=new Dictionary<string,object>();AddContext(extra,o.Snapshot,"");AddContext(extra,o.Context,"ctx_");foreach(var pair in fields)extra[pair.Key]=pair.Value;fields=extra;
            foreach (var pair in Map("schema_version", 1, "policy_version", o.PolicyVersion, "monitoring_id", o.MonitoringId, "sequence", seq, "build_id", o.BuildId,
                "sample_rate",type=="_sdk_perf_fault"?o.FaultSampleRate:o.SampleRate,"fault_sample_rate",o.FaultSampleRate,"uptime_seconds",Math.Max(0,Math.Floor((o.Now()-startedAt)/1000)), "frame_source", o.FrameSource, "scene", scene, "target_fps", o.TargetFps > 0 ? (object)o.TargetFps : null)) fields[pair.Key] = pair.Value;
            double wallTimeMs = o.WallNow();
            var e = new Event(o.MonitoringId + ":" + seq, type, o.SessionId, fields, wallTimeMs);
            var truncatableKeys = new List<string> { "error_stack", "breadcrumbs", "error_message" };
            foreach (string key in fields.Keys)
            {
                if (!ProtectedFields.Contains(key) && !truncatableKeys.Contains(key))
                {
                    truncatableKeys.Add(key);
                }
            }
            foreach (string key in truncatableKeys)
            {
                while (Encoding.UTF8.GetByteCount(e.ToJson()) > 4096 && fields.TryGetValue(key, out var value) && value is string s && s.Length > 0)
                {
                    fields[key] = Text(s, s.Length / 2);
                    e = new Event(e.Id, type, o.SessionId, fields, wallTimeMs);
                }
            }
            if (Encoding.UTF8.GetByteCount(e.ToJson()) > 4096) return;
            if (queue.Count == 32) queue.RemoveAt(0); queue.Add(e);
        }
        public void Breadcrumb(string label){if(!IsActive)return;breadcrumbs.Add(Scrub(label,64));if(breadcrumbs.Count>8)breadcrumbs.RemoveAt(0);}
        public void ReportRenderFault(string kind,double elapsedMs=double.NaN){
            if(!FaultsActive||Array.IndexOf(new[]{"webgl_context_lost","webgl_context_restored","renderer_ready","restore_timeout","restore_failed"},kind)<0)return;
            if(kind=="webgl_context_lost")losses++;if(kind=="webgl_context_restored")restores++;if(renderFaults>=4){suppressed++;return;}renderFaults++;
            Emit("_sdk_perf_fault",Map("fault_kind",kind,"duration_ms",Finite(elapsedMs)&&elapsedMs>=0?(object)elapsedMs:null,"count_delta",1,"context_loss_count",losses,"context_restore_count",restores));Transfer();
        }
        private static void AddContext(Dictionary<string,object> output,Func<IDictionary<string,object>> provider,string prefix){
            if(provider==null)return;try{int n=0;foreach(var e in provider()){
                if(n++>=16)break;if(!Regex.IsMatch(e.Key,"^[a-z][a-z0-9_]{0,39}$"))continue;object v=e.Value;
                if(v is string)v=Scrub((string)v,160);else if(!(v==null||v is bool||v is int||v is long||v is double&&Finite((double)v)||v is float&&Finite((float)v)))continue;
                output[prefix+e.Key]=v;
            }}catch{}
        }
        public static uint Hash(string value) { uint h = 2166136261; foreach (char c in value) h = unchecked((h ^ c) * 16777619); return h; }
        private static bool Finite(double n) => !double.IsNaN(n) && !double.IsInfinity(n);
        private static double Duration(double n, double fallback) => Finite(n) ? Math.Max(1, Math.Min(300000, n)) : fallback;
        private static string Text(string s, int limit) => s == null ? "" : s.Substring(0, Math.Min(s.Length, limit));
        private static string Required(string s) { if (string.IsNullOrWhiteSpace(s) || s.Length > 128) throw new ArgumentException("Performance IDs must contain 1–128 characters"); return s; }
        private static string Scrub(string value, int size)
        {
            string clean = Regex.Replace(Text(value, 4096), @"(?i)(https?://[^\s?#)]+)[?#][^\s)]*", "$1");
            clean = Regex.Replace(clean, @"(?i)\bga_(live|test|admin|org|setup|game)_[a-z0-9_-]+", "[redacted]");
            return Text(Regex.Replace(clean, @"(?i)\bBearer\s+[^\s,;]+", "Bearer [redacted]"), size);
        }
        private static Dictionary<string, object> Map(params object[] pairs) { var m = new Dictionary<string, object>(); for (int i = 0; i < pairs.Length; i += 2) m[(string)pairs[i]] = pairs[i+1]; return m; }
        private static string Json(object value)
        {
            if (value == null) return "null";
            if (value is bool b) return b ? "true" : "false";
            if (value is double d) return d.ToString("R", CultureInfo.InvariantCulture);
            if (value is IFormattable number) return number.ToString(null, CultureInfo.InvariantCulture);
            var s = new StringBuilder();
            if (value is IEnumerable<KeyValuePair<string, object>> map) {
                s.Append('{'); foreach (var pair in map) { if (s.Length > 1) s.Append(','); s.Append(Json(pair.Key)).Append(':').Append(Json(pair.Value)); } return s.Append('}').ToString();
            }
            s.Append('"'); foreach (char c in value.ToString()) {
                if (c == '"' || c == '\\') s.Append('\\').Append(c);
                else if (c < 32 || char.IsSurrogate(c)) s.Append("\\u").Append(((int)c).ToString("x4", CultureInfo.InvariantCulture)); else s.Append(c);
            }
            return s.Append('"').ToString();
        }
        private sealed class Fault { internal string Key, Name, Message, Stack; internal long Count, Pending; }
    }
}
