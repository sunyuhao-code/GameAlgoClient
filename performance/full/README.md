# Existing-tracker integration validation — 2026-12-11

The performance route passed the checks below with a stable initial user. The
complete run also found **one unresolved Android SDK identity/persistence case**.
This is not an unconditional all-platform release sign-off.

Tested SDK implementation: `cc3423a`. This follow-up changes test assets and
documentation only; server production code and SDK production behavior were not
changed. No SDK was published or remotely enabled.

## Actual execution coverage

- **Android 15 / API 35 ARM64 emulator:** complete Java SDK, public tracker,
  Choreographer frames and persistent file admission budget. The default window
  contained 300,033 ms of observations over 337 seconds of wall time, including an
  explicit ad pause. No partial window was emitted during that pause or disposal.
- **iOS 27 ARM64 Simulator:** complete Swift SDK, public tracker, CADisplayLink and
  persistent budget. The default window contained 300,002 ms over 335 seconds,
  including a Home/foreground transition. Background time was excluded.
- **Godot 4.7.2 on both devices:** real engine frame driver, SDK performance bridge
  and `gamealgo_tracker.gd`; the probe supplies HTTPRequest transport and an atomic
  file store through its public contracts. Windows are accelerated to five
  seconds. This does not exercise full `GameAlgoClient` bootstrap, production TLS
  or the native GDExtension event backend. The iOS simulator uses the locally
  built Metal engine archive recorded in the generated build provenance.
- **Real Chrome:** H5 SDK, real rAF, IndexedDB, browser error and canvas recovery
  hooks, HTTP upload and reload. A 250 ms test window was used. Seven distinct
  records were admitted; reloading the same scope admitted none of the repeated
  environment/startup/window records. `navigator.locks` deliberately throws.
- **REST, H5, WeChat, Douyin, CrazyGames:** actual SDK clients and trackers with
  real HTTP ingestion. The miniapp/portal host APIs are test adapters, not live
  WeChat/Douyin/CrazyGames sessions. Each latest run stored the four event families
  and retained event IDs on retry. H5 also has the real-browser coverage above.
- **Lua:** real Lua collector, bridge, budget adapter, `GameAlgo.lua` and tracker;
  file-backed Maker storage API shim and Node HTTP transport. This is not an
  actual TapTap Maker runtime test. Four event families were stored, with retry
  and bridge-recreation dedup verified.
- **Unity:** C# collector/admission contracts and managed component lifecycle
  suite passed. Updated stale lifecycle assertions to opt into partial windows
  explicitly and retain the error listener after frame sampling ends. The suite
  also passed 6,423 JSON assertions and 36 managed bridge checks. The perf route
  was not run in a Unity IL2CPP player during this run; native Android/iOS tests
  are not a substitute for that coverage.

## Transport and storage evidence

The SDK-owned `serve-performance-tracker-test.mjs` imports the unchanged server's
MySQL config store, app, auth, event-ingestion and direct-writer implementations.
It created disposable game `perf-tracker-mxiupszo` and isolated database
`perf_tracker_mxiupszo`. The final writer stores records in a real local MySQL
observation table; it is not the production Kafka/warehouse writer.

Before catalog registration, the server returned HTTP 200, `accepted: 1`,
`stored: 0`, with `filtered: unregistered_event`. The four perf event names were
then registered **only on that disposable game**. Production standard-event
classification remains a later server change.

The evidence verifier passed **62 assertions** over device files, HTTP requests
and stored rows. It records the Android failure separately instead of silently
excluding it from the report. Checked behavior includes:

- Existing `/v1/events/batch` envelope and ACK handling; no independent perf HTTP.
- Lost response after server storage, retry with an unchanged original batch and
  event IDs. Raw observation rows can contain repeated IDs; downstream server
  deduplication is not asserted by this fixture.
- Offline queue recovery after app process restart for stable initial identity
  on Android/iOS and Godot on both devices. User, session, context, payload and
  client event time survive. The server row's `timestamp` is receive time;
  `clientTimestamp` preserves the SDK event timestamp.
- Errors still reported after the single full frame window ends. Native windows
  counted 10,000 repeated errors locally; the duplicate detail fingerprint was
  admitted once that day. Render loss, restoration and renderer-ready diagnostics
  reached storage. Rendering faults on native/Godot probes are explicit API calls,
  not injected GPU driver crashes.
- Same-day environment/startup/window dedup after process restart; disposal
  stops collection and produces no partial window with production defaults.
- Persistent Java/Swift/C#/Lua/Godot daily-budget contracts rerun: exactly 33
  admissions across 40 sessions, followed by next-day admission. Existing JS/IDB
  concurrency, clock rollback, failed commit and quota tests are documented in
  the parent validation report. Admission caps do not cap HTTP retry attempts.

Private generated evidence is under `.build/performance/full/`: `status-final.json`,
`verified-result.json`, `*-window.json`, `*-offline.json`, `*-restored.json`,
`*-disposed.json`, and JS/browser/Lua result files. Temporary setup attempts remain
in the raw request log; each automated run records its selected user identifier.
Do not commit `connection.json`, app bundles, keys or raw cache dumps.

## Unresolved Android identity transition

Reproduction on the first persistent Android shell:

1. Construct `GameAlgoClient` without an explicit initial user.
2. Fetch config for `android-v2`, admit errors, then force transport offline.
3. Wait until the existing tracker persists the failed batch, and relaunch.
4. Fetch config for the same explicit user and restore transport.

Three events remained on disk in the initial namespace and were not retried.
The client fixes its event-queue namespace at construction, while a later fetch
updates the persisted user ID; the next constructor reads the new user scope.
Relevant code is `GameAlgoClient.java` constructor/`resolveInitialUserScope` and
`GameAlgoEventTracker.java` queue restoration. This behavior predates the optional
perf bridge. No migration or legacy SDK change was made in this test-only task.

The final test shell supplies `GameAlgoFetchConfigRequest(user)` at construction.
Its separate offline/restart attempt delivered all four queued events with their
original identity and client timestamps. This verifies the stable-user route;
it does **not** resolve the anonymous-to-explicit-user case above.

## Reproduce

Prerequisites: sibling server checkout (or `GAMEALGO_SERVER_DIR`), an already
running disposable local MySQL whose port is in
`~/.local/share/gamegrowth-perf-tools/run/connection.json`, Node dependencies,
JDK 17, Android SDK 35, Xcode, Godot templates and the iOS framework. The fixture
creates its own database and never modifies server source. It binds loopback
port 18800. Preserve the generated connection file as a local secret.

```sh
node scripts/serve-performance-tracker-test.mjs
# Run the remaining commands from another terminal after its ready message.
node scripts/check-performance-tracker-js.mjs
node scripts/check-performance-tracker-browser.mjs
node scripts/check-performance-tracker-lua.mjs
node scripts/build-performance-tracker-mobile.mjs android
node scripts/build-performance-tracker-mobile.mjs ios
node scripts/build-performance-tracker-godot.mjs android
# For iOS, supply a compatible engine archive and its SHA256 as documented
# in performance/simulator/README.md before building the Godot probe.
node scripts/build-performance-tracker-godot.mjs ios
```

Install the generated apps, forward Android port 18800, and perform launches,
Start / New session, error storms, render stages, pauses, Home/resume, relaunch
and Dispose through the Device panel's returned `agent-device` command. These
scripts only build, read app evidence or control the local test fixture; they
do not automate UI or bypass device-session ownership.

Use `performance-tracker-control.mjs fault <user> offline 100` to hold uploads,
`fault <user> offline 0` to restore them, or `lost-ack` for one response loss.
Capture JSON with `capture-performance-simulator.mjs` as each phase completes.
The evidence verifier consumes the named phase snapshots from this report;
it is an assertion over a completed device run, not a one-command device test.

```sh
node scripts/check-performance-tracker-evidence.mjs
node scripts/check-performance-delivery-native.mjs
.build/tools/dotnet/dotnet run --project unity/Tests~/GamePropel.ManagedTests.csproj
```

Real handsets, production service/warehouse ingestion, live miniapp/Maker hosts,
Unity perf players and long-duration soak remain outside this run's coverage.
