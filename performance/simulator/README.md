# Mobile simulator probes

These standalone apps compile only the optional performance collector and its
host driver. They do not instantiate the old SDK, load its native bridge, send
network requests, or require game credentials. The local sink writes events to
`performance.json`. All build products and debug signing keys stay in `.build/`.

## Build

Run from the repository root with Node 22+ on macOS. Native iOS needs Xcode;
Android needs JDK 17, Android SDK platform/build tools 35.0.0 and an ARM64 emulator.
`PERFORMANCE_JDK` and `ANDROID_HOME` override the local defaults.

```sh
node scripts/build-performance-simulator.mjs
node scripts/build-performance-android.mjs
node scripts/build-performance-godot.mjs android
node scripts/build-performance-godot.mjs ios
```

Godot needs a matching editor and installed mobile export templates.
`PERFORMANCE_GODOT` selects the editor; `PERFORMANCE_GODOT_TEMPLATES` overrides
the directory used to locate Android's `android_source.zip`. Its Android export
settings must point to a working Android SDK and JDK 17; Godot passes those paths
to Gradle. The build script validates GDScript before exporting, excludes generated
Xcode/Gradle folders from imports, and uses a disposable local debug certificate.
It does not boot devices or launch apps.

| Probe | App ID | Build output under `.build/performance/simulator/` |
| --- | --- | --- |
| Native iOS | `com.gamepropel.performance.native` | `NativePerformance.app` |
| Native Android | `com.gamepropel.performance.nativeprobe` | `android/performance.apk` |
| Godot iOS | `com.gamepropel.performance.godot` | `godot/derived/Build/Products/Debug-iphonesimulator/GodotPerformance.app` |
| Godot Android | `com.gamepropel.performance.godot` | `godot/export/godot-performance.apk` |

The tested Godot version is `4.7.2.stable.official.ed1daf0bf`. The installed iOS
template contained only an x86_64 simulator library. For Apple Silicon we used a
matching source build with the simulator Metal patch already available locally:

- Source revision: `ed1daf0bf001b61586d9930840f2f1394092c079`.
- Patch SHA-256: `c9295acb13717604427d1ce81fb0c2e41636f04a4a1731884b8d6387e550de4a`.
- ARM64 simulator engine archive SHA-256:
  `95406be807d1257c3c82c18bb0aad688a49414ba6402b0563428e329645dd12b`.

For that environment, set `PERFORMANCE_GODOT_IOS_ENGINE` to the matching
`libgodot.ios.template_release.arm64.simulator.a` and
`PERFORMANCE_GODOT_IOS_ENGINE_SHA256` to the expected hash above before running
the iOS build. The script checks the hash and architecture, then writes engine
provenance to `godot/build-ios.json`. It does not download or silently substitute
an engine. A stock template with the required architecture needs no override.
These results therefore cover this patched iOS simulator engine, not an unmodified
official iOS runtime. Android uses the official debug export template and OpenGL
Compatibility; Vulkan presentation failed on this emulator before tests ran.

## Run through the Device panel

Open the target device, then use its returned, bound `agent-device` command from
this worktree to install and open the corresponding app. Use `open <app>
--foreground` to return to an existing instance during lifecycle tests. Relaunching
would invalidate those checks. Native buttons expose accessibility labels;
the tested Godot runtime exposes no button semantics, so inspect a screenshot
before using coordinate taps.

1. Press **Run suite** and wait for **SUITE PASS** (about 6 seconds). Capture
   `<prefix>-suite.json` before starting another run. The suite measures real
   CADisplayLink, Choreographer or `_process` callbacks, deliberately stalls the
   UI/engine thread for 250 ms, tests pause/resume, disposal, window-budget stop,
   and release of 200 drivers/nodes. Swift also checks a single weak driver reference.
2. Press **Start lifecycle**, allow frames to accumulate, then **Pause ad**.
   Open system Settings. Capture `<prefix>-background-ad.json`. Return to the app
   without relaunching and capture `<prefix>-resumed-ad.json`; collection must
   remain paused and event arrays must be identical.
3. Press **Resume ad**, allow frames, then **Flush**. Open Settings again.
   Capture `<prefix>-background.json`; it must show `collecting=false`. Wait at
   least one second, return without relaunching and capture `<prefix>-resumed.json`.
   Allow at least 21 real frame intervals, press **Flush**, then capture
   `<prefix>-final.json`. Collection must resume without including the background
   gap. Finish with **Dispose**.

Prefixes are `ios`, `android`, `godot-ios`, and `godot-android`. Each lifecycle run
has a 20-window budget; complete the foreground portions in roughly 3 minutes.
Paused time does not consume that budget. The Godot fixture uses a sibling
observer to record actual OS notifications, since its timer stops when suspended.
Notification traversal order varies; assertions use settled capture states after
focus and application notifications. The observer does not send notifications or
call pause/resume itself.

Read-only capture examples:

```sh
node scripts/capture-performance-simulator.mjs ios DEVICE_ID com.gamepropel.performance.native .build/performance/simulator/ios-suite.json
node scripts/capture-performance-simulator.mjs android emulator-5560 com.gamepropel.performance.godot .build/performance/simulator/godot-android-suite.json
node scripts/verify-performance-simulator.mjs
```

Capture reads app-owned files through `simctl get_app_container` or `adb run-as`;
it never drives UI. Verification asserts suite results, event uniqueness/size,
histogram counts, overlapping pause reasons, same-monitor background/resume,
and absence of an attributed background frame gap. Native probes report
`frame_source=display`; Godot reports `engine`. These are not interchangeable FPS
measurements. The deliberate stalls and frequent JSON writes make these apps
correctness probes, not CPU/heap/GPU overhead benchmarks or real-device profiles.
