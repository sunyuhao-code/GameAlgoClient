extends SceneTree

## Headless GDScript contract tests for the Godot TapTap H5 JavaScriptBridge adapter.
## Exercises configure, JSON sync/async dispatch, callback retention, signal emission,
## rewarded video ad outcome bridging, and clean close() without requiring a browser.

const TapTapH5 := preload("res://addons/gamealgo/gamealgo_taptap_h5.gd")

var _failed := 0


class MockJsBridge:
	extends RefCounted

	var receiver: Callable = Callable()
	var sync_calls: Array = []
	var async_calls: Array = []
	var closed := false
	var initialized := false

	func setReceiver(cb: Variant) -> bool:
		if cb is Callable:
			receiver = cb as Callable
			return true
		receiver = Callable()
		return false

	func callSync(method: String, args_json: String) -> String:
		var parser := JSON.new()
		var parsed: Variant = {}
		if parser.parse(args_json) == OK:
			parsed = parser.data
		sync_calls.append({"method": method, "args": parsed})
		match method:
			"init":
				if String((parsed as Dictionary).get("game_key", "")).is_empty():
					return JSON.stringify({"ok": false, "error": {"code": "invalid_game_key", "message": "missing key"}})
				initialized = true
				return JSON.stringify({"ok": true, "data": {"initialized": true, "platform": "web", "sessionId": "sess_1"}})
			"is_initialized":
				return JSON.stringify({"ok": true, "data": initialized})
			"assignment_for_key":
				return JSON.stringify({"ok": true, "data": {"key": "shop", "variant": "treatment"}})
			"current_session_id":
				return JSON.stringify({"ok": true, "data": "sess_1"})
			"current_context_id":
				return JSON.stringify({"ok": true, "data": "ctx_1"})
			"get_foreground_time_ms":
				return JSON.stringify({"ok": true, "data": 4200})
			"close":
				closed = true
				initialized = false
				return JSON.stringify({"ok": true, "data": true})
			_:
				return JSON.stringify({"ok": true, "data": true})

	func callAsync(req_id: String, method: String, args_json: String) -> void:
		var parser := JSON.new()
		var parsed: Variant = {}
		if parser.parse(args_json) == OK:
			parsed = parser.data
		async_calls.append({"req_id": req_id, "method": method, "args": parsed})
		if not receiver.is_valid():
			return
		match method:
			"wait_for_ready":
				receiver.call(["response", req_id, JSON.stringify({"ok": true, "data": {"ready": true, "snapshot": {"config": {"contextId": "ctx_1"}}}})])
			"show_reward_video_ad":
				receiver.call(["event", "reward_ad_closed", JSON.stringify({"closed": true, "isEnded": true})])
				receiver.call(["response", req_id, JSON.stringify({"ok": true, "data": {"closed": true, "isEnded": true}})])
			"flush":
				receiver.call(["response", req_id, JSON.stringify({"ok": true, "data": {"flushed": true}})])
			_:
				receiver.call(["response", req_id, JSON.stringify({"ok": true, "data": {}})])

	func emit_event(event_name: String, payload: Dictionary) -> void:
		if receiver.is_valid():
			receiver.call(["event", event_name, JSON.stringify(payload)])


func _check(condition: bool, message: String) -> void:
	if not condition:
		push_error("FAIL: " + message)
		_failed += 1


func _init() -> void:
	call_deferred("_run")


func _run() -> void:
	# 1. Non-web runtime without injected bridge fails closed
	var unsupported := TapTapH5.new()
	root.add_child(unsupported)
	if not TapTapH5.is_web_runtime():
		var ok_non_web := unsupported.configure({"game_key": "ga_live_1", "experiment_integration_version": 1})
		_check(not ok_non_web and unsupported.last_error == "web_runtime_required", "non-web runtime must fail closed")
	unsupported.queue_free()

	# 2. Full sync/async/signal lifecycle with mock js_bridge
	var mock := MockJsBridge.new()
	var sdk := TapTapH5.new()
	root.add_child(sdk)

	var seen_ready := []
	var seen_config := []
	var seen_ad := []
	sdk.sdk_ready.connect(func(ready: bool, snap: Dictionary) -> void: seen_ready.append({"ready": ready, "snap": snap}))
	sdk.config_refreshed.connect(func(cfg: Dictionary) -> void: seen_config.append(cfg))
	sdk.reward_ad_closed.connect(func(res: Dictionary) -> void: seen_ad.append(res))

	var configured := sdk.configure({
		"js_bridge": mock,
		"game_key": "ga_live_godot_h5",
		"experiment_integration_version": 1,
	})
	_check(configured, "configure with mock js_bridge should succeed")
	_check(sdk.is_initialized(), "is_initialized should be true")

	var init_call: Dictionary = mock.sync_calls[0]
	_check(init_call["method"] == "init", "first sync call must be init")
	_check(String((init_call["args"] as Dictionary).get("base_url", "")) == TapTapH5.DEFAULT_BASE_URL, "default base_url applied")
	_check(not String((init_call["args"] as Dictionary).get("godot_version", "")).is_empty(), "godot_version attached")

	# Push events from JS
	mock.emit_event("sdk_ready", {"ready": true, "snapshot": {"config": {"contextId": "ctx_1"}}})
	mock.emit_event("config_refreshed", {"config": {"contextId": "ctx_1"}})
	_check(seen_ready.size() == 1 and bool(seen_ready[0]["ready"]), "sdk_ready signal emitted")
	_check(seen_config.size() == 1 and String(seen_config[0].get("contextId", "")) == "ctx_1", "config_refreshed signal emitted")

	# Sync getters & tracking
	_check(String(sdk.assignment_for_key("shop").get("variant", "")) == "treatment", "assignment_for_key decoded")
	_check(sdk.current_session_id() == "sess_1", "current_session_id decoded")
	_check(sdk.current_context_id() == "ctx_1", "current_context_id decoded")
	_check(sdk.get_foreground_time_ms() == 4200, "get_foreground_time_ms decoded")
	_check(sdk.set_page("战斗页", "gameplay"), "set_page returns true")
	_check(sdk.track_level_start({"level": 1}), "track_level_start returns true")
	_check(sdk.track_currency_gain("gold", 100, "level_reward", 500), "track_currency_gain returns true")
	_check(sdk.track_ad_offer("gap_0123456789abcdef0123456789abcdef", {"level": 1}), "track_ad_offer returns true")

	# Async calls
	var ready_res: Dictionary = await sdk.wait_for_ready(2000)
	_check(bool(ready_res.get("ok", false)), "wait_for_ready resolves ok")
	var ad_res: Dictionary = await sdk.show_reward_video_ad("gap_0123456789abcdef0123456789abcdef", "unit_1", {"level": 1})
	_check(bool(ad_res.get("ok", false)) and bool((ad_res.get("data", {}) as Dictionary).get("isEnded", false)), "show_reward_video_ad resolves isEnded")
	_check(seen_ad.size() == 1, "reward_ad_closed signal emitted")
	var flush_res: Dictionary = await sdk.flush()
	_check(bool(flush_res.get("ok", false)), "flush resolves ok")

	sdk.close()
	_check(mock.closed and not sdk.is_initialized(), "close shuts down bridge cleanly")
	sdk.queue_free()

	if _failed > 0:
		print("RESULT: FAIL (%d failures)" % _failed)
		quit(1)
		return
	print("RESULT: PASS (godot_taptap_h5_contracts)")
	quit(0)
