using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Security.Cryptography;
using System.Text;
using System.Threading.Tasks;

namespace GamePropel
{
    /// <summary>Call Accept/Tick/Dispose on the owning thread. The original SDK owns event delivery.</summary>
    public sealed class GamePropelPerformanceDelivery : IDisposable
    {
        private static readonly object BudgetLock = new object();

        private readonly List<GamePropelPerformance.Event> queue = new List<GamePropelPerformance.Event>();
        private readonly Func<GamePropelPerformance.Event, Task<bool>> track;
        private readonly Func<bool> current;
        private readonly Func<double> now;
        private readonly string session;
        private readonly string file;
        private bool busy;
        private bool closed;

        public int AcceptedByTracker { get; private set; }
        public int Dropped { get; private set; }
        public int Pending => queue.Count;

        private sealed class Budget
        {
            public string Day;
            public int Diagnostics;
            public int Errors;
            public long Minute;
            public int MinuteErrors;
            public Dictionary<string, int> Types = new Dictionary<string, int>();
            public HashSet<string> Keys = new HashSet<string>();
        }

        public GamePropelPerformanceDelivery(
            string directory,
            string scope,
            string sessionId,
            Func<GamePropelPerformance.Event, Task<bool>> track,
            Func<bool> isCurrentIdentity,
            Func<double> now = null)
        {
            if (string.IsNullOrWhiteSpace(scope) || scope.Length > 256 || string.IsNullOrWhiteSpace(sessionId))
            {
                throw new ArgumentException("Invalid performance identity");
            }
            Directory.CreateDirectory(directory);
            this.file = Path.Combine(directory, Sha(scope) + ".budget");
            this.session = sessionId;
            this.track = track ?? throw new ArgumentNullException(nameof(track));
            this.current = isCurrentIdentity ?? throw new ArgumentNullException(nameof(isCurrentIdentity));
            this.now = now ?? (() => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
        }

        public GamePropelPerformance.Admission Accept(GamePropelPerformance.Event e)
        {
            if (closed || e.SessionId != session)
            {
                return GamePropelPerformance.Admission.Drop;
            }
            if (queue.Exists(x => x.Id == e.Id))
            {
                return GamePropelPerformance.Admission.Accepted;
            }
            if (queue.Count >= 64)
            {
                return GamePropelPerformance.Admission.Retry;
            }
            queue.Add(e);
            return GamePropelPerformance.Admission.Accepted;
        }

        public void Tick()
        {
            _ = FlushAsync();
        }

        public async Task FlushAsync()
        {
            if (closed || busy)
            {
                return;
            }
            busy = true;
            try
            {
                for (int i = 0; i < 16 && !closed && queue.Count > 0; i++)
                {
                    var e = queue[0];
                    bool ok = false;
                    try
                    {
                        if (current() && await Task.Run(() => Reserve(e)) && !closed && current())
                        {
                            ok = await track(e);
                        }
                    }
                    catch
                    {
                        // Fail closed; never bypass a broken persistent quota store.
                    }
                    if (closed)
                    {
                        return;
                    }
                    queue.Remove(e);
                    if (ok)
                    {
                        AcceptedByTracker++;
                    }
                    else
                    {
                        Dropped++;
                    }
                }
            }
            finally
            {
                busy = false;
            }
        }

        private bool Reserve(GamePropelPerformance.Event e)
        {
            lock (BudgetLock)
            {
                using (var guard = new FileStream(file + ".lock", FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None))
                {
                    string day = DateTimeOffset.FromUnixTimeMilliseconds((long)now()).UtcDateTime.ToString("yyyy-MM-dd");
                    var state = new Budget { Day = day };
                    if (File.Exists(file))
                    {
                        if (new FileInfo(file).Length > 16384)
                        {
                            return false;
                        }
                        using (var reader = new BinaryReader(File.OpenRead(file)))
                        {
                            if (reader.ReadInt32() != 1)
                            {
                                return false;
                            }
                            state.Day = reader.ReadString();
                            state.Diagnostics = reader.ReadInt32();
                            state.Errors = reader.ReadInt32();
                            state.Minute = reader.ReadInt64();
                            state.MinuteErrors = reader.ReadInt32();
                            int typeCount = reader.ReadInt32();
                            if (typeCount < 0 || typeCount > 8)
                            {
                                return false;
                            }
                            for (int i = 0; i < typeCount; i++)
                            {
                                state.Types.Add(reader.ReadString(), reader.ReadInt32());
                            }
                            int keyCount = reader.ReadInt32();
                            if (keyCount < 0 || keyCount > 64)
                            {
                                return false;
                            }
                            for (int i = 0; i < keyCount; i++)
                            {
                                state.Keys.Add(reader.ReadString());
                            }
                        }
                    }

                    if (string.CompareOrdinal(state.Day, day) > 0)
                    {
                        return false;
                    }
                    if (string.CompareOrdinal(state.Day, day) < 0)
                    {
                        state = new Budget { Day = day };
                    }
                    if (state.Diagnostics < 0 || state.Errors < 0 || state.MinuteErrors < 0)
                    {
                        return false;
                    }

                    Func<string, string> value = key => e.Payload.TryGetValue(key, out var raw)
                        ? Convert.ToString(raw, CultureInfo.InvariantCulture)
                        : "";
                    string kind = value("fault_kind");
                    bool isError = e.Type == "_sdk_perf_fault" && (kind == "error" || kind == "unhandledrejection");
                    string type = isError ? "error" : e.Type == "_sdk_perf_fault" ? "render" : e.Type;
                    string signature = isError
                        ? "error:" + kind + ":" + value("fingerprint")
                        : type == "_sdk_perf_window"
                            ? "window"
                            : type == "_sdk_perf_loading"
                                ? "loading:" + value("build_id") + ":" + value("loading_name")
                                : type == "render"
                                    ? "render:" + value("build_id") + ":" + kind
                                    : "env:" + value("build_id") + "|" + value("render_backend") + "|"
                                      + value("gl_version") + "|" + value("gpu_renderer") + "|"
                                      + value("antialias") + "|" + value("render_resolution");

                    string keyHash = Sha(signature);
                    if (state.Keys.Contains(keyHash))
                    {
                        return false;
                    }

                    long minute = (long)(now() / 60000);
                    if (minute > state.Minute)
                    {
                        state.Minute = minute;
                        state.MinuteErrors = 0;
                    }

                    if (isError)
                    {
                        if (state.Errors >= 20 || state.MinuteErrors >= 3)
                        {
                            return false;
                        }
                        state.Errors++;
                        state.MinuteErrors++;
                    }
                    else
                    {
                        if (Array.IndexOf(new[] { "_sdk_perf_environment", "_sdk_perf_window", "_sdk_perf_loading", "render" }, type) < 0)
                        {
                            return false;
                        }
                        int used = state.Types.TryGetValue(type, out var count) ? count : 0;
                        int cap = type == "_sdk_perf_window" ? 1 : 4;
                        if (used < 0 || state.Diagnostics >= 24 || used >= cap)
                        {
                            return false;
                        }
                        state.Diagnostics++;
                        state.Types[type] = used + 1;
                    }

                    state.Keys.Add(keyHash);
                    string tmp = file + ".tmp";
                    using (var stream = new FileStream(tmp, FileMode.Create, FileAccess.Write, FileShare.None))
                    {
                        using (var writer = new BinaryWriter(stream, Encoding.UTF8, true))
                        {
                            writer.Write(1);
                            writer.Write(state.Day);
                            writer.Write(state.Diagnostics);
                            writer.Write(state.Errors);
                            writer.Write(state.Minute);
                            writer.Write(state.MinuteErrors);
                            writer.Write(state.Types.Count);
                            foreach (var pair in state.Types)
                            {
                                writer.Write(pair.Key);
                                writer.Write(pair.Value);
                            }
                            writer.Write(state.Keys.Count);
                            foreach (var key in state.Keys)
                            {
                                writer.Write(key);
                            }
                        }
                        stream.Flush(true);
                    }
                    if (File.Exists(file))
                    {
                        File.Replace(tmp, file, null);
                    }
                    else
                    {
                        File.Move(tmp, file);
                    }
                    return true;
                }
            }
        }

        private static string Sha(string value)
        {
            using (var sha = SHA256.Create())
            {
                var hex = new StringBuilder();
                foreach (byte b in sha.ComputeHash(Encoding.UTF8.GetBytes(value)))
                {
                    hex.Append(b.ToString("x2"));
                }
                return hex.ToString();
            }
        }

        public void Dispose()
        {
            closed = true;
            Dropped += queue.Count;
            queue.Clear();
        }
    }
}
