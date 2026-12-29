package com.gamepropel.cocos;

import android.content.Context;
import com.gamealgo.sdk.*;
import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.lang.reflect.Method;
import java.util.ArrayList;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.function.Consumer;

/**
 * Thin Cocos Creator 3.x JSB bridge backed by the official GameAlgo Android SDK.
 *
 * - Call {@link #attachContext(Context)} in your AppActivity.onCreate() (optional on Cocos 3.6+
 *   where {@code com.cocos.lib.CocosHelper.getActivity()} is auto-resolved via reflection).
 * - Synchronous calls (`initialize`, `read`, `getForegroundTimeMs`) return JSON strings directly
 *   to {@code native.reflection.callStaticMethod}.
 * - Asynchronous calls (`send`) dispatch JSON replies back to the JS thread via
 *   {@code com.cocos.lib.JsbBridge.sendToScript("gamepropel_cocos_reply", json)}.
 */
public final class GamePropelCocosBridge {
    public static final String REPLY_CHANNEL = "gamepropel_cocos_reply";

    private static final ExecutorService network = Executors.newFixedThreadPool(2, r -> {
        Thread thread = new Thread(r, "GamePropel-Cocos");
        thread.setDaemon(true);
        return thread;
    });

    private static volatile Context appContext;
    private static volatile GameAlgoClient sdk;
    private static volatile String userId = "";
    private static volatile Consumer<String> customReplySink;
    private static Map<String, Object> device;
    private static boolean debug;
    private static Boolean isOldUser;
    private static int integrationVersion;
    private static String accountUserId;
    private static String accountUserCreatedAt;

    private GamePropelCocosBridge() {}

    public static void attachContext(Context context) {
        if (context != null) {
            appContext = context.getApplicationContext();
        }
    }

    /** Optional hook for JVM unit tests or custom JSB engines. */
    public static void setReplySink(Consumer<String> sink) {
        customReplySink = sink;
    }

    public static synchronized String initialize(String input) {
        try {
            if (sdk != null) throw new IllegalStateException("GamePropel is already initialized");
            Context context = resolveAppContext();
            if (context == null) {
                throw new IllegalStateException("Android Context is unavailable; call GamePropelCocosBridge.attachContext(this) in AppActivity.onCreate");
            }
            JSONObject options = new JSONObject(input);
            String key = required(options, "gameKey");
            if (!key.startsWith("ga_live_")) throw new IllegalArgumentException("A client key is required");
            device = object(options.optJSONObject("device"));
            device.put("runtime", "cocos");
            debug = options.optBoolean("isDebug");
            isOldUser = options.has("isOldUser") && !options.isNull("isOldUser") ? options.getBoolean("isOldUser") : null;
            integrationVersion = requirePositiveIntegrationVersion(options);
            accountUserId = optional(options, "accountUserId");
            accountUserCreatedAt = optional(options, "accountUserCreatedAt");

            GameAlgoCacheStorage storage = new GameAlgoFileCacheStorage(new File(context.getNoBackupFilesDir(), "gamealgo-sdk"));
            GameAlgoClient client = new GameAlgoClient(
                    key,
                    required(options, "baseUrl"),
                    GameAlgoClient.DEFAULT_SDK_VERSION,
                    options.optString("appVersion", ""),
                    "android",
                    new UrlConnectionGameAlgoHttpClient(),
                    new RustGameAlgoScriptRuntime(),
                    storage,
                    null,
                    options.optBoolean("enableLogging") ? GameAlgoLogger.console() : null,
                    request(false)
            );
            client.tracker().setDebug(debug);
            sdk = client;
            client.ready().whenComplete((unused, failure) -> {
                try {
                    userId = client.userId();
                } catch (Exception ignored) {
                    // Identity may not be available yet.
                }
            });
            return ok(null, identity(client));
        } catch (Exception error) {
            return failure(null, error);
        }
    }

    public static String read(String input) {
        try {
            JSONObject request = new JSONObject(input);
            JSONObject args = request.optJSONObject("args");
            if (args == null) args = new JSONObject();
            GameAlgoClient client = client();
            Object value;
            switch (required(request, "method")) {
                case "identity":
                    value = identity(client);
                    break;
                case "config":
                    value = client.config().value(args.optString("path"), value(args.opt("fallback")), optional(args, "fileName"));
                    break;
                case "strategyConfig":
                    value = client.executor(required(args, "strategy")).value(args.optString("path"), value(args.opt("fallback")));
                    break;
                case "assignment":
                    value = assignment(client.executor(required(args, "strategy")).assignment());
                    break;
                default:
                    throw new IllegalArgumentException("Unsupported read operation");
            }
            return ok(null, value);
        } catch (Exception error) {
            return failure(null, error);
        }
    }

    public static String getForegroundTimeMs() {
        try {
            return String.valueOf(client().getForegroundTimeMs());
        } catch (Exception ignored) {
            return "0";
        }
    }

    public static void send(String input) {
        String id = null;
        try {
            JSONObject request = new JSONObject(input);
            JSONObject args = request.optJSONObject("args");
            if (args == null) args = new JSONObject();
            id = required(request, "id");
            String method = required(request, "method");
            GameAlgoClient client = client();
            if (isLocal(method)) {
                dispatchReply(ok(id, local(client, method, args)));
            } else {
                final String requestId = id;
                final JSONObject remoteArgs = args;
                network.execute(() -> {
                    try {
                        dispatchReply(ok(requestId, remote(client, method, remoteArgs)));
                    } catch (Exception error) {
                        dispatchReply(failure(requestId, error));
                    }
                });
            }
        } catch (Exception error) {
            dispatchReply(failure(id, error));
        }
    }

    private static boolean isLocal(String method) {
        return method.equals("event") || method.equals("levelStart") || method.equals("levelEnd")
                || method.equals("sessionEnd") || method.equals("milestone") || method.equals("ad")
                || method.equals("purchase") || method.equals("setPage") || method.equals("setSessionState")
                || method.equals("clearSessionState") || method.equals("setDebug")
                || method.equals("ddaRecord") || method.equals("ddaComplete") || method.equals("ddaReset");
    }

    private static Object local(GameAlgoClient client, String method, JSONObject args) throws Exception {
        Map<String, Object> payload = object(args.optJSONObject("payload"));
        switch (method) {
            case "event":
                return client.tracker().trackEvent(required(args, "name"), payload);
            case "levelStart":
                return client.tracker().trackLevelStart(payload);
            case "levelEnd":
                return client.tracker().trackLevelEnd(payload);
            case "sessionEnd":
                return client.tracker().trackSessionEnd(payload);
            case "setPage":
                if (args.optBoolean("phaseProvided", false)) {
                    client.tracker().setPage(required(args, "pageId"), optional(args, "phase"));
                } else {
                    client.tracker().setPage(required(args, "pageId"));
                }
                return null;
            case "setSessionState":
                client.tracker().setSessionState(object(args.optJSONObject("patch")));
                return null;
            case "clearSessionState":
                if (args.has("keys") && !args.isNull("keys")) {
                    JSONArray array = args.getJSONArray("keys");
                    List<String> keys = new ArrayList<>();
                    for (int i = 0; i < array.length(); i++) {
                        if (!array.isNull(i)) keys.add(array.optString(i));
                    }
                    client.tracker().clearSessionState(keys);
                } else {
                    client.tracker().clearSessionState();
                }
                return null;
            case "setDebug":
                debug = args.optBoolean("isDebug", false);
                client.tracker().setDebug(debug);
                return null;
            case "milestone":
                return client.tracker().trackMilestone(required(args, "type"), required(args, "point"), payload);
            case "ad":
                return client.tracker().trackAdPlacement(
                        optional(args, "adPlacementId"),
                        args.optDouble("revenue", 0.0),
                        optional(args, "network"),
                        payload
                );
            case "purchase":
                return client.tracker().trackPurchase(
                        required(args, "productId"),
                        args.getDouble("revenue"),
                        required(args, "currency"),
                        payload
                );
            case "ddaRecord":
                client.dda(required(args, "strategy")).recordBehavior(required(args, "behavior"), args.optDouble("amount", 1.0));
                return null;
            case "ddaComplete":
                client.dda(required(args, "strategy")).completeStep(optional(args, "stepId"));
                return null;
            case "ddaReset":
                client.dda(required(args, "strategy")).reset(args.optString("scope", "all"));
                return null;
            default:
                throw new IllegalArgumentException("Unsupported local operation");
        }
    }

    private static Object remote(GameAlgoClient client, String method, JSONObject args) throws Exception {
        switch (method) {
            case "ready":
                boolean ready = client.waitForReady(args.optLong("timeoutMs", 5000));
                try {
                    userId = client.userId();
                } catch (Exception ignored) {
                    // Keep cached identity.
                }
                return ready;
            case "refresh":
                client.fetchConfig(request(args.optBoolean("forceRefresh")));
                return null;
            case "newSession":
                String session = optional(args, "sessionId");
                if (session != null && session.trim().equals(client.tracker().currentSessionId())) return null;
                if (session == null) client.tracker().newSession();
                else client.tracker().newSession(session);
                client.fetchConfig(request(true));
                return null;
            case "flush":
                client.tracker().flush();
                return null;
            case "attribution":
                GameAlgoUserAttributionResponse attribution = client.setAttribution(
                        required(args, "provider"),
                        object(args.optJSONObject("attribution"))
                );
                return new JSONObject()
                        .put("accepted", attribution.getAccepted())
                        .put("attributionHash", attribution.getAttributionHash());
            case "adjustParams":
                Map<String, String> parameters = new LinkedHashMap<>();
                client.configureAdjustServerCallbackParams(parameters::put);
                return parameters;
            case "identifier":
                String type = required(args, "type");
                String inputVal = args.optString("value", "");
                String at = optional(args, "observedAt");
                GameAlgoContextIdentifierResponse response;
                switch (type.toLowerCase(Locale.ROOT)) {
                    case "adjustadid":
                        response = client.setAdjustAdid(inputVal, at);
                        break;
                    case "firebaseappinstanceid":
                        response = client.setFirebaseAppInstanceId(inputVal, at);
                        break;
                    case "googleadvertisingid":
                        response = client.setGoogleAdvertisingId(inputVal, at);
                        break;
                    case "oaid":
                        response = client.setOaid(inputVal, at);
                        break;
                    default:
                        throw new UnsupportedOperationException("This identifier is unavailable on Android: " + type);
                }
                return new JSONObject()
                        .put("accepted", response.getAccepted())
                        .put("identifierHash", response.getIdentifierHash());
            case "caid":
                throw new UnsupportedOperationException("CAID is supported by the iOS bridge");
            case "execute":
                GameAlgoExecutionResult execution = client.executor(required(args, "strategy")).execute(value(args.opt("state")));
                if (execution == null || execution.getAssignment() == null) return null;
                return new JSONObject()
                        .put("payload", json(execution.getPayload()))
                        .put("diagnostics", json(execution.getDiagnostics()))
                        .put("assignment", assignment(execution.getAssignment()));
            case "ddaDecide":
                GameAlgoDDADecision decision = client.dda(required(args, "strategy")).decide(value(args.opt("context")));
                return new JSONObject()
                        .put("adjustment", decision.getAdjustment().name().toLowerCase(Locale.ROOT))
                        .put("payload", json(decision.getPayload()))
                        .put("diagnostics", json(decision.getDiagnostics()))
                        .put("assignment", assignment(decision.getAssignment()))
                        .put("isFallback", decision.isFallback());
            default:
                throw new IllegalArgumentException("Unsupported operation: " + method);
        }
    }

    private static void dispatchReply(String replyJson) {
        Consumer<String> sink = customReplySink;
        if (sink != null) {
            sink.accept(replyJson);
            return;
        }
        try {
            Class<?> jsbBridge = Class.forName("com.cocos.lib.JsbBridge");
            Method sendToScript = jsbBridge.getMethod("sendToScript", String.class, String.class);
            sendToScript.invoke(null, REPLY_CHANNEL, replyJson);
            return;
        } catch (Throwable ignored) {
            // Fall through to CocosHelper.runOnGameThread + evalString fallback.
        }
        try {
            Class<?> helper = Class.forName("com.cocos.lib.CocosHelper");
            Method runOnGameThread = helper.getMethod("runOnGameThread", Runnable.class);
            Class<?> jsBridge = Class.forName("com.cocos.lib.CocosJavascriptJavaBridge");
            Method evalString = jsBridge.getMethod("evalString", String.class);
            String js = "globalThis.__gamepropelCocosReceive&&globalThis.__gamepropelCocosReceive(" + JSONObject.quote(replyJson) + ");";
            runOnGameThread.invoke(null, (Runnable) () -> {
                try {
                    evalString.invoke(null, js);
                } catch (Throwable ignored) {
                    // Best-effort delivery.
                }
            });
        } catch (Throwable ignored) {
            // No Cocos JSB runtime attached.
        }
    }

    private static Context resolveAppContext() {
        if (appContext != null) return appContext;
        try {
            Class<?> helper = Class.forName("com.cocos.lib.CocosHelper");
            Method getActivity = helper.getMethod("getActivity");
            Object activity = getActivity.invoke(null);
            if (activity instanceof Context) {
                appContext = ((Context) activity).getApplicationContext();
                return appContext;
            }
        } catch (Throwable ignored) {
            // Reflection fallback unavailable.
        }
        return null;
    }

    private static GameAlgoFetchConfigRequest request(boolean force) {
        return new GameAlgoFetchConfigRequest(null)
                .device(device)
                .isDebug(debug)
                .isOldUser(isOldUser)
                .accountUserId(accountUserId)
                .accountUserCreatedAt(accountUserCreatedAt)
                .experimentIntegrationVersion(integrationVersion)
                .forceRefresh(force);
    }

    private static GameAlgoClient client() {
        GameAlgoClient current = sdk;
        if (current == null) throw new IllegalStateException("Initialize GamePropel first");
        return current;
    }

    private static JSONObject identity(GameAlgoClient client) throws Exception {
        return new JSONObject()
                .put("userId", userId)
                .put("sessionId", client.tracker().currentSessionId())
                .put("isReady", client.snapshot().getConfig() != null)
                .put("nativeSdkVersion", GameAlgoClient.DEFAULT_SDK_VERSION);
    }

    private static Object assignment(GameAlgoExperimentAssignment assignment) throws Exception {
        if (assignment == null) return JSONObject.NULL;
        return new JSONObject()
                .put("key", assignment.getKey())
                .put("experimentId", assignment.getExperimentId())
                .put("variant", assignment.getVariant())
                .put("config", json(assignment.getConfig()));
    }

    private static Object json(Object value) {
        return value == null ? JSONObject.NULL : JSONObject.wrap(value);
    }

    private static String ok(String id, Object result) {
        try {
            return new JSONObject()
                    .put("id", id == null ? JSONObject.NULL : id)
                    .put("ok", true)
                    .put("result", json(result))
                    .toString();
        } catch (Exception error) {
            return failure(id, error);
        }
    }

    private static String failure(String id, Exception error) {
        try {
            return new JSONObject()
                    .put("id", id == null ? JSONObject.NULL : id)
                    .put("ok", false)
                    .put("error", error.getMessage() == null ? error.getClass().getSimpleName() : error.getMessage())
                    .toString();
        } catch (Exception ignored) {
            return "{\"ok\":false,\"error\":\"Native bridge error\"}";
        }
    }

    private static int requirePositiveIntegrationVersion(JSONObject options) throws Exception {
        if (!options.has("experimentIntegrationVersion") || options.isNull("experimentIntegrationVersion")) {
            throw new IllegalArgumentException("experimentIntegrationVersion must be a positive integer");
        }
        Object raw = options.get("experimentIntegrationVersion");
        if (!(raw instanceof Integer || raw instanceof Long)) {
            throw new IllegalArgumentException("experimentIntegrationVersion must be a positive integer");
        }
        long parsed = ((Number) raw).longValue();
        if (parsed < 1 || parsed > Integer.MAX_VALUE) {
            throw new IllegalArgumentException("experimentIntegrationVersion must be a positive integer");
        }
        return (int) parsed;
    }

    private static String required(JSONObject object, String name) throws Exception {
        String value = optional(object, name);
        if (value == null) throw new IllegalArgumentException(name + " is required");
        return value;
    }

    private static String optional(JSONObject object, String name) {
        return object.isNull(name) ? null : object.optString(name, "").trim().isEmpty() ? null : object.optString(name);
    }

    private static Map<String, Object> object(JSONObject source) throws Exception {
        Map<String, Object> result = new LinkedHashMap<>();
        if (source != null) {
            for (Iterator<String> keys = source.keys(); keys.hasNext(); ) {
                String key = keys.next();
                result.put(key, value(source.get(key)));
            }
        }
        return result;
    }

    private static Object value(Object source) throws Exception {
        if (source == null || source == JSONObject.NULL) return null;
        if (source instanceof JSONObject) return object((JSONObject) source);
        if (source instanceof JSONArray) {
            List<Object> array = new ArrayList<>();
            for (int index = 0; index < ((JSONArray) source).length(); index++) {
                array.add(value(((JSONArray) source).get(index)));
            }
            return array;
        }
        return source;
    }
}
