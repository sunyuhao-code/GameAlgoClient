using System;
using System.Net.Http;
using System.Text;
using System.Threading.Tasks;

namespace GamePropel
{
    public sealed class LiveOpsException : Exception
    {
        public int Status { get; }
        public string Code { get; }

        internal LiveOpsException(int status, string code, string message) : base(message)
        {
            Status = status;
            Code = code;
        }
    }

    public sealed partial class GamePropelClient
    {
        // Reuse connections, but never share authentication headers or cookies.
        private static readonly Lazy<HttpClient> SharedHttp = new Lazy<HttpClient>(() =>
            new HttpClient(new HttpClientHandler { AllowAutoRedirect = false, UseCookies = false }) {
                Timeout = TimeSpan.FromSeconds(10)
            });

        private readonly HttpClient liveOpsHttp;
        private readonly string liveOpsUrl;
        private readonly string liveOpsGameKey;
        private readonly string liveOpsBuild;
#if UNITY_IOS
        private const string LiveOpsPlatform = "ios";
#elif UNITY_ANDROID
        private const string LiveOpsPlatform = "android";
#else
        private const string LiveOpsPlatform = "";
#endif

        private async Task<JsonObject> LiveOpsAsync(string route, JsonObject body, string cloudToken, bool playerRequired = true)
        {
            if (playerRequired && string.IsNullOrWhiteSpace(cloudToken))
                throw new LiveOpsException(401, "unauthorized", "Live Ops requires a verified cloud session");
            if (body?["cloudToken"] != null) throw new ArgumentException("Pass cloudToken separately");
            using (var request = new HttpRequestMessage(body == null ? HttpMethod.Get : HttpMethod.Post, liveOpsUrl + route))
            {
                request.Headers.Add("X-GameAlgo-Key", liveOpsGameKey);
                if (!string.IsNullOrWhiteSpace(cloudToken))
                    request.Headers.Add("X-GameAlgo-Cloud-Token", cloudToken.Trim());
                if (body != null) request.Content = new StringContent(body.ToString(), Encoding.UTF8, "application/json");
                using (var response = await (liveOpsHttp ?? SharedHttp.Value).SendAsync(request).ConfigureAwait(false))
                {
                    string text = await response.Content.ReadAsStringAsync().ConfigureAwait(false);
                    if (response.IsSuccessStatusCode) return JsonObject.Parse(text);
                    JsonObject error = null;
                    try { error = JsonObject.Parse(text); } catch (FormatException) { }
                    throw new LiveOpsException((int)response.StatusCode, error?.Value<string>("error"),
                        error?.Value<string>("message") ?? "Live Ops request failed");
                }
            }
        }

        public Task<JsonObject> GetLiveOpsStateAsync(string platform = null, string clientBuild = null, string cloudToken = null)
        {
            string query = "?platform=" + Uri.EscapeDataString(platform ?? LiveOpsPlatform)
                         + "&clientBuild=" + Uri.EscapeDataString(clientBuild ?? liveOpsBuild ?? "");
            return LiveOpsAsync("state" + query, null, cloudToken, false);
        }

        public Task<JsonObject> SyncLiveOpsPlayerAsync(JsonObject profile, string cloudToken)
        {
            var body = Payload(profile);
            if (body["platform"] == null) body["platform"] = LiveOpsPlatform;
            if (body["clientBuild"] == null) body["clientBuild"] = liveOpsBuild;
            return LiveOpsAsync("players/sync", body, cloudToken);
        }

        public Task<JsonObject> ListLiveOpsMailAsync(string cloudToken) => LiveOpsAsync("mail", null, cloudToken);

        public Task<JsonObject> ClaimLiveOpsMailAsync(string mailId, string cloudToken)
        {
            var id = Required(mailId, nameof(mailId)).Trim();
            if (id == "." || id == "..") throw new ArgumentException("Invalid mailId");
            return LiveOpsAsync("mail/" + Uri.EscapeDataString(id) + "/claim", new JsonObject(), cloudToken);
        }

        public Task<JsonObject> RedeemLiveOpsCodeAsync(string code, string cloudToken) =>
            LiveOpsAsync("redeem", new JsonObject { ["code"] = Required(code, nameof(code)).Trim() }, cloudToken);

        public Task<JsonObject> SubmitLiveOpsFeedbackAsync(JsonObject feedback, string cloudToken) =>
            LiveOpsAsync("feedback", feedback ?? throw new ArgumentNullException(nameof(feedback)), cloudToken);

        public Task<JsonObject> RecordLiveOpsLedgerAsync(JsonObject entry, string cloudToken) =>
            LiveOpsAsync("ledger", entry ?? throw new ArgumentNullException(nameof(entry)), cloudToken);

        public Task<JsonObject> ReportLiveOpsCrashAsync(JsonObject crash) =>
            LiveOpsAsync("crashes", crash ?? throw new ArgumentNullException(nameof(crash)), null, false);
    }
}
