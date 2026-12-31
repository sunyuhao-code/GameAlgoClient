using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using GamePropel;

internal static class ManagedTests
{
    private static int assertions;
    private static void Check(bool value, string message) { assertions++; if (!value) throw new Exception(message); }
    private sealed class LiveOpsTransport : System.Net.Http.HttpMessageHandler
    {
        internal readonly List<string> Routes = new List<string>();
        protected override async Task<System.Net.Http.HttpResponseMessage> SendAsync(
            System.Net.Http.HttpRequestMessage request, CancellationToken cancellationToken)
        {
            var uri = request.RequestUri.AbsoluteUri;
            Check(uri.StartsWith("https://offline-test.invalid/prefix/v1/liveops/"), "Live Ops origin");
            Routes.Add(uri.Substring(uri.IndexOf("/liveops/") + 9));
            Check(request.Headers.GetValues("X-GameAlgo-Key").Single() == "ga_live_offline_test", "game key");
            Check(request.Headers.Contains("X-GameAlgo-Cloud-Token") == (Routes.Count != 1 && Routes.Count != 8), "token scope");
            if (request.Content != null)
            {
                var body = await request.Content.ReadAsStringAsync();
                Check(!body.Contains("session"), "no session in body");
                if (Routes.Count == 4) Check(body == "{}", "claim object");
            }
            return new System.Net.Http.HttpResponseMessage(Routes.Count == 9 ? System.Net.HttpStatusCode.Conflict : System.Net.HttpStatusCode.OK) {
                Content = new System.Net.Http.StringContent(Routes.Count == 9 ? "{\"error\":\"conflict\"}" : "{}")
            };
        }
    }

    private static async Task TestLiveOps(BridgeDispatcher bridge, GamePropelOptions options)
    {
        var transport = new LiveOpsTransport();
        using (var http = new System.Net.Http.HttpClient(transport))
        {
            var client = new GamePropelClient(bridge, options, http);
            await client.GetLiveOpsStateAsync("ios", "1+test");
            await client.SyncLiveOpsPlayerAsync(null, "session");
            await client.ListLiveOpsMailAsync("session");
            await client.ClaimLiveOpsMailAsync("a/b", "session");
            await client.RedeemLiveOpsCodeAsync("gift", "session");
            await client.SubmitLiveOpsFeedbackAsync(new JsonObject { ["content"] = "test" }, "session");
            await client.RecordLiveOpsLedgerAsync(new JsonObject { ["delta"] = 1 }, "session");
            await client.ReportLiveOpsCrashAsync(new JsonObject { ["signature"] = "test" });
            Check(transport.Routes.SequenceEqual(new[] { "state?platform=ios&clientBuild=1%2Btest", "players/sync", "mail",
                "mail/a%2Fb/claim", "redeem", "feedback", "ledger", "crashes" }), "Live Ops routes");
            try { await client.ListLiveOpsMailAsync(""); throw new Exception("missing session accepted"); }
            catch (LiveOpsException error) { Check(error.Status == 401, "session required"); }
            try { await client.RedeemLiveOpsCodeAsync("gift", "session"); throw new Exception("duplicate accepted"); }
            catch (LiveOpsException error) { Check(error.Status == 409 && error.Code == "conflict", "duplicate code"); }
            Check(transport.Routes.Count == 9, "no retry");
        }
    }

    public static void Main()
    {
        JsonTests.Run();
        PerformanceTests.Run();
        var context = new UnityContext();
        SynchronizationContext.SetSynchronizationContext(context);
        var bridge = new BridgeDispatcher();
        var native = new Fake(bridge.Receive);
        bridge.Configure(native);
        var options = new GamePropelOptions {
            GameKey = "ga_live_offline_test", BaseUrl = "https://offline-test.invalid/prefix",
            ExperimentIntegrationVersion = 1,
            Device = new JsonObject { ["runtime"] = "override", ["custom"] = "你好" }
        };
        var serialized = options.ToJson();
        var client = new GamePropelClient(bridge, options);
        TestLiveOps(bridge, options).GetAwaiter().GetResult();
        Check(serialized["device"].Value<string>("runtime") == "unity", "runtime is owned by the binding");
        Check(options.Device.Value<string>("runtime") == "override", "options are copied");
        Check(serialized["device"].Value<string>("custom") == "你好", "Unicode survives option serialization");
        Check(serialized.Value<int>("experimentIntegrationVersion") == 1, "integration version survives serialization");
        var defaultOptions = new GamePropelOptions { GameKey = "ga_live_default_test", ExperimentIntegrationVersion = 1 }.ToJson();
        Check(defaultOptions.Value<string>("baseUrl") == "https://gamegrowth.dirichlet.cn", "default BaseUrl uses unified dirichlet domain");
        Throws(() => new GamePropelOptions { GameKey = "ga_admin_not_a_client_key", ExperimentIntegrationVersion = 1 }.ToJson(), "management keys rejected");
        Throws(() => new GamePropelOptions { GameKey = "ga_live_test", BaseUrl = "https://example.com/?secret=1", ExperimentIntegrationVersion = 1 }.ToJson(), "query URLs rejected");
        Throws(() => new GamePropelOptions { GameKey = "ga_live_test" }.ToJson(), "omitted/zero integration version rejected");
        Throws(() => new GamePropelOptions { GameKey = "ga_live_test", ExperimentIntegrationVersion = 0 }.ToJson(), "zero integration version rejected");
        Throws(() => new GamePropelOptions { GameKey = "ga_live_test", ExperimentIntegrationVersion = -1 }.ToJson(), "negative integration version rejected");

        Check(serialized["isOldUser"] == null, "omitted classification is absent rather than null");
        foreach (var first in new[] { true, false }) {
            options.IsOldUser = first;
            Check(options.ToJson().Value<bool>("isOldUser") == first, "explicit classification survives serialization");
        }

        var payload = new JsonObject { ["level_attempt_id"] = "attempt-1", ["name"] = "第一关" };
        var tracking = client.TrackLevelEndAsync(payload);
        payload["name"] = "changed";
        var request = native.Sent.Last();
        Check(request.Value<string>("method") == "levelEnd", "standard event maps to native standard API");
        Check(request["args"]["payload"].Value<string>("name") == "第一关", "payload is captured before returning");
        Task.Run(() => native.Reply(request, JsonValue.From(true))).GetAwaiter().GetResult();
        Check(!tracking.IsCompleted, "native thread cannot complete a Unity callback before pumping");
        context.Drain();
        Check(tracking.GetAwaiter().GetResult(), "native enqueue result is returned");

        var ready = client.WaitForReadyAsync(1000);
        native.Reply(native.Sent.Last(), JsonValue.From(false)); context.Drain();
        Check(!ready.GetAwaiter().GetResult(), "readiness failure is observable");
        var retry = client.WaitForReadyAsync(1000);
        native.Reply(native.Sent.Last(), JsonValue.From(true)); context.Drain();
        Check(retry.GetAwaiter().GetResult(), "readiness timeout is not permanently cached as failure");

        Check(client.GetConfig("difficulty", 2) == 2, "config fallback is read synchronously");
        Check(client.GetForegroundTimeMs() == 1234, "clock delegates to native without a second timer");
        client.SetPage("ad_revive", "monetization");
        var setPageRequest = native.Sent.Last();
        Check(setPageRequest.Value<string>("method") == "setPage", "SetPage maps to native setPage");
        Check(setPageRequest["args"].Value<string>("pageId") == "ad_revive", "SetPage passes pageId");
        Check(setPageRequest["args"].Value<string>("phase") == "monetization", "SetPage passes phase");
        Check(setPageRequest["args"].Value<bool>("phaseProvided"), "SetPage flags phaseProvided");
        native.Reply(setPageRequest, JsonValue.Null); context.Drain();

        client.SetSessionState(new JsonObject { ["gold"] = 120, ["vip"] = true });
        var setStateRequest = native.Sent.Last();
        Check(setStateRequest.Value<string>("method") == "setSessionState", "SetSessionState maps to native setSessionState");
        Check(setStateRequest["args"]["patch"].Value<int>("gold") == 120, "SetSessionState copies patch");
        native.Reply(setStateRequest, JsonValue.Null); context.Drain();

        client.ClearSessionState(new[] { "gold" });
        var clearRequest = native.Sent.Last();
        Check(clearRequest.Value<string>("method") == "clearSessionState", "ClearSessionState maps to native clearSessionState");
        Check(((JsonArray)clearRequest["args"]["keys"]).Count == 1, "ClearSessionState passes keys");
        native.Reply(clearRequest, JsonValue.Null); context.Drain();

        Throws(() => client.RecordBehaviorAsync("strategy", "failure", double.NaN), "invalid behavior amounts rejected");
        Throws(() => client.TrackAdAsync("placement", double.PositiveInfinity), "nonfinite revenue rejected");

        var slow = bridge.Send("flush");
        var slowRequest = native.Sent.Last();
        context.Drain();
        Check(!slow.IsCompleted, "bridge does not invent a timeout for native operations");
        native.Reply(slowRequest, JsonValue.Null); context.Drain();
        Check(slow.IsCompletedSuccessfully, "native completion remains authoritative");

        var refresh = client.RefreshConfigAsync();
        Check(!native.Sent.Last()["args"].Value<bool>("forceRefresh"), "refresh defaults to native cache semantics");
        native.Reply(native.Sent.Last(), JsonValue.Null); context.Drain();
        refresh.GetAwaiter().GetResult();

        var operations = Enumerable.Range(0, 80).Select(_ => bridge.Send("event")).ToArray();
        foreach (var item in native.Sent.TakeLast(80)) native.Reply(item, JsonValue.From(true));
        context.Drain();
        Check(operations.All(t => t.IsCompletedSuccessfully), "native replies use the Unity synchronization context");
        var burst = Enumerable.Range(0, 300).Select(_ => bridge.Send("event")).ToArray();
        foreach (var item in native.Sent.TakeLast(300)) native.Reply(item, JsonValue.From(true));
        while (burst.Any(t => !t.IsCompleted)) context.Drain();
        Check(burst.All(t => t.IsCompletedSuccessfully), "bridge does not add an event quota before the native SDK");
        Exception threadError = null;
        Task.Run(() => { try { client.GetForegroundTimeMs(); } catch (Exception error) { threadError = error; } }).GetAwaiter().GetResult();
        Check(threadError is InvalidOperationException, "Unity API calls reject background-thread access");

#if UNITY_EDITOR
        try { NativeTransport.Create(bridge.Receive); throw new Exception("Editor must not report fake readiness"); }
        catch (PlatformNotSupportedException) { assertions++; }
#endif
        Console.WriteLine("Managed bridge checks passed: " + assertions);
    }
    private static void Throws(Action action, string message)
    {
        try { action(); } catch (ArgumentException) { assertions++; return; }
        throw new Exception(message);
    }
    private sealed class UnityContext : SynchronizationContext
    {
        private readonly ConcurrentQueue<Action> callbacks = new ConcurrentQueue<Action>();
        public override void Post(SendOrPostCallback callback, object state) { callbacks.Enqueue(() => callback(state)); }
        internal void Drain() { while (callbacks.TryDequeue(out var callback)) callback(); }
    }
    private sealed class Fake : INativeTransport
    {
        private readonly Action<string> receive;
        public readonly List<JsonObject> Sent = new List<JsonObject>();
        internal Fake(Action<string> receive) { this.receive = receive; }
        public string Initialize(string options) => "{\"ok\":true,\"result\":null}";
        public string Read(string request)
        {
            var input = JsonObject.Parse(request);
            return new JsonObject { ["ok"] = true, ["result"] = input["args"]?["fallback"] ?? JsonValue.Null }.ToString();
        }
        public void Send(string request) { Sent.Add(JsonObject.Parse(request)); }
        public long GetForegroundTimeMs() => 1234;
        internal void Reply(JsonObject request, JsonValue result) => receive(new JsonObject { ["id"] = request["id"], ["ok"] = true, ["result"] = result }.ToString());
    }
}
