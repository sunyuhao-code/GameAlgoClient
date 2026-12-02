package com.gamealgo.sdk;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collection;
import java.util.Collections;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.regex.Pattern;

/**
 * Bounded per-session state store for session_end exit page and summary telemetry.
 */
final class GameAlgoSessionState {
    static final int MAX_PAGE_ID_LENGTH = 64;
    static final int MAX_PAGE_TRAIL_LENGTH = 5;
    static final int MAX_CUSTOM_STATE_KEYS = 16;
    static final int MAX_CUSTOM_STATE_STRING_LENGTH = 64;
    static final int MAX_CUSTOM_STATE_BYTES = 1024;
    private static final Pattern CUSTOM_STATE_KEY_PATTERN = Pattern.compile("^[a-zA-Z][a-zA-Z0-9_]{0,31}$");
    private static final Set<String> PLAYER_PHASES = Collections.unmodifiableSet(new HashSet<>(Arrays.asList(
            "loading", "onboarding", "lobby", "gameplay", "settlement", "monetization", "paused"
    )));

    private String currentPage;
    private long pageEnteredForegroundMs;
    private String playerPhase;
    private final List<String> pageTrail = new ArrayList<>();
    private int levelsStarted;
    private int levelsCompleted;
    private int levelsFailed;
    private int adsViewed;
    private int purchases;
    private final Map<String, Object> customState = new LinkedHashMap<>();

    static String normalizePageId(Object raw) {
        if (!(raw instanceof String)) return null;
        String trimmed = ((String) raw).trim();
        if (trimmed.isEmpty()) return null;
        return trimmed.length() > MAX_PAGE_ID_LENGTH ? trimmed.substring(0, MAX_PAGE_ID_LENGTH) : trimmed;
    }

    static String normalizePlayerPhase(Object raw) {
        if (!(raw instanceof String)) return null;
        String trimmed = ((String) raw).trim();
        return PLAYER_PHASES.contains(trimmed) ? trimmed : null;
    }

    static boolean isValidCustomStateKey(String key) {
        return key != null && CUSTOM_STATE_KEY_PATTERN.matcher(key).matches();
    }

    boolean setPage(String pageName, long foregroundNowMs, String phase, boolean phaseProvided) {
        String normalizedPage = normalizePageId(pageName);
        if (normalizedPage == null) return false;

        long safeForeground = Math.max(0L, foregroundNowMs);
        boolean isPageChange = !normalizedPage.equals(currentPage);

        if (isPageChange) {
            currentPage = normalizedPage;
            pageEnteredForegroundMs = safeForeground;
            if (pageTrail.isEmpty() || !normalizedPage.equals(pageTrail.get(pageTrail.size() - 1))) {
                pageTrail.add(normalizedPage);
                while (pageTrail.size() > MAX_PAGE_TRAIL_LENGTH) {
                    pageTrail.remove(0);
                }
            }
            if (phaseProvided) {
                applyPhase(phase, true);
            } else {
                playerPhase = null;
            }
            return true;
        }

        if (phaseProvided) {
            return applyPhase(phase, false);
        }
        return false;
    }

    private boolean applyPhase(String rawPhase, boolean clearOnInvalid) {
        if (rawPhase == null || rawPhase.trim().isEmpty()) {
            boolean changed = playerPhase != null;
            playerPhase = null;
            return changed;
        }
        String valid = normalizePlayerPhase(rawPhase);
        if (valid == null) {
            if (clearOnInvalid) playerPhase = null;
            return false;
        }
        boolean changed = !valid.equals(playerPhase);
        playerPhase = valid;
        return changed;
    }

    boolean setSessionState(Map<String, Object> patch) {
        if (patch == null || patch.isEmpty()) return false;
        boolean changed = false;

        // Apply deletions first to free key-count and byte budget in the same patch.
        for (Map.Entry<String, Object> entry : patch.entrySet()) {
            if (entry.getValue() == null && entry.getKey() != null) {
                if (customState.remove(entry.getKey()) != null) {
                    changed = true;
                }
            }
        }

        for (Map.Entry<String, Object> entry : patch.entrySet()) {
            String key = entry.getKey();
            Object rawValue = entry.getValue();
            if (rawValue == null || !isValidCustomStateKey(key)) continue;

            Object normalized = normalizeScalar(rawValue);
            if (normalized == null) continue;

            boolean exists = customState.containsKey(key);
            if (!exists && customState.size() >= MAX_CUSTOM_STATE_KEYS) continue;

            Object previous = customState.get(key);
            if (exists && normalized.equals(previous)) continue;

            customState.put(key, normalized);
            if (encodedUtf8Bytes(customState) > MAX_CUSTOM_STATE_BYTES) {
                if (exists) customState.put(key, previous);
                else customState.remove(key);
                continue;
            }
            changed = true;
        }
        return changed;
    }

    boolean clearSessionState(Collection<String> keys) {
        if (keys == null) {
            if (customState.isEmpty()) return false;
            customState.clear();
            return true;
        }
        boolean changed = false;
        for (String key : keys) {
            if (key != null && customState.remove(key) != null) {
                changed = true;
            }
        }
        return changed;
    }

    boolean recordStandardEvent(String eventType, Map<String, Object> payload) {
        if ("level_start".equals(eventType)) {
            levelsStarted += 1;
            return true;
        }
        if ("level_end".equals(eventType)) {
            Object rawResult = payload == null ? null : payload.get("result");
            String result = rawResult instanceof String ? ((String) rawResult).trim().toLowerCase(Locale.US) : "";
            if ("win".equals(result)) {
                levelsCompleted += 1;
                return true;
            }
            if ("lose".equals(result)) {
                levelsFailed += 1;
                return true;
            }
            return false;
        }
        if ("ad_view".equals(eventType)) {
            adsViewed += 1;
            return true;
        }
        if ("purchase".equals(eventType)) {
            purchases += 1;
            return true;
        }
        return false;
    }

    long getPageEnteredForegroundMs() {
        return pageEnteredForegroundMs;
    }

    boolean hasCurrentPage() {
        return currentPage != null;
    }

    boolean hasCounters() {
        return levelsStarted > 0 || levelsCompleted > 0 || levelsFailed > 0 || adsViewed > 0 || purchases > 0;
    }

    Map<String, Object> snapshot(long foregroundNowMs) {
        Map<String, Object> out = new LinkedHashMap<>();
        if (currentPage != null) {
            out.put("currentPage", currentPage);
            out.put("currentPageDurationMs", Math.max(0L, foregroundNowMs - pageEnteredForegroundMs));
        }
        if (pageTrail.size() >= 2) {
            out.put("previousPage", pageTrail.get(pageTrail.size() - 2));
        }
        if (playerPhase != null) {
            out.put("playerPhase", playerPhase);
        }
        if (!pageTrail.isEmpty()) {
            out.put("pageTrail", new ArrayList<>(pageTrail));
        }
        if (hasCounters()) {
            Map<String, Object> counters = new LinkedHashMap<>();
            counters.put("levelsStarted", levelsStarted);
            counters.put("levelsCompleted", levelsCompleted);
            counters.put("levelsFailed", levelsFailed);
            counters.put("adsViewed", adsViewed);
            counters.put("purchases", purchases);
            out.put("sessionCounters", counters);
        }
        if (!customState.isEmpty()) {
            out.put("customState", new LinkedHashMap<>(customState));
        }
        return out;
    }

    void reset(long foregroundNowMs) {
        currentPage = null;
        pageEnteredForegroundMs = Math.max(0L, foregroundNowMs);
        playerPhase = null;
        pageTrail.clear();
        levelsStarted = 0;
        levelsCompleted = 0;
        levelsFailed = 0;
        adsViewed = 0;
        purchases = 0;
        customState.clear();
    }

    @SuppressWarnings("unchecked")
    static Object sanitizeStructuredSessionEndField(String key, Object value) {
        if ("pageTrail".equals(key) && value instanceof List) {
            List<String> out = new ArrayList<>();
            for (Object item : (List<?>) value) {
                String normalized = normalizePageId(item);
                if (normalized != null) out.add(normalized);
            }
            if (out.size() > MAX_PAGE_TRAIL_LENGTH) {
                return new ArrayList<>(out.subList(out.size() - MAX_PAGE_TRAIL_LENGTH, out.size()));
            }
            return out;
        }
        if ("sessionCounters".equals(key) && value instanceof Map) {
            Map<?, ?> raw = (Map<?, ?>) value;
            Map<String, Object> out = new LinkedHashMap<>();
            for (String counterKey : Arrays.asList("levelsStarted", "levelsCompleted", "levelsFailed", "adsViewed", "purchases")) {
                out.put(counterKey, nonNegativeInt(raw.get(counterKey)));
            }
            return out;
        }
        if ("customState".equals(key) && value instanceof Map) {
            GameAlgoSessionState temp = new GameAlgoSessionState();
            Map<String, Object> typed = new LinkedHashMap<>();
            for (Map.Entry<?, ?> entry : ((Map<?, ?>) value).entrySet()) {
                if (entry.getKey() instanceof String) {
                    typed.put((String) entry.getKey(), entry.getValue());
                }
            }
            temp.setSessionState(typed);
            return new LinkedHashMap<>(temp.customState);
        }
        return null;
    }

    @SuppressWarnings("unchecked")
    static Map<String, Object> sanitizeRestoredSnapshot(Object raw) {
        if (!(raw instanceof Map)) return null;
        Map<?, ?> input = (Map<?, ?>) raw;
        Map<String, Object> out = new LinkedHashMap<>();
        String page = normalizePageId(input.get("currentPage"));
        if (page != null) out.put("currentPage", page);
        String previousPage = normalizePageId(input.get("previousPage"));
        if (previousPage != null) out.put("previousPage", previousPage);
        Object rawDur = input.get("currentPageDurationMs");
        if (rawDur instanceof Number) {
            double d = ((Number) rawDur).doubleValue();
            if (Double.isFinite(d) && d >= 0) out.put("currentPageDurationMs", Math.round(d));
        }
        String phase = normalizePlayerPhase(input.get("playerPhase"));
        if (phase != null) out.put("playerPhase", phase);
        Object trail = sanitizeStructuredSessionEndField("pageTrail", input.get("pageTrail"));
        if (trail instanceof List && !((List<?>) trail).isEmpty()) {
            out.put("pageTrail", trail);
            if (!out.containsKey("previousPage") && ((List<?>) trail).size() >= 2) {
                Object derived = ((List<?>) trail).get(((List<?>) trail).size() - 2);
                if (derived instanceof String) out.put("previousPage", derived);
            }
        }
        Object counters = sanitizeStructuredSessionEndField("sessionCounters", input.get("sessionCounters"));
        if (counters instanceof Map) {
            Map<String, Object> c = (Map<String, Object>) counters;
            int sum = ((Number) c.get("levelsStarted")).intValue()
                    + ((Number) c.get("levelsCompleted")).intValue()
                    + ((Number) c.get("levelsFailed")).intValue()
                    + ((Number) c.get("adsViewed")).intValue()
                    + ((Number) c.get("purchases")).intValue();
            if (sum > 0) out.put("sessionCounters", c);
        }
        Object custom = sanitizeStructuredSessionEndField("customState", input.get("customState"));
        if (custom instanceof Map && !((Map<?, ?>) custom).isEmpty()) out.put("customState", custom);
        return out.isEmpty() ? null : out;
    }

    private static Object normalizeScalar(Object rawValue) {
        if (rawValue instanceof String) {
            String s = (String) rawValue;
            return s.length() > MAX_CUSTOM_STATE_STRING_LENGTH
                    ? s.substring(0, MAX_CUSTOM_STATE_STRING_LENGTH)
                    : s;
        }
        if (rawValue instanceof Boolean) return rawValue;
        if (rawValue instanceof Number) {
            double d = ((Number) rawValue).doubleValue();
            return Double.isFinite(d) ? rawValue : null;
        }
        return null;
    }

    private static int nonNegativeInt(Object value) {
        if (!(value instanceof Number)) return 0;
        double d = ((Number) value).doubleValue();
        if (!Double.isFinite(d) || d < 0) return 0;
        return (int) Math.floor(d);
    }

    private static int encodedUtf8Bytes(Map<String, Object> map) {
        try {
            return GameAlgoJson.stringify(map).getBytes(StandardCharsets.UTF_8).length;
        } catch (GameAlgoException ignored) {
            return Integer.MAX_VALUE;
        }
    }
}
