extends Node

## TapTap H5 (Godot Web export) bridge backed by `@gamepropel/sdk-taptap-h5`.
##
## On Web exports (`OS.has_feature("web")`), include
## `res://addons/gamealgo/web/gamealgo_taptap_h5_bridge.js` in the HTML5 export
## template (`HTML / Head Include`), then instantiate or autoload this node and
## call `configure(...)`. All cross-boundary calls pass JSON strings over
## `JavaScriptBridge` so nested Dictionaries/Arrays never lose types and the
## single persistent callback stays strongly referenced on this Node.

signal sdk_ready(ready: bool, snapshot: Dictionary)
signal config_refreshed(config: Dictionary)
signal assignment_updated(assignment: Dictionary)
signal reward_ad_closed(result: Dictionary)
signal reward_ad_error(error: Dictionary)
signal sdk_log(message: String)

const BRIDGE_GLOBAL_NAME := "__gameAlgoGodotBridge"
const DEFAULT_BASE_URL := "https://game-algo-sdk.dictapis.cn"

var last_error := ""
var status := "unconfigured"

var _bridge: Variant = null
var _is_mock_bridge := false
var _js_receiver: Variant = null
var _req_seq := 0
var _pending_calls: Dictionary = {}
var _initialized := false


class PendingCall:
	extends RefCounted

	signal completed(response: Dictionary)

	var done := false
	var result: Dictionary = {}

	func resolve(response: Dictionary) -> void:
		if done:
			return
		done = true
		result = response
		completed.emit(response)


static func is_web_runtime() -> bool:
	return OS.has_feature("web")


func _exit_tree() -> void:
	close()


func configure(options: Dictionary) -> bool:
	last_error = ""
	var injected_bridge: Variant = options.get("js_bridge", null)
	if injected_bridge != null:
		_bridge = injected_bridge
		_is_mock_bridge = true
		if _bridge.has_method("setReceiver"):
			_bridge.call("setReceiver", Callable(self, "_on_js_message"))
	else:
		_is_mock_bridge = false
		if not is_web_runtime():
			last_error = "web_runtime_required"
			status = "unsupported"
			return false
		_bridge = JavaScriptBridge.get_interface(BRIDGE_GLOBAL_NAME)
		if _bridge == null:
			last_error = "js_bridge_not_loaded"
			status = "unconfigured"
			return false
		# Keep strong reference on this Node so Godot never GCs the JS callback.
		_js_receiver = JavaScriptBridge.create_callback(Callable(self, "_on_js_message"))
		_bridge.setReceiver(_js_receiver)

	var init_payload := options.duplicate(true)
	init_payload.erase("js_bridge")
	if not init_payload.has("base_url") and not init_payload.has("baseUrl"):
		init_payload["base_url"] = DEFAULT_BASE_URL
	if not init_payload.has("app_version") and not init_payload.has("appVersion"):
		var project_version := String(ProjectSettings.get_setting("application/config/version", "")).strip_edges()
		if not project_version.is_empty():
			init_payload["app_version"] = project_version
	if not init_payload.has("godot_version") and not init_payload.has("godotVersion"):
		init_payload["godot_version"] = String(Engine.get_version_info().get("string", ""))

	var res := _call_sync("init", init_payload)
	if not bool(res.get("ok", false)):
		last_error = _error_code(res, "init_failed")
		status = "error"
		_initialized = false
		return false

	_initialized = true
	status = "configured"
	return true


func is_initialized() -> bool:
	if not _initialized or _bridge == null:
		return false
	var res := _call_sync("is_initialized", {})
	return bool(res.get("ok", false)) and bool(res.get("data", false))


func wait_for_ready(timeout_ms: int = 5000) -> Dictionary:
	return await _call_async("wait_for_ready", {"timeout_ms": timeout_ms})


func fetch_config(options: Dictionary = {}) -> Dictionary:
	return await _call_async("fetch_config", options)


func refresh(force_refresh: bool = true) -> Dictionary:
	return await _call_async("refresh", {"force_refresh": force_refresh})


func fetch_config_file(file_name: String) -> Dictionary:
	return await _call_async("fetch_config_file", {"name": file_name})


func get_live_ops_state(options: Dictionary = {}) -> Dictionary:
	return await _call_async("get_live_ops_state", {"options": options})


func sync_live_ops_player(profile: Dictionary, options: Dictionary = {}) -> Dictionary:
	return await _call_async("sync_live_ops_player", {"body": profile, "options": options})


func list_live_ops_mail(options: Dictionary = {}) -> Dictionary:
	return await _call_async("list_live_ops_mail", {"options": options})


func claim_live_ops_mail(mail_id: String, options: Dictionary = {}) -> Dictionary:
	return await _call_async("claim_live_ops_mail", {"mailId": mail_id, "options": options})


func redeem_live_ops_code(code: String, options: Dictionary = {}) -> Dictionary:
	return await _call_async("redeem_live_ops_code", {"code": code, "options": options})


func submit_live_ops_feedback(input: Dictionary, options: Dictionary = {}) -> Dictionary:
	return await _call_async("submit_live_ops_feedback", {"body": input, "options": options})


func record_live_ops_ledger(entry: Dictionary, options: Dictionary = {}) -> Dictionary:
	return await _call_async("record_live_ops_ledger", {"body": entry, "options": options})


func report_live_ops_crash(crash: Dictionary) -> Dictionary:
	return await _call_async("report_live_ops_crash", {"body": crash})


func snapshot() -> Dictionary:
	var res := _call_sync("snapshot", {})
	if bool(res.get("ok", false)) and res.get("data") is Dictionary:
		return res["data"] as Dictionary
	return {}


func assignment_for_key(key: String) -> Dictionary:
	var res := _call_sync("assignment_for_key", {"key": key})
	if bool(res.get("ok", false)) and res.get("data") is Dictionary:
		return res["data"] as Dictionary
	return {}


func get_config_file(file_name: String) -> Dictionary:
	var res := _call_sync("get_config_file", {"name": file_name})
	if bool(res.get("ok", false)) and res.get("data") is Dictionary:
		return res["data"] as Dictionary
	return {}


func user_identity(explicit_user_id: String = "") -> Dictionary:
	var payload := {}
	if not explicit_user_id.strip_edges().is_empty():
		payload["user_id"] = explicit_user_id.strip_edges()
	return await _call_async("user_identity", payload)


func identify(options: Dictionary) -> Dictionary:
	return _call_sync("identify", options)


func new_session(session_id: String = "") -> String:
	var payload := {}
	if not session_id.strip_edges().is_empty():
		payload["session_id"] = session_id.strip_edges()
	var res := _call_sync("new_session", payload)
	if bool(res.get("ok", false)) and res.get("data") is Dictionary:
		return String((res["data"] as Dictionary).get("sessionId", ""))
	return ""


func current_session_id() -> String:
	var res := _call_sync("current_session_id", {})
	return String(res.get("data", "")) if bool(res.get("ok", false)) else ""


func current_context_id() -> String:
	var res := _call_sync("current_context_id", {})
	return String(res.get("data", "")) if bool(res.get("ok", false)) else ""


func get_foreground_time_ms() -> int:
	var res := _call_sync("get_foreground_time_ms", {})
	return int(res.get("data", 0)) if bool(res.get("ok", false)) else 0


func track(event_type: String, payload: Dictionary = {}) -> bool:
	return _call_sync_bool("track", {"event_type": event_type, "payload": payload})


func track_level_start(payload: Dictionary = {}) -> bool:
	return _call_sync_bool("track_level_start", {"payload": payload})


func track_level_end(payload: Dictionary = {}) -> bool:
	return _call_sync_bool("track_level_end", {"payload": payload})


func track_milestone(milestone_type: String, milestone_point: String, payload: Dictionary = {}) -> bool:
	return _call_sync_bool("track_milestone", {
		"milestone_type": milestone_type,
		"milestone_point": milestone_point,
		"payload": payload,
	})


func track_ad_offer(ad_placement_id: String, payload: Dictionary = {}) -> bool:
	return _call_sync_bool("track_ad_offer", {
		"ad_placement_id": ad_placement_id,
		"payload": payload,
	})


func track_ad_fail(ad_placement_id: String, reason: String = "unknown", payload: Dictionary = {}) -> bool:
	return _call_sync_bool("track_ad_fail", {
		"ad_placement_id": ad_placement_id,
		"reason": reason,
		"payload": payload,
	})


func track_ad_placement(
	ad_placement_id: String,
	revenue: float = 0.0,
	network: String = "taptap",
	payload: Dictionary = {},
) -> bool:
	return _call_sync_bool("track_ad_placement", {
		"ad_placement_id": ad_placement_id,
		"revenue": revenue,
		"network": network,
		"payload": payload,
	})


func track_purchase(
	product_id: String = "",
	revenue: Variant = null,
	currency: String = "",
	payload: Dictionary = {},
) -> bool:
	var args := {"payload": payload}
	if not product_id.is_empty():
		args["product_id"] = product_id
	if revenue != null:
		args["revenue"] = float(revenue)
	if not currency.is_empty():
		args["currency"] = currency
	return _call_sync_bool("track_purchase", args)


func track_currency(
	currency: String,
	delta: float,
	source: String = "",
	balance_after: Variant = null,
) -> bool:
	var args := {
		"currency": currency,
		"delta": delta,
	}
	if not source.is_empty():
		args["source"] = source
	if balance_after != null:
		args["balance_after"] = float(balance_after)
	return _call_sync_bool("track_currency", args)


func track_currency_gain(
	currency: String,
	amount: float,
	source: String = "",
	balance_after: Variant = null,
) -> bool:
	var args := {
		"currency": currency,
		"amount": amount,
	}
	if not source.is_empty():
		args["source"] = source
	if balance_after != null:
		args["balance_after"] = float(balance_after)
	return _call_sync_bool("track_currency_gain", args)


func track_currency_spend(
	currency: String,
	amount: float,
	balance_after: Variant = null,
) -> bool:
	var args := {
		"currency": currency,
		"amount": amount,
	}
	if balance_after != null:
		args["balance_after"] = float(balance_after)
	return _call_sync_bool("track_currency_spend", args)


func set_page(page_name: String, phase: String = "") -> bool:
	var args := {"page_name": page_name}
	if not phase.is_empty():
		args["phase"] = phase
	return _call_sync_bool("set_page", args)


func set_session_state(patch: Dictionary) -> bool:
	return _call_sync_bool("set_session_state", {"patch": patch})


func clear_session_state(keys: Variant = null) -> bool:
	var args := {}
	if keys is Array:
		args["keys"] = keys
	return _call_sync_bool("clear_session_state", args)


func track_session_end(payload: Dictionary = {}, flush_immediately: bool = true) -> bool:
	return _call_sync_bool("track_session_end", {
		"payload": payload,
		"flush_immediately": flush_immediately,
	})


func preload_ad_space(ad_unit_id: String) -> bool:
	return _call_sync_bool("preload_ad_space", {"ad_unit_id": ad_unit_id})


func show_reward_video_ad(
	ad_placement_id: String,
	ad_unit_id: String,
	payload: Dictionary = {},
	load_timeout_ms: int = 0,
) -> Dictionary:
	var args := {
		"ad_placement_id": ad_placement_id,
		"ad_unit_id": ad_unit_id,
		"payload": payload,
	}
	if load_timeout_ms > 0:
		args["load_timeout_ms"] = load_timeout_ms
	return await _call_async("show_reward_video_ad", args)


func flush() -> Dictionary:
	return await _call_async("flush", {})


func sync_url_attribution(options: Dictionary = {}) -> Dictionary:
	return await _call_async("sync_url_attribution", {"options": options})


func set_attribution(input: Dictionary) -> Dictionary:
	return await _call_async("set_attribution", {"input": input})


func close() -> void:
	if _bridge != null and _initialized:
		_call_sync("close", {})
	_initialized = false
	status = "closed"
	var pending_keys := _pending_calls.keys()
	for req_id: Variant in pending_keys:
		var pending: PendingCall = _pending_calls[req_id]
		_pending_calls.erase(req_id)
		if pending != null:
			pending.resolve({
				"ok": false,
				"error": {"code": "closed", "message": "GameAlgo TapTap H5 bridge closed"},
			})
	if _bridge != null:
		if _is_mock_bridge:
			if _bridge.has_method("setReceiver"):
				_bridge.call("setReceiver", null)
		elif is_web_runtime():
			_bridge.setReceiver(null)
	_is_mock_bridge = false
	_js_receiver = null
	_bridge = null


func _call_sync_bool(method: String, args: Dictionary) -> bool:
	var res := _call_sync(method, args)
	return bool(res.get("ok", false)) and bool(res.get("data", false))


func _call_sync(method: String, args: Dictionary) -> Dictionary:
	if _bridge == null:
		last_error = "not_configured"
		return {"ok": false, "error": {"code": "not_configured", "message": "Bridge is not configured"}}
	var encoded := JSON.stringify(args)
	var raw_result: Variant
	if _is_mock_bridge:
		raw_result = _bridge.call("callSync", method, encoded)
	else:
		raw_result = _bridge.callSync(method, encoded)
	var parsed := _decode_json_dict(raw_result)
	if not bool(parsed.get("ok", false)):
		last_error = _error_code(parsed, "bridge_error")
	return parsed


func _call_async(method: String, args: Dictionary) -> Dictionary:
	if _bridge == null:
		last_error = "not_configured"
		return {"ok": false, "error": {"code": "not_configured", "message": "Bridge is not configured"}}
	_req_seq += 1
	var req_id := "req_%d" % _req_seq
	var pending := PendingCall.new()
	_pending_calls[req_id] = pending
	var encoded := JSON.stringify(args)
	if _is_mock_bridge:
		_bridge.call("callAsync", req_id, method, encoded)
	else:
		_bridge.callAsync(req_id, method, encoded)
	if pending.done:
		if not bool(pending.result.get("ok", false)):
			last_error = _error_code(pending.result, "bridge_error")
		return pending.result
	var response: Dictionary = await pending.completed
	if not bool(response.get("ok", false)):
		last_error = _error_code(response, "bridge_error")
	return response


func _on_js_message(args: Array) -> void:
	if args.size() < 3:
		return
	var kind := String(args[0])
	var target_id := String(args[1])
	var payload := _decode_json_dict(args[2])

	if kind == "response":
		if _pending_calls.has(target_id):
			var pending: PendingCall = _pending_calls[target_id]
			_pending_calls.erase(target_id)
			if pending != null:
				pending.resolve(payload)
		return

	if kind == "event":
		match target_id:
			"sdk_ready":
				var snap: Dictionary = payload["snapshot"] if payload.get("snapshot") is Dictionary else {}
				sdk_ready.emit(bool(payload.get("ready", false)), snap)
			"config_refreshed":
				var cfg: Dictionary = payload["config"] if payload.get("config") is Dictionary else {}
				config_refreshed.emit(cfg)
			"assignment_updated":
				var assignment: Dictionary = payload["assignment"] if payload.get("assignment") is Dictionary else {}
				assignment_updated.emit(assignment)
			"reward_ad_closed":
				reward_ad_closed.emit(payload)
			"reward_ad_error":
				var err: Dictionary = payload["error"] if payload.get("error") is Dictionary else payload
				reward_ad_error.emit(err)
			"sdk_log":
				sdk_log.emit(String(payload.get("message", "")))


func _decode_json_dict(raw: Variant) -> Dictionary:
	if raw is Dictionary:
		return raw as Dictionary
	if not raw is String:
		return {"ok": false, "error": {"code": "invalid_json", "message": "Bridge returned non-string payload"}}
	var text := String(raw)
	if text.is_empty():
		return {"ok": false, "error": {"code": "empty_response", "message": "Bridge returned empty response"}}
	var parser := JSON.new()
	if parser.parse(text) != OK or not parser.data is Dictionary:
		return {"ok": false, "error": {"code": "invalid_json", "message": "Failed to parse bridge JSON"}}
	return parser.data as Dictionary


func _error_code(response: Dictionary, fallback: String) -> String:
	var err: Variant = response.get("error", null)
	if err is Dictionary:
		var code := String((err as Dictionary).get("code", "")).strip_edges()
		if not code.is_empty():
			return code
	return fallback
