# Performance validation — 2026-12-11, local-v2

This report describes the current collector and persistent admission bridge.
The previous independent-HTTP probe results do not validate this new route. No
server production code was changed and no SDK was published or enabled remotely.

## Event volume and tracker integration

- JS tests passed persistent restart/session dedup, daily reset and clock rollback,
  storage failure/corruption, quota rejection, identity change during reservation,
  one outstanding call, and unchanged timestamps/user/session/context.
- The actual existing REST/H5 tracker was exercised with an intercepted transport:
  only `/v1/events/batch` was requested. A lost-ACK retry retained its original
  request/event IDs. The original terminal filtered ACK was consumed without
  retrying. This is a tracker contract test, not production storage evidence.
- Real Chrome, two tabs, 1,000 new sessions: only one environment + one window
  admitted in total. After page reload neither was admitted again. A separate
  1,000-fingerprint storm admitted only three errors in the minute. The Web Locks
  property deliberately throws; IndexedDB readwrite transactions provide locking.
- Java, Swift, C#, Lua and Godot each passed persistent budget tests across 40
  sessions: exactly 33 admissions at the daily subtype ceilings, then a new-day
  admission. Java/Swift/C# also checked stale identity; Lua checked failed commits
  and the synchronous host-storage adapter. No HTTP was needed in these tests.

Commands: `check:performance:delivery`, `check:performance:delivery:native`,
`check:performance:budget:browser`. Browser evidence:
`.build/performance/browser-budget-result.json`.

## Collectors, packages and existing SDKs

- All five native languages passed the same **14** collector scenarios against TS:
  100,000 frames, 10,000 repeated errors, thresholds/histograms, pauses, scene
  boundaries, loading, invalid clocks, redaction, five-minute defaults, independent
  fault sampling, diagnostic context/snapshots/breadcrumbs and render stages.
- H5 source and built output passed `check:performance`; real Chrome rAF, controlled
  stalls, Long Task observation, lifecycle and WebGL hooks passed E2E. Additional
  tests cover post-window errors, mixed scenes and renderer recovery timeout.
- Five installed npm packages passed module formats, public declarations and
  dependency isolation. REST delivery types also compile with ES2022 only, no DOM.
  Default entries exclude performance code; optional collector excludes SDK,
  persistence and transport. Optional H5 collector: 19,372 bytes / 7,012 gzip.
- Existing REST/H5 suite: **357 passed**. WeChat: 20; Douyin: 12; CrazyGames: 12.
  Android JVM SDK smoke tests, Swift SDK tests (50), and all 12 Lua suites passed.
- Godot core SDK contracts passed. Its unrelated native GDExtension runtime suite
  was skipped because this checkout lacks the macOS runtime library; the isolated
  performance collector and admission suites ran under real Godot without skips.
- Android API 35 collector/bridge/frame-driver sources compiled with JDK 17.
  Swift collector/bridge/DisplayLink typechecked against iOS Simulator 27.
  Unity component/bridge compiled against installed Unity 6000.3 managed assemblies;
  C# behavioral tests ran on Mono/.NET.

## H5 stress

`npm run check:performance:stress`, desktop Chrome 155.0.8059.40, Node 24.21,
macOS. Synthetic CPU throttling is not low-end mobile hardware evidence.

| Scenario | Result |
| --- | --- |
| Frame accumulator | 5 million intervals each at normal and 4× CPU slowdown; counts/sums/histogram correct |
| Error storms | 100k repeated + 100k unique each at both CPU settings; bounded records, at most 3 details in the minute |
| Lifecycle | 5,000 instances, zero retained listeners; post-GC heap increase 20,480 bytes |
| Non-cooperative sink | At most one underlying call despite 20 explicit retries; late settlement handled |
| Real rAF | 120,005 ms, zero full/partial samples (below 5-minute threshold), no pending records on disposal |

Mean accumulator time was 0.01558 µs/call normal and 0.06368 µs/call at 4× slowdown;
P95 of 1,000-call batch means was 0.100 / 0.500 µs. These measure the accumulator,
not individual-call tail latency or total SDK overhead. Actual rAF callback work
was 120.2 ms over the two-minute soak, excluding deferred work. Error-count stress
explicitly enabled partial windows to inspect local aggregates; the default rAF
soak did not. Evidence: `.build/performance/stress-result.json`.

## Remaining integration boundaries

- The existing-tracker route has now been exercised on Android/iOS and Godot on
  both mobile simulators, real Chrome, JS host adapters and Lua. The SDK-owned
  fixture uses the unchanged server ingestion/direct-writer implementations and
  a durable MySQL observation sink. See [full run report](full/README.md).
- One existing Android identity/persistence failure remains: initializing without
  a user, then fetching for an explicit user, can strand the previous storage
  namespace's pending events after restart. Fixed-user initialization passed.
- Production standard-event registration/classification remains pending. Only the
  disposable local test game's catalog was configured. Production Kafka/warehouse
  ingestion was not tested. `acceptedByTracker` is not a stored-event count.
- File/host persistence coordination limits are documented in DELIVERY.md. Data
  clearing and separate devices/profiles can split local budgets; server quota
  enforcement remains necessary. No production or hours-long stability claim.
