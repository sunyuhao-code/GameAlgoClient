import Foundation
import GameAlgoSDK

private struct CocosInitOptions: Decodable {
    let baseUrl: String
    let gameKey: String
    let appVersion: String?
    let accountUserId: String?
    let accountUserCreatedAt: String?
    let experimentIntegrationVersion: Int?
    let isDebug: Bool?
    let isOldUser: Bool?
    let enableLogging: Bool?
    let device: [String: JSONValue]?
}

private struct CocosBridgeRequest: Decodable {
    let id: String?
    let method: String
    let args: [String: JSONValue]
}

private enum CocosBridgeError: LocalizedError {
    case invalid(String)
    var errorDescription: String? {
        switch self {
        case .invalid(let message): return message
        }
    }
}

private final class CocosBridgeCore: @unchecked Sendable {
    static let shared = CocosBridgeCore()

    private let lock = NSLock()
    private var sdk: GameAlgoSDK?
    private var session = ""
    private var device: [String: JSONValue] = [:]
    private var debug = false

    func initialize(_ options: CocosInitOptions) throws -> JSONValue {
        guard let integrationVersion = options.experimentIntegrationVersion, integrationVersion > 0 else {
            throw CocosBridgeError.invalid("experimentIntegrationVersion must be a positive integer")
        }
        guard options.gameKey.hasPrefix("ga_live_"),
              let url = URL(string: options.baseUrl),
              let scheme = url.scheme,
              ["https", "http"].contains(scheme),
              url.host != nil,
              url.user == nil,
              url.password == nil,
              url.query == nil,
              url.fragment == nil else {
            throw CocosBridgeError.invalid("Valid client key and HTTP(S) URL are required")
        }
        lock.lock(); defer { lock.unlock() }
        guard sdk == nil else { throw CocosBridgeError.invalid("GamePropel is already initialized") }

        session = UUID().uuidString
        device = options.device ?? [:]
        device["runtime"] = .string("cocos")
        debug = options.isDebug ?? false

        let instance = GameAlgoSDK(
            gameKey: options.gameKey,
            baseURL: url,
            appVersion: options.appVersion,
            accountUserId: options.accountUserId,
            accountUserCreatedAt: options.accountUserCreatedAt,
            experimentIntegrationVersion: integrationVersion,
            platform: .ios,
            sessionId: session,
            device: device,
            isDebug: debug,
            isOldUser: options.isOldUser,
            logger: options.enableLogging == true ? GameAlgoLoggers.console : nil
        )
        sdk = instance
        return .object([
            "userId": .string(instance.userId),
            "sessionId": .string(session),
            "isReady": .bool(instance.snapshotValue().config != nil),
            "nativeSdkVersion": .string(GameAlgoSDK.defaultSDKVersion)
        ])
    }

    private func state() throws -> (GameAlgoSDK, String, [String: JSONValue], Bool) {
        lock.lock(); defer { lock.unlock() }
        guard let sdk else { throw CocosBridgeError.invalid("Initialize GamePropel first") }
        return (sdk, session, device, debug)
    }

    func foregroundTimeMs() -> Int64 {
        (try? state().0.getForegroundTimeMs()) ?? 0
    }

    func read(_ request: CocosBridgeRequest) throws -> JSONValue {
        let (sdk, session, _, _) = try state()
        let args = request.args
        switch request.method {
        case "identity":
            return .object([
                "userId": .string(sdk.userId),
                "sessionId": .string(session),
                "isReady": .bool(sdk.snapshotValue().config != nil),
                "nativeSdkVersion": .string(GameAlgoSDK.defaultSDKVersion)
            ])
        case "config":
            return sdk.config.value(
                args["path"]?.stringValue ?? "",
                default: args["fallback"] ?? .null,
                fileName: args["fileName"]?.stringValue
            )
        case "strategyConfig":
            return sdk.executor(try required(args, "strategy")).value(
                args["path"]?.stringValue ?? "",
                default: args["fallback"] ?? .null
            )
        case "assignment":
            return try sdk.executor(try required(args, "strategy")).assignment().map(encodeJson) ?? .null
        default:
            throw CocosBridgeError.invalid("Unsupported read operation: \(request.method)")
        }
    }

    func perform(_ request: CocosBridgeRequest) async throws -> JSONValue {
        let (sdk, _, device, debug) = try state()
        let args = request.args
        let payload = args["payload"] ?? .object([:])
        switch request.method {
        case "ready":
            let milliseconds = args["timeoutMs"]?.doubleValue ?? 5000
            guard milliseconds >= 0 else { throw CocosBridgeError.invalid("Invalid timeout") }
            return .bool(await sdk.waitForReady(timeout: milliseconds / 1000))
        case "refresh":
            _ = try await sdk.fetchConfig(
                device: device,
                isDebug: debug,
                forceRefresh: args["forceRefresh"]?.boolValue ?? false
            )
        case "newSession":
            let requested = args["sessionId"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines)
            let next = requested.flatMap { $0.isEmpty ? nil : $0 }
            if let next, next == (await sdk.tracker.currentSessionId()) { return .null }
            if let next { await sdk.tracker.newSession(next) } else { await sdk.tracker.newSession() }
            updateSession(await sdk.tracker.currentSessionId())
            _ = try await sdk.fetchConfig(device: device, isDebug: debug, forceRefresh: true)
        case "flush":
            await sdk.tracker.flush()
        case "event":
            return .bool(sdk.tracker.trackEvent(try required(args, "name"), payload: payload))
        case "levelStart":
            return .bool(sdk.tracker.trackLevelStart(payload: payload))
        case "levelEnd":
            return .bool(sdk.tracker.trackLevelEnd(payload: payload))
        case "sessionEnd":
            return .bool(await sdk.tracker.trackSessionEnd(payload: payload))
        case "setPage":
            let pageId = try required(args, "pageId")
            if args["phaseProvided"]?.boolValue == true {
                sdk.tracker.setPage(pageId, phase: args["phase"]?.stringValue)
            } else {
                sdk.tracker.setPage(pageId)
            }
        case "setSessionState":
            if let patch = args["patch"]?.objectValue {
                sdk.tracker.setSessionState(patch)
            }
        case "clearSessionState":
            if let array = args["keys"]?.arrayValue {
                sdk.tracker.clearSessionState(array.compactMap(\.stringValue))
            } else {
                sdk.tracker.clearSessionState(nil)
            }
        case "setDebug":
            let nextDebug = args["isDebug"]?.boolValue ?? false
            updateDebug(nextDebug)
            sdk.tracker.setDebug(nextDebug)
        case "milestone":
            return .bool(sdk.tracker.trackMilestone(
                type: try required(args, "type"),
                point: try required(args, "point"),
                payload: payload
            ))
        case "ad":
            return .bool(sdk.tracker.trackAdPlacement(
                args["adPlacementId"]?.stringValue ?? "",
                revenue: args["revenue"]?.doubleValue ?? 0,
                network: args["network"]?.stringValue,
                payload: payload
            ))
        case "purchase":
            return .bool(sdk.tracker.trackPurchase(
                productId: try required(args, "productId"),
                revenue: args["revenue"]?.doubleValue ?? 0,
                currency: try required(args, "currency"),
                payload: payload
            ))
        case "attribution":
            let response = try await sdk.setAttribution(
                provider: try required(args, "provider"),
                attribution: args["attribution"] ?? .object([:])
            )
            return try encodeJson(response)
        case "adjustParams":
            var params: [String: JSONValue] = [:]
            sdk.configureAdjustServerCallbackParams { key, value in
                params[key] = .string(value)
            }
            return .object(params)
        case "identifier":
            let type = try required(args, "type").lowercased()
            let value = args["value"]?.stringValue ?? ""
            let at = args["observedAt"]?.stringValue
            switch type {
            case "adjustadid":
                return try await encodeJson(sdk.setAdjustAdid(value, observedAt: at))
            case "firebaseappinstanceid":
                return try await encodeJson(sdk.setFirebaseAppInstanceId(value, observedAt: at))
            case "idfa":
                return try await encodeJson(sdk.setIdfa(value, observedAt: at))
            case "idfv":
                return try await encodeJson(sdk.setIdfv(value, observedAt: at))
            default:
                throw CocosBridgeError.invalid("This identifier is unavailable on iOS: \(type)")
            }
        case "caid":
            guard let array = args["values"]?.arrayValue else {
                throw CocosBridgeError.invalid("CAID values are required")
            }
            let values = try array.map { item -> GameAlgoCaid in
                guard let object = item.objectValue else {
                    throw CocosBridgeError.invalid("Invalid CAID entry")
                }
                return GameAlgoCaid(
                    caid: try required(object, "caid"),
                    version: try required(object, "version")
                )
            }
            return try await encodeJson(sdk.setCaid(values, observedAt: args["observedAt"]?.stringValue))
        case "execute":
            guard let result = sdk.executor(try required(args, "strategy")).execute(args["state"] ?? .null) else {
                return .null
            }
            return .object([
                "payload": result.payload,
                "diagnostics": result.diagnostics,
                "assignment": try encodeJson(result.assignment)
            ])
        case "ddaRecord":
            sdk.dda(try required(args, "strategy")).recordBehavior(
                try required(args, "behavior"),
                amount: args["amount"]?.doubleValue ?? 1
            )
        case "ddaComplete":
            sdk.dda(try required(args, "strategy")).completeStep(args["stepId"]?.stringValue)
        case "ddaReset":
            sdk.dda(try required(args, "strategy")).reset(scope: args["scope"]?.stringValue ?? "all")
        case "ddaDecide":
            let result = sdk.dda(try required(args, "strategy")).decide(context: args["context"] ?? .null)
            return .object([
                "adjustment": .string(result.adjustment.rawValue),
                "payload": result.payload,
                "diagnostics": result.diagnostics,
                "isFallback": .bool(result.isFallback),
                "assignment": try result.assignment.map(encodeJson) ?? .null
            ])
        default:
            throw CocosBridgeError.invalid("Unsupported operation: \(request.method)")
        }
        return .null
    }

    private func updateSession(_ value: String) {
        lock.lock(); session = value; lock.unlock()
    }

    private func updateDebug(_ value: Bool) {
        lock.lock(); debug = value; lock.unlock()
    }
}

private func required(_ args: [String: JSONValue], _ key: String) throws -> String {
    guard let value = args[key]?.stringValue,
          !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
        throw CocosBridgeError.invalid("\(key) is required")
    }
    return value
}

private func encodeJson<T: Encodable>(_ value: T) throws -> JSONValue {
    try JSONDecoder().decode(JSONValue.self, from: JSONEncoder().encode(value))
}

private func decodeJson<T: Decodable>(_ raw: String, as type: T.Type) throws -> T {
    guard let data = raw.data(using: .utf8) else {
        throw CocosBridgeError.invalid("Invalid UTF-8 request")
    }
    return try JSONDecoder().decode(type, from: data)
}

private func envelope(_ id: String? = nil, result: JSONValue = .null, error: Error? = nil) -> String {
    var fields: [String: JSONValue] = [
        "id": id.map(JSONValue.string) ?? .null,
        "ok": .bool(error == nil)
    ]
    if let error {
        fields["error"] = .string(error.localizedDescription)
    } else {
        fields["result"] = result
    }
    guard let data = try? JSONEncoder().encode(JSONValue.object(fields)),
          let encoded = String(data: data, encoding: .utf8) else {
        return "{\"ok\":false,\"error\":\"Native bridge encoding failed\"}"
    }
    return encoded
}

/// Objective-C entry points consumed by GamePropelCocosBridgeObjC.mm.
@objc(GamePropelCocosBridgeSwift)
public final class GamePropelCocosBridgeSwift: NSObject {
    @objc public static func initialize(_ input: String) -> String {
        do {
            return envelope(result: try CocosBridgeCore.shared.initialize(decodeJson(input, as: CocosInitOptions.self)))
        } catch {
            return envelope(error: error)
        }
    }

    @objc public static func read(_ input: String) -> String {
        do {
            return envelope(result: try CocosBridgeCore.shared.read(decodeJson(input, as: CocosBridgeRequest.self)))
        } catch {
            return envelope(error: error)
        }
    }

    @objc public static func getForegroundTimeMs() -> String {
        String(CocosBridgeCore.shared.foregroundTimeMs())
    }

    @objc public static func send(_ input: String, completion: @escaping @Sendable (String) -> Void) {
        do {
            let request = try decodeJson(input, as: CocosBridgeRequest.self)
            Task {
                do {
                    completion(envelope(request.id, result: try await CocosBridgeCore.shared.perform(request)))
                } catch {
                    completion(envelope(request.id, error: error))
                }
            }
        } catch {
            completion(envelope(error: error))
        }
    }
}
