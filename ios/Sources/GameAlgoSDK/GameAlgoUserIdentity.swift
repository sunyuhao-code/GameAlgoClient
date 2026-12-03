import Foundation

public struct GameAlgoUserIdentity: Sendable, Equatable {
    public let userId: String
    public let userCreatedAt: String
    public let userCreatedLocalAt: String

    public init(userId: String, userCreatedAt: String, userCreatedLocalAt: String) {
        self.userId = userId
        self.userCreatedAt = userCreatedAt
        self.userCreatedLocalAt = userCreatedLocalAt
    }

    public init(userId: String, userCreatedAt: String) {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let date = formatter.date(from: userCreatedAt) ?? Date()
        self.init(
            userId: userId,
            userCreatedAt: userCreatedAt,
            userCreatedLocalAt: GameAlgoEventBatchUploader.localTimestamp(date)
        )
    }
}

public final class GameAlgoUserIdentityStore: @unchecked Sendable {
    public static let legacyUserIdKey = "gamealgo_user_id"
    public static let legacyUserCreatedAtKey = "gamealgo_user_created_at"
    public static let userCreatedLocalAtKey = "gamealgo_user_created_local_at"

    private let userDefaults: UserDefaults
    private let userIdKey: String
    private let userCreatedAtKey: String
    private let userCreatedLocalAtKey: String
    private let lock = NSLock()

    public init(
        userDefaults: UserDefaults = .standard,
        userIdKey: String = GameAlgoUserIdentityStore.legacyUserIdKey,
        userCreatedAtKey: String = GameAlgoUserIdentityStore.legacyUserCreatedAtKey,
        userCreatedLocalAtKey: String = GameAlgoUserIdentityStore.userCreatedLocalAtKey
    ) {
        self.userDefaults = userDefaults
        self.userIdKey = userIdKey
        self.userCreatedAtKey = userCreatedAtKey
        self.userCreatedLocalAtKey = userCreatedLocalAtKey
    }

    public func identity(userId explicitUserId: String? = nil, now: Date = Date()) -> GameAlgoUserIdentity {
        lock.lock()
        defer { lock.unlock() }

        if let explicitUserId = clean(explicitUserId) {
            let existingUserId = clean(userDefaults.string(forKey: userIdKey))
            let sameUser = existingUserId == explicitUserId
            let existingCreatedAt = sameUser ? clean(userDefaults.string(forKey: userCreatedAtKey)) : nil
            let existingCreatedLocalAt = sameUser ? clean(userDefaults.string(forKey: userCreatedLocalAtKey)) : nil
            if let existingCreatedAt {
                let localAt = existingCreatedLocalAt ?? localTimestamp(for: existingCreatedAt, fallback: now)
                userDefaults.set(localAt, forKey: userCreatedLocalAtKey)
                return GameAlgoUserIdentity(userId: explicitUserId, userCreatedAt: existingCreatedAt, userCreatedLocalAt: localAt)
            }

            userDefaults.set(explicitUserId, forKey: userIdKey)
            if !sameUser {
                userDefaults.removeObject(forKey: userCreatedAtKey)
                userDefaults.removeObject(forKey: userCreatedLocalAtKey)
            }
            return GameAlgoUserIdentity(userId: explicitUserId, userCreatedAt: "", userCreatedLocalAt: "")
        }

        if let existing = clean(userDefaults.string(forKey: userIdKey)) {
            if let createdAt = clean(userDefaults.string(forKey: userCreatedAtKey)) {
                let createdLocalAt = clean(userDefaults.string(forKey: userCreatedLocalAtKey)) ?? localTimestamp(for: createdAt, fallback: now)
                userDefaults.set(createdLocalAt, forKey: userCreatedLocalAtKey)
                return GameAlgoUserIdentity(
                    userId: existing,
                    userCreatedAt: createdAt,
                    userCreatedLocalAt: createdLocalAt
                )
            }
            return GameAlgoUserIdentity(userId: existing, userCreatedAt: "", userCreatedLocalAt: "")
        }

        let newId = UUID().uuidString
        userDefaults.set(newId, forKey: userIdKey)
        return GameAlgoUserIdentity(userId: newId, userCreatedAt: "", userCreatedLocalAt: "")
    }

    func calibrateRegistration(userId expectedUserId: String, serverTime: String?) -> GameAlgoUserIdentity {
        lock.lock()
        defer { lock.unlock() }

        let currentUserId = clean(userDefaults.string(forKey: userIdKey))
        let existingCreatedAt = clean(userDefaults.string(forKey: userCreatedAtKey))
        let existingCreatedLocalAt = clean(userDefaults.string(forKey: userCreatedLocalAtKey))
        if currentUserId != expectedUserId {
            return GameAlgoUserIdentity(userId: expectedUserId, userCreatedAt: "", userCreatedLocalAt: "")
        }
        if let existingCreatedAt {
            let localAt = existingCreatedLocalAt ?? localTimestamp(for: existingCreatedAt, fallback: Date())
            return GameAlgoUserIdentity(userId: expectedUserId, userCreatedAt: existingCreatedAt, userCreatedLocalAt: localAt)
        }
        guard let cleanServerTime = clean(serverTime), let parsedDate = parseISOTimestamp(cleanServerTime) else {
            return GameAlgoUserIdentity(userId: expectedUserId, userCreatedAt: "", userCreatedLocalAt: "")
        }
        let localAt = GameAlgoEventBatchUploader.localTimestamp(parsedDate)
        userDefaults.set(cleanServerTime, forKey: userCreatedAtKey)
        userDefaults.set(localAt, forKey: userCreatedLocalAtKey)
        return GameAlgoUserIdentity(userId: expectedUserId, userCreatedAt: cleanServerTime, userCreatedLocalAt: localAt)
    }

    func firstBoolean(_ value: Bool?, forKey key: String) -> Bool? {
        lock.lock()
        defer { lock.unlock() }
        if let stored = userDefaults.string(forKey: key), stored == "true" || stored == "false" {
            return stored == "true"
        }
        if let value { userDefaults.set(value ? "true" : "false", forKey: key) }
        return value
    }

    func nextSessionSeq(forKey key: String) -> Int {
        lock.lock()
        defer { lock.unlock() }
        let previous = max(0, userDefaults.integer(forKey: key))
        let next = previous + 1
        userDefaults.set(next, forKey: key)
        return next
    }

    func string(forKey key: String) -> String? {
        lock.lock()
        defer { lock.unlock() }
        return clean(userDefaults.string(forKey: key))
    }

    func setString(_ value: String, forKey key: String) {
        lock.lock()
        userDefaults.set(value, forKey: key)
        lock.unlock()
    }

    private func clean(_ value: String?) -> String? {
        guard let value else { return nil }
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }

    private func parseISOTimestamp(_ value: String) -> Date? {
        let fractional = ISO8601DateFormatter()
        fractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let date = fractional.date(from: value) {
            return date
        }
        let wholeSeconds = ISO8601DateFormatter()
        wholeSeconds.formatOptions = [.withInternetDateTime]
        return wholeSeconds.date(from: value)
    }

    private func localTimestamp(for utcTimestamp: String, fallback: Date) -> String {
        let date = parseISOTimestamp(utcTimestamp) ?? fallback
        return GameAlgoEventBatchUploader.localTimestamp(date)
    }
}
