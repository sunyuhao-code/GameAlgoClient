package com.gamepropel.performance.trackerandroid;

import android.app.Activity;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;
import com.gamealgo.sdk.GameAlgoClient;
import com.gamealgo.sdk.GameAlgoConfigResponse;
import com.gamealgo.sdk.GameAlgoFetchConfigRequest;
import com.gamealgo.sdk.GameAlgoFileCacheStorage;
import com.gamealgo.sdk.GameAlgoPerformance;
import com.gamealgo.sdk.GameAlgoPerformanceDelivery;
import com.gamealgo.sdk.GameAlgoPerformanceFrameDriver;
import com.gamealgo.sdk.RustGameAlgoScriptRuntime;
import com.gamealgo.sdk.UrlConnectionGameAlgoHttpClient;
import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.Collections;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicBoolean;

public final class MainActivity extends Activity {
    final Handler handler = new Handler(Looper.getMainLooper());
    JSONObject config;
    TextView label;
    GameAlgoClient sdk;
    GameAlgoPerformance perf;
    GameAlgoPerformanceFrameDriver driver;
    GameAlgoPerformanceDelivery delivery;
    AtomicBoolean active;
    JSONArray events = new JSONArray();
    JSONArray history = new JSONArray();
    String phase = "Ready";
    String session = "";
    String context = "";
    int tick;
    final String user = "android-v2";

    @Override
    public void onCreate(Bundle state) {
        super.onCreate(state);
        try (InputStream input = getAssets().open("connection.json")) {
            ByteArrayOutputStream output = new ByteArrayOutputStream();
            byte[] buffer = new byte[2048];
            int count;
            while ((count = input.read(buffer)) > 0) {
                output.write(buffer, 0, count);
            }
            config = new JSONObject(output.toString("UTF-8"));
        } catch (Exception error) {
            throw new RuntimeException(error);
        }

        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setPadding(24, 50, 24, 20);
        label = new TextView(this);
        label.setTextSize(14);
        box.addView(label);

        addButton(box, "Start / New session", this::start);
        addButton(box, "Error storm", this::storm);
        addButton(box, "Render recovery", this::render);
        addButton(box, "Flush", this::flush);
        addButton(box, "Pause ad", () -> {
            if (perf != null) perf.pause("game:ad");
            phase = "Paused ad";
        });
        addButton(box, "Resume ad", () -> {
            if (perf != null) perf.resume("game:ad");
            phase = "Resumed";
        });
        addButton(box, "Dispose", this::dispose);
        setContentView(box);

        handler.post(new Runnable() {
            @Override
            public void run() {
                if (++tick % 5 == 0) flush();
                save();
                handler.postDelayed(this, 1000);
            }
        });
    }

    private void addButton(LinearLayout box, String text, Runnable action) {
        Button button = new Button(this);
        button.setText(text);
        button.setContentDescription(text);
        button.setOnClickListener(view -> {
            action.run();
            save();
        });
        box.addView(button, new LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, 100));
    }

    private void start() {
        if (active != null) active.set(false);
        if (driver != null) driver.close();
        if (delivery != null) delivery.close();
        if (events.length() > 0) history.put(events);
        events = new JSONArray();
        String nextSession = "android-" + UUID.randomUUID();
        session = nextSession;
        phase = "Fetching config";

        new Thread(() -> {
            try {
                if (sdk == null) {
                    sdk = new GameAlgoClient(
                            config.getString("gameKey"),
                            config.getString("baseUrl"),
                            "perf-tracker-test",
                            "1",
                            "android",
                            new UrlConnectionGameAlgoHttpClient(),
                            new RustGameAlgoScriptRuntime(),
                            new GameAlgoFileCacheStorage(new File(getFilesDir(), "sdk-cache")),
                            "tracker-probe-" + config.getString("gameId"),
                            null,
                            new GameAlgoFetchConfigRequest(user)
                                    .sessionId(nextSession)
                                    .isDebug(true)
                                    .experimentIntegrationVersion(1));
                }
                GameAlgoConfigResponse cfg = sdk.fetchConfig(new GameAlgoFetchConfigRequest(user)
                        .sessionId(nextSession)
                        .isDebug(true)
                        .forceRefresh(true));
                runOnUiThread(() -> {
                    if (!session.equals(nextSession)) return;
                    try {
                        context = cfg.getContextId();
                        AtomicBoolean flag = new AtomicBoolean(true);
                        active = flag;
                        GameAlgoClient client = sdk;
                        GameAlgoPerformanceDelivery bridge = GameAlgoPerformanceDelivery.forEvents(
                                new File(getFilesDir(), "perf-budget"),
                                config.getString("gameId") + "/" + user,
                                nextSession,
                                event -> client.tracker().trackForIdentity(
                                        user,
                                        nextSession,
                                        event.type,
                                        event.payload,
                                        event.occurredAt),
                                flag::get);
                        delivery = bridge;

                        GameAlgoPerformance.Options options = new GameAlgoPerformance.Options();
                        options.enabled = true;
                        options.sampleRate = 1;
                        options.sessionId = nextSession;
                        options.buildId = "tracker-v2-android";
                        options.frameSource = "display";
                        options.context = () -> Collections.singletonMap("phase", phase);
                        options.sink = event -> {
                            try {
                                events.put(new JSONObject(event.toJson()));
                            } catch (Exception ignored) {
                            }
                            return bridge.accept(event);
                        };
                        perf = new GameAlgoPerformance(options);
                        driver = new GameAlgoPerformanceFrameDriver(perf);
                        driver.resume();
                        perf.markReady();
                        perf.breadcrumb("probe:ready");
                        for (int i = 0; i < 10000; i++) {
                            perf.reportError("Error", "repeated fixture error", "fixture");
                        }
                        phase = "Collecting default 5-minute window";
                        flush();
                    } catch (Exception error) {
                        phase = "FAILED: " + error;
                    }
                    save();
                });
            } catch (Exception error) {
                runOnUiThread(() -> {
                    phase = "CONFIG FAILED: " + error;
                    save();
                });
            }
        }).start();
    }

    private void storm() {
        int n = getPreferences(0).getInt("storm", 0) + 1;
        getPreferences(0).edit().putInt("storm", n).apply();
        for (int i = 0; i < 1000; i++) {
            if (perf != null) {
                perf.reportError("Error", "storm-" + n + "-" + i, "fixture");
            }
        }
        phase = "Error storm complete";
        flush();
    }

    private void render() {
        if (perf != null) {
            perf.reportRenderFault("webgl_context_lost", 0);
            perf.reportRenderFault("webgl_context_restored", 100);
            perf.reportRenderFault("renderer_ready", 150);
        }
        flush();
    }

    private void flush() {
        if (perf != null) perf.flush();
        if (sdk != null) {
            new Thread(() -> {
                try {
                    sdk.tracker().flush();
                } catch (Exception ignored) {
                }
            }).start();
        }
    }

    private void dispose() {
        if (driver != null) {
            driver.close();
            driver = null;
        }
        if (active != null) active.set(false);
        if (delivery != null) delivery.close();
        phase = "Disposed";
    }

    @Override
    public void onPause() {
        if (driver != null) driver.pause();
        save();
        super.onPause();
    }

    @Override
    public void onResume() {
        super.onResume();
        if (driver != null) driver.resume();
    }

    @Override
    public void onDestroy() {
        dispose();
        handler.removeCallbacksAndMessages(null);
        super.onDestroy();
    }

    private void save() {
        try {
            int windows = 0;
            for (int i = 0; i < events.length(); i++) {
                if (events.getJSONObject(i).getString("type").equals("_sdk_perf_window")) {
                    windows++;
                }
            }
            JSONObject snapshot = new JSONObject()
                    .put("phase", phase)
                    .put("events", events)
                    .put("history", history)
                    .put("session", session)
                    .put("context", context)
                    .put("collecting", perf != null && perf.isCollecting())
                    .put("pending", delivery == null ? 0 : delivery.pending())
                    .put("acceptedByTracker", delivery == null ? 0 : delivery.acceptedByTracker())
                    .put("dropped", delivery == null ? 0 : delivery.dropped());
            label.setText(
                    "Android Perf / Existing Tracker\n" + phase
                            + "\nwindows: " + windows + " captured: " + events.length()
                            + "\naccepted: " + snapshot.getInt("acceptedByTracker")
                            + " dropped: " + snapshot.getInt("dropped")
                            + "\ncollecting: " + snapshot.getBoolean("collecting"));
            try (FileOutputStream file = new FileOutputStream(new File(getFilesDir(), "performance.json"))) {
                file.write(snapshot.toString(2).getBytes(StandardCharsets.UTF_8));
            }
        } catch (Exception ignored) {
        }
    }
}
