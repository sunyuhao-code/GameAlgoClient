import Foundation

/// Bounded per-session state store for `session_end` exit page and summary telemetry.
struct GameAlgoSessionState: Sendable {
    static let maxPageIdLength = 64
    static let maxPageTrailLength = 5
    static let maxCustomStateKeys = 16
    static let maxCustomStateStringLength = 64
    static let maxCustomStateBytes = 1024
    static let playerPhases: Set<String> = [
        "loading", "onboarding", "lobby", "gameplay", "settlement", "monetization", "paused",
    ]

    private(set) var currentPage: String?
    private(set) var pageEnteredForegroundMs: Double = 0
    private(set) var playerPhase: String?
    private(set) var pageTrail: [String] = []
    private var levelsStarted = 0
    private var levelsCompleted = 0
    private var levelsFailed = 0
    private var adsViewed = 0
    private var purchases = 0
    private var customState: [String: JSONValue] = [:]

    static func normalizePageId(_ raw: String?) -> String? {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
            return nil
        }
        return trimmed.count > maxPageIdLength ? String(trimmed.prefix(maxPageIdLength)) : trimmed
    }

    static func normalizePlayerPhase(_ raw: String?) -> String? {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines), playerPhases.contains(trimmed) else {
            return nil
        }
        return trimmed
    }

    static func isValidCustomStateKey(_ key: String) -> Bool {
        guard !key.isEmpty, key.count <= 32 else { return false }
        var iterator = key.unicodeScalars.makeIterator()
        guard let first = iterator.next(), isAsciiLetter(first) else { return false }
        while let scalar = iterator.next() {
            if !(isAsciiLetter(scalar) || isAsciiDigit(scalar) || scalar == "_") {
                return false
            }
        }
        return true
    }

    private static func isAsciiLetter(_ scalar: UnicodeScalar) -> Bool {
        (scalar >= "a" && scalar <= "z") || (scalar >= "A" && scalar <= "Z")
    }

    private static func isAsciiDigit(_ scalar: UnicodeScalar) -> Bool {
        scalar >= "0" && scalar <= "9"
    }

    @discardableResult
    mutating func setPage(_ pageName: String, foregroundNowMs: Double, phase: String?, phaseProvided: Bool) -> Bool {
        guard let normalizedPage = Self.normalizePageId(pageName) else { return false }
        let safeForeground = foregroundNowMs.isFinite ? max(0, foregroundNowMs.rounded(.down)) : 0
        let isPageChange = normalizedPage != currentPage

        if isPageChange {
            currentPage = normalizedPage
            pageEnteredForegroundMs = safeForeground
            if pageTrail.last != normalizedPage {
                pageTrail.append(normalizedPage)
                if pageTrail.count > Self.maxPageTrailLength {
                    pageTrail.removeFirst(pageTrail.count - Self.maxPageTrailLength)
                }
            }
            if phaseProvided {
                applyPhase(phase, clearOnInvalid: true)
            } else {
                playerPhase = nil
            }
            return true
        }

        if phaseProvided {
            return applyPhase(phase, clearOnInvalid: false)
        }
        return false
    }

    @discardableResult
    private mutating func applyPhase(_ rawPhase: String?, clearOnInvalid: Bool) -> Bool {
        guard let rawPhase, !rawPhase.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            let changed = playerPhase != nil
            playerPhase = nil
            return changed
        }
        guard let valid = Self.normalizePlayerPhase(rawPhase) else {
            if clearOnInvalid { playerPhase = nil }
            return false
        }
        let changed = playerPhase != valid
        playerPhase = valid
        return changed
    }

    @discardableResult
    mutating func setSessionState(_ patch: [String: JSONValue]) -> Bool {
        guard !patch.isEmpty else { return false }
        var changed = false

        // Deletions first so freed key-count and byte budget apply within the same patch.
        for (key, value) in patch where value == .null {
            if customState.removeValue(forKey: key) != nil {
                changed = true
            }
        }

        for key in patch.keys.sorted() {
            guard let rawValue = patch[key], rawValue != .null else { continue }
            guard Self.isValidCustomStateKey(key) else { continue }
            guard let normalized = Self.normalizeScalar(rawValue) else { continue }

            let exists = customState[key] != nil
            if !exists && customState.count >= Self.maxCustomStateKeys { continue }

            let previous = customState[key]
            if exists && previous == normalized { continue }

            customState[key] = normalized
            if Self.encodedUtf8Bytes(customState) > Self.maxCustomStateBytes {
                if let previous { customState[key] = previous } else { customState.removeValue(forKey: key) }
                continue
            }
            changed = true
        }
        return changed
    }

    @discardableResult
    mutating func clearSessionState(_ keys: [String]? = nil) -> Bool {
        guard let keys else {
            guard !customState.isEmpty else { return false }
            customState.removeAll()
            return true
        }
        var changed = false
        for key in keys where customState.removeValue(forKey: key) != nil {
            changed = true
        }
        return changed
    }

    @discardableResult
    mutating func recordStandardEvent(_ eventType: String, payload: [String: JSONValue]) -> Bool {
        switch eventType {
        case "level_start":
            levelsStarted += 1
            return true
        case "level_end":
            let result = payload["result"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
            if result == "win" {
                levelsCompleted += 1
                return true
            }
            if result == "lose" {
                levelsFailed += 1
                return true
            }
            return false
        case "ad_view":
            adsViewed += 1
            return true
        case "purchase":
            purchases += 1
            return true
        default:
            return false
        }
    }

    var hasCurrentPage: Bool { currentPage != nil }

    private var hasCounters: Bool {
        levelsStarted > 0 || levelsCompleted > 0 || levelsFailed > 0 || adsViewed > 0 || purchases > 0
    }

    func snapshot(foregroundNowMs: Double) -> [String: JSONValue] {
        var out: [String: JSONValue] = [:]
        if let currentPage {
            out["currentPage"] = .string(currentPage)
            let safeNow = foregroundNowMs.isFinite ? max(0, foregroundNowMs.rounded(.down)) : 0
            out["currentPageDurationMs"] = .number(max(0, safeNow - pageEnteredForegroundMs))
        }
        if pageTrail.count >= 2 {
            out["previousPage"] = .string(pageTrail[pageTrail.count - 2])
        }
        if let playerPhase {
            out["playerPhase"] = .string(playerPhase)
        }
        if !pageTrail.isEmpty {
            out["pageTrail"] = .array(pageTrail.map { .string($0) })
        }
        if hasCounters {
            out["sessionCounters"] = .object([
                "levelsStarted": .number(Double(levelsStarted)),
                "levelsCompleted": .number(Double(levelsCompleted)),
                "levelsFailed": .number(Double(levelsFailed)),
                "adsViewed": .number(Double(adsViewed)),
                "purchases": .number(Double(purchases)),
            ])
        }
        if !customState.isEmpty {
            out["customState"] = .object(customState)
        }
        return out
    }

    mutating func reset(foregroundNowMs: Double) {
        currentPage = nil
        pageEnteredForegroundMs = foregroundNowMs.isFinite ? max(0, foregroundNowMs.rounded(.down)) : 0
        playerPhase = nil
        pageTrail.removeAll()
        levelsStarted = 0
        levelsCompleted = 0
        levelsFailed = 0
        adsViewed = 0
        purchases = 0
        customState.removeAll()
    }

    static func sanitizeStructuredSessionEndField(_ key: String, value: JSONValue) -> JSONValue? {
        switch key {
        case "pageTrail":
            guard case let .array(items) = value else { return nil }
            let trail = items.compactMap { item -> String? in
                guard case let .string(raw) = item else { return nil }
                return normalizePageId(raw)
            }
            return .array(Array(trail.suffix(maxPageTrailLength)).map { .string($0) })
        case "sessionCounters":
            guard case let .object(raw) = value else { return nil }
            var out: [String: JSONValue] = [:]
            for counterKey in ["levelsStarted", "levelsCompleted", "levelsFailed", "adsViewed", "purchases"] {
                out[counterKey] = .number(Double(nonNegativeInt(raw[counterKey])))
            }
            return .object(out)
        case "customState":
            guard case let .object(raw) = value else { return nil }
            var temp = GameAlgoSessionState()
            temp.setSessionState(raw)
            return .object(temp.customState)
        default:
            return nil
        }
    }

    static func sanitizeRestoredSnapshot(_ raw: [String: JSONValue]?) -> [String: JSONValue]? {
        guard let raw, !raw.isEmpty else { return nil }
        var out: [String: JSONValue] = [:]
        if let page = normalizePageId(raw["currentPage"]?.stringValue) {
            out["currentPage"] = .string(page)
        }
        if let previousPage = normalizePageId(raw["previousPage"]?.stringValue) {
            out["previousPage"] = .string(previousPage)
        }
        if case let .number(duration) = raw["currentPageDurationMs"], duration.isFinite, duration >= 0 {
            out["currentPageDurationMs"] = .number(duration.rounded(.down))
        }
        if let phase = normalizePlayerPhase(raw["playerPhase"]?.stringValue) {
            out["playerPhase"] = .string(phase)
        }
        if let rawTrail = raw["pageTrail"],
           case let .array(trail) = sanitizeStructuredSessionEndField("pageTrail", value: rawTrail),
           !trail.isEmpty {
            out["pageTrail"] = .array(trail)
            if out["previousPage"] == nil, trail.count >= 2, case let .string(prev) = trail[trail.count - 2] {
                out["previousPage"] = .string(prev)
            }
        }
        if let rawCounters = raw["sessionCounters"],
           case let .object(counters) = sanitizeStructuredSessionEndField("sessionCounters", value: rawCounters) {
            let sum = ["levelsStarted", "levelsCompleted", "levelsFailed", "adsViewed", "purchases"]
                .reduce(0) { $0 + nonNegativeInt(counters[$1]) }
            if sum > 0 {
                out["sessionCounters"] = .object(counters)
            }
        }
        if let rawCustom = raw["customState"],
           case let .object(custom) = sanitizeStructuredSessionEndField("customState", value: rawCustom),
           !custom.isEmpty {
            out["customState"] = .object(custom)
        }
        return out.isEmpty ? nil : out
    }

    private static func normalizeScalar(_ value: JSONValue) -> JSONValue? {
        switch value {
        case let .string(str):
            return .string(str.count > maxCustomStateStringLength ? String(str.prefix(maxCustomStateStringLength)) : str)
        case .bool:
            return value
        case let .number(num):
            return num.isFinite ? value : nil
        case .null, .array, .object:
            return nil
        }
    }

    private static func nonNegativeInt(_ value: JSONValue?) -> Int {
        guard case let .number(num) = value, num.isFinite, num >= 0 else { return 0 }
        return Int(num.rounded(.down))
    }

    private static func encodedUtf8Bytes(_ dict: [String: JSONValue]) -> Int {
        guard let data = try? JSONEncoder().encode(JSONValue.object(dict)) else {
            return Int.max
        }
        return data.count
    }
}
