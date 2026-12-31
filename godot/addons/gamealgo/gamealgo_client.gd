extends Node

const GameAlgoUtil := preload("res://addons/gamealgo/gamealgo_util.gd")
const GameAlgoHttpTransport := preload("res://addons/gamealgo/internal/http_transport.gd")
const GameAlgoAsyncJsonDecoder := preload("res://addons/gamealgo/internal/async_json_decoder.gd")
const GameAlgoJsonStore := preload("res://addons/gamealgo/internal/json_store.gd")
const GameAlgoEventTracker := preload("res://addons/gamealgo/gamealgo_tracker.gd")
const GameAlgoExperimentExecutor := preload("res://addons/gamealgo/gamealgo_executor.gd")

signal sdk_ready(used_cached_snapshot: bool)
signal config_refreshed(config: Dictionary)
signal assignment_received(key: String, value: Variant, generation: int)
signal assignment_updated(assignment: Dictionary, generation: int)
signal request_failed(code: String)
signal startup_completed(success: bool)
## Emitted for every SDK log line, whatever the logger is set to. Godot
## redirects stdio on iOS, so print() never reaches simctl or the Xcode
## console there; this signal is how an iOS host gets the same information.
signal sdk_log(message: String)

const SDK_VERSION := "2.7.0"
# The Protocol v1 client is platform-neutral. Storage and script execution are
# injected capabilities; no native runtime is required.
## Godot exports to five targets, but GameAlgo only accepts the two mobile
## platforms. A desktop build is refused here rather than sending a value the
## server rejects with 400.
const ALLOWED_PLATFORMS := ["android", "ios"]
const DEFAULT_PRELOAD := "all"
const DEFAULT_SESSION_IDLE_TIMEOUT_MS := 30 * 60 * 1000

var tracker := GameAlgoEventTracker.new()
var last_error := ""
var status := "unconfigured"

var _game_key := ""
var _base_url := ""
var _platform := "rest"
var _sdk_version := SDK_VERSION
var _app_version := ""
var _account_user_id := ""
var _account_user_created_at := ""
var _integration_version := 0
var _is_debug := false
var _is_old_user: Variant = null
var _timezone := "UTC"
var _device: Dictionary = {}
var _preload: Variant = DEFAULT_PRELOAD
var _storage: Variant
var _transport: Variant
var _json_decoder: Variant
var _runtime: Variant
var _event_backend: Variant
var _identity: Dictionary = {}
var _snapshot: Dictionary = {}
var _namespace := ""
var _snapshot_key := ""
var _session_seq_key := ""
var _session_seq := 0
var _session_idle_timeout_ms := DEFAULT_SESSION_IDLE_TIMEOUT_MS
var _background_paused_ticks_ms := -1
var _started := false
var _startup_finished := false
var _startup_success := false
var _ready := false
var _refreshing := false
var _generation := 0
var _cached_request_fingerprint := ""
var _cached_expiry_unix := 0.0
var _prepared_script_hashes: Dictionary = {}
## A Callable taking one String, or null to silence the SDK.
var _logger: Variant = null
var _reported_idfv := false
# Original config request envelopes survive session changes and process death.
var _pending_configs: Dictionary = {}
var _recovered_contexts: Dictionary = {}
var _config_recovery_enabled := false
var _retry_states: Dictionary = {}
var _pending_scan_in := 0.0
var _pending_scan_elapsed := 0.0
var _pending_work_revision := 0
var _pending_attributions: Dictionary = {}
var _attribution_inflight: Dictionary = {}
var _attribution_allowed := true
var _attribution_generation := 0
var _attribution_clear_required := false


func configure(options: Dictionary) -> bool:
	if _started:
		last_error = "already_started"
		return false
	var game_key := GameAlgoUtil.clean(options.get("game_key", ""))
	var base_url := GameAlgoUtil.clean(options.get("base_url", ""))
	var platform := GameAlgoUtil.clean(options.get("platform", _default_platform())).to_lower()
	var integration: Variant = options.get("experiment_integration_version", 0)
	if not GameAlgoUtil.is_game_key(game_key):
		last_error = "invalid_game_key"
		return false
	if not GameAlgoUtil.is_https_base_url(base_url):
		last_error = "invalid_base_url"
		return false
	if platform not in ALLOWED_PLATFORMS:
		last_error = "invalid_platform"
		return false
	if not integration is int or int(integration) <= 0:
		last_error = "invalid_experiment_integration_version"
		return false
	var device_value: Variant = options.get("device", {})
	if options.has("is_old_user") and not options["is_old_user"] is bool:
		last_error = "invalid_is_old_user"
		return false
	var measurement_value: Variant = options.get("measurement_allowed", false)
	var attribution_value: Variant = options.get("attribution_allowed", true)
	var measurement_resolved_value: Variant = options.get("measurement_resolved", true)
	if not device_value is Dictionary or not GameAlgoUtil.valid_json_value(device_value):
		last_error = "invalid_device"
		return false
	var preload_value: Variant = options.get("preload_config_files", DEFAULT_PRELOAD)
	if not _valid_preload(preload_value):
		last_error = "invalid_preload_config_files"
		return false
	if not attribution_value is bool:
		last_error = "invalid_attribution_allowed"
		return false
	if not measurement_value is bool or not measurement_resolved_value is bool \
			or (bool(measurement_value) and not bool(measurement_resolved_value)):
		last_error = "invalid_measurement_allowed"
		return false
	_game_key = game_key
	_base_url = base_url
	_platform = platform
	_integration_version = int(integration)
	_sdk_version = GameAlgoUtil.clean(options.get("sdk_version", SDK_VERSION))
	if _sdk_version.is_empty():
		_sdk_version = SDK_VERSION
	_app_version = GameAlgoUtil.clean(options.get(
		"app_version", ProjectSettings.get_setting("application/config/version", "")
	))
	_account_user_id = GameAlgoUtil.clean(options.get("account_user_id", ""))
	_account_user_created_at = GameAlgoUtil.clean(options.get("account_user_created_at", ""))
	_is_debug = bool(options.get("is_debug", false))
	_timezone = GameAlgoUtil.clean(options.get("timezone", GameAlgoUtil.timezone_name()))
	if _timezone.is_empty():
		_timezone = "UTC"
	_device = _default_device()
	_device.merge((device_value as Dictionary).duplicate(true), true)
	_preload = preload_value.duplicate(true) if preload_value is Array else preload_value
	if options.has("logger"):
		var logger_value: Variant = options["logger"]
		if logger_value == null:
			_logger = null
		elif logger_value is Callable and (logger_value as Callable).is_valid():
			_logger = logger_value
		else:
			last_error = "invalid_logger"
			return false
	else:
		_logger = _default_logger
	_storage = options.get("storage", null)
	_transport = options.get("transport", null)
	_json_decoder = options.get("json_decoder", null)
	_runtime = options.get("script_runtime", null)
	if not (_storage is Object) or not _storage.has_method("load_json_result") \
			or not _storage.has_method("save_json") or not _storage.has_method("remove"):
		last_error = "invalid_storage"
		return false
	if _transport != null and (not (_transport is Object) or not _transport.has_method("send")):
		last_error = "invalid_transport"
		return false
	if _json_decoder != null and (not (_json_decoder is Object) \
			or not _json_decoder.has_method("decode_dictionary")):
		last_error = "invalid_json_decoder"
		return false
	if _runtime != null and (not (_runtime is Object) or not _runtime.has_method("prepare") \
			or not _runtime.has_method("execute")):
		last_error = "invalid_script_runtime"
		return false
	_identity = _load_or_create_identity(
		GameAlgoUtil.clean(options.get("user_id", "")),
		GameAlgoUtil.clean(options.get("user_created_at", "")),
		GameAlgoUtil.clean(options.get("user_created_local_at", ""))
	)
	if _identity.is_empty():
		if last_error.is_empty():
			last_error = "identity_persistence_failed"
		return false
	_namespace = GameAlgoUtil.sha256_short(
		"%s:%s:%s" % [_base_url, GameAlgoUtil.sha256_text(_game_key), _identity["userId"]]
	)
	_snapshot_key = "snapshot_" + _namespace
	_is_old_user = null
	var old_user_key := "old_user_" + _namespace
	var old_user_state := _load_json_result(old_user_key)
	if old_user_state.get("status") == GameAlgoJsonStore.STATUS_LOADED:
		if not old_user_state.get("value") is bool:
			last_error = "invalid_old_user_state"
			return false
		_is_old_user = old_user_state["value"]
	elif old_user_state.get("status") != GameAlgoJsonStore.STATUS_MISSING:
		last_error = "old_user_state_read_failed"
		return false
	elif options.has("is_old_user"):
		_is_old_user = options["is_old_user"]
		var saved_old_user: Variant = _storage.call("save_json", old_user_key, _is_old_user)
		if not saved_old_user is bool or not saved_old_user:
			last_error = "old_user_state_persistence_failed"
			return false
	var idle_timeout_value: Variant = options.get("session_idle_timeout_ms", DEFAULT_SESSION_IDLE_TIMEOUT_MS)
	_session_idle_timeout_ms = int(idle_timeout_value) \
		if (idle_timeout_value is int or idle_timeout_value is float) and int(idle_timeout_value) > 0 \
		else DEFAULT_SESSION_IDLE_TIMEOUT_MS
	_background_paused_ticks_ms = -1
	_session_seq_key = "session_seq_" + _namespace
	_session_seq = _allocate_initial_session_seq()
	_event_backend = options.get("event_backend", null)
	var native_events_required := _event_backend != null or (
		not options.has("transport") and OS.get_name().to_lower() in ALLOWED_PLATFORMS
	)
	if native_events_required and _event_backend == null:
		if not Engine.has_singleton("GameAlgoRuntime"):
			last_error = "native_event_backend_unavailable"
			return false
		_event_backend = Engine.get_singleton("GameAlgoRuntime")
	if _event_backend != null and not _valid_event_backend(_event_backend):
		last_error = "native_event_backend_unavailable"
		return false
	var tracker_configured := tracker.configure(self, _storage, {
		"storage_key": "events_" + _namespace,
		"milestone_storage_key": "milestones_" + _namespace,
		"event_backend": _event_backend,
		"native_event_storage_path": ProjectSettings.globalize_path(
			"user://gamealgo/events_" + _namespace + ".json"
		),
		"event_endpoint": GameAlgoUtil.endpoint(_base_url, "/v1/events/batch"),
		"game_key": _game_key,
		"max_batch_size": int(options.get("event_max_batch_size", 100)),
		"queue_limit": int(options.get("event_queue_limit", 1000)),
		"flush_interval": float(options.get("event_flush_interval", 30.0)),
		"user_id": _identity["userId"],
		"session_id": GameAlgoUtil.clean(options.get("session_id", "")),
		"session_seq": _session_seq,
		"platform": _platform,
		"sdk_version": _sdk_version,
		"app_version": _app_version,
		"timezone": _timezone,
		"user_created_at": _identity["userCreatedAt"],
		"account_user_id": _account_user_id,
		"is_debug": _is_debug,
		"measurement_allowed": bool(measurement_value),
		"measurement_resolved": bool(measurement_resolved_value),
	})
	if not tracker_configured:
		last_error = "native_event_backend_configuration_failed" \
				if _event_backend != null else "event_storage_cleanup_failed"
		return false
	_pending_work_changed()
	_attribution_allowed = bool(attribution_value)
	if not _restore_pending_requests():
		last_error = "pending_request_storage_read_failed"
		return false
	_prune_pending_configs()
	var config_request_saved := _remember_config_request()
	last_error = "" if config_request_saved else "config_request_persistence_failed"
	status = "configured"
	if not _install_android_lifecycle():
		status = "unconfigured"
		last_error = "android_lifecycle_unavailable"
		return false
	set_process(true)
	_log("userId: %s" % _identity["userId"])
	_log("configured: platform=%s, appVersion=%s, integrationVersion=%d" % [
		_platform, _app_version if not _app_version.is_empty() else "<none>", _integration_version
	])
	return true


func _install_android_lifecycle() -> bool:
	if OS.get_name() != "Android" or _event_backend == null:
		return true
	if not Engine.has_singleton("AndroidRuntime") or not Engine.has_singleton("JavaClassWrapper"):
		return false
	var wrapper := Engine.get_singleton("JavaClassWrapper")
	var bridge: Variant = wrapper.call("wrap", "com.gamealgo.godot.GameAlgoLifecycle")
	if bridge == null:
		return false
	var activity: Variant = Engine.get_singleton("AndroidRuntime").call("getActivity")
	var installed: Variant = bridge.call("install", activity)
	# JavaClassWrapper may expose JNI jboolean as the integer 0/1.
	return bool(installed) if installed is bool or (installed is int and installed in [0, 1]) else false


func start() -> bool:
	if status == "unconfigured":
		last_error = "not_configured"
		return false
	if _started:
		if _startup_finished:
			return _startup_success
		var completed: Array = await startup_completed
		return bool(completed[0])
	_started = true
	var used_cache := _load_cached_snapshot()
	if used_cache:
		_log("cached snapshot loaded")
		_publish_snapshot_assignments()
		_ready = true
		status = "ready_cached"
		sdk_ready.emit(true)
	if tracker.measurement_allowed() and tracker.has_bound_session_end():
		tracker.flush()
	var startup_session := tracker.current_session_id()
	var refreshed := await refresh(true)
	if startup_session != tracker.current_session_id():
		_finish_startup(false)
		return false
	_report_identifier_for_vendor()
	if refreshed:
		if not _ready or not used_cache:
			_ready = true
			sdk_ready.emit(false)
		_finish_startup(true)
		return true
	if used_cache:
		status = "degraded"
		_finish_startup(true)
		return true
	status = "failed"
	_finish_startup(false)
	return false


func _finish_startup(success: bool) -> void:
	_startup_success = success
	_startup_finished = true
	startup_completed.emit(success)


func wait_for_ready(timeout_seconds: float = 5.0) -> bool:
	if _ready:
		return true
	if not _started:
		start()
	if _ready:
		return true
	var timer := get_tree().create_timer(maxf(timeout_seconds, 0.0))
	var result: Array = await _wait_for_ready_or_timeout(timer)
	return bool(result[0])


func _wait_for_ready_or_timeout(timer: SceneTreeTimer) -> Array:
	var completed := false
	var succeeded := false
	var on_ready := func(_cached: bool) -> void:
		completed = true
		succeeded = true
	sdk_ready.connect(on_ready, CONNECT_ONE_SHOT)
	while not completed and timer.time_left > 0.0:
		await get_tree().process_frame
	if sdk_ready.is_connected(on_ready):
		sdk_ready.disconnect(on_ready)
	return [succeeded]


func refresh(force_refresh: bool = false) -> bool:
	if status == "unconfigured":
		last_error = "not_configured"
		return false
	_pending_work_changed()
	_config_recovery_enabled = true
	var request_body := _config_request()
	var fingerprint := _config_fingerprint(request_body)
	if not force_refresh and fingerprint == _cached_request_fingerprint \
			and _cached_expiry_unix > Time.get_unix_time_from_system() \
			and _snapshot.get("config", null) is Dictionary:
		last_error = ""
		_log("config cache hit: %s" % String(_snapshot["config"].get("configVersion", "")))
		return true
	_remember_config_request()
	if _refreshing:
		last_error = "refresh_in_progress"
		return false
	return await _fetch_pending_config(tracker.current_session_id())


func _config_fingerprint(body: Dictionary) -> String:
	var fingerprint_body := body.duplicate(true)
	fingerprint_body.erase("createdLocalAt")
	return GameAlgoUtil.sha256_text(GameAlgoUtil.canonical_json(fingerprint_body))


func _remember_config_request() -> bool:
	var session := tracker.current_session_id()
	if not _pending_configs.has(session):
		_pending_work_changed()
		_pending_configs[session] = _config_request()
	return _persist_config_requests()


func _persist_config_requests() -> bool:
	if _persist_request_queue("config_requests_", _pending_configs):
		return true
	_log("config request persistence failed")
	request_failed.emit("config_request_persistence_failed")
	return false


func _fetch_pending_config(session: String) -> bool:
	# Retry a failed durable write even when the original envelope is already
	# in memory. Never regenerate its timestamps, device, or session identity.
	_persist_config_requests()
	_pending_work_changed()
	_refreshing = true
	var request_body: Dictionary = _pending_configs[session].duplicate(true)
	if session == tracker.current_session_id():
		status = "refreshing"
	_log("fetching config: userId=%s, platform=%s" % [_identity["userId"], _platform])
	var response := await _request_json("POST", "/v1/config", request_body)
	var config := _normalize_config(response.get("value", null)) if bool(response.get("ok", false)) else {}
	if config.is_empty():
		_schedule_retry("config:" + session)
		_pending_work_changed()
		_refreshing = false
		var error := String(response.get("error", "invalid_config_response"))
		if session == tracker.current_session_id():
			last_error = error
			status = "degraded" if _snapshot.get("config", null) is Dictionary else "failed"
		request_failed.emit(error)
		_log("config fetch failed: " + error)
		return false
	# A historical response supplies ownership for its retained events only.
	_calibrate_identity_from_server_time(String(config["serverTime"]))
	_pending_work_changed()
	_recovered_contexts[session] = String(config["contextId"])
	if session == tracker.current_session_id():
		tracker.set_event_quota(config.get("eventQuota", {}))
	if not _bind_pending_config(session):
		_schedule_retry("config:" + session)
	if session != tracker.current_session_id():
		_pending_work_changed()
		_refreshing = false
		return true
	_generation += 1
	_snapshot = {
		"schemaVersion": 1,
		"config": config,
		"configFiles": _snapshot.get("configFiles", {}).duplicate(true),
		"updatedAtUnix": Time.get_unix_time_from_system(),
		"userId": _identity["userId"],
	}
	_log("config fetched: version=%s, experiments=%d, configFiles=%d, ttl=%ds" % [
		String(config["configVersion"]), (config["experiments"] as Array).size(),
		(config["configFiles"] as Array).size(), int(config["ttlSeconds"])
	])
	_cached_request_fingerprint = _config_fingerprint(_config_request())
	_cached_expiry_unix = Time.get_unix_time_from_system() + maxf(float(config["ttlSeconds"]), 0.0)
	var snapshot_saved := _persist_snapshot()
	_prepared_script_hashes.clear()
	var preload_ok := await _preload_config(config)
	_pending_work_changed()
	_refreshing = false
	# new_session() may run while config files are loading. Do not publish stale
	# assignments or ready signals into that new session.
	if session != tracker.current_session_id():
		return true
	_publish_snapshot_assignments()
	for raw_assignment: Variant in config["experiments"]:
		_log("assignment: %s -> %s" % [
			String(raw_assignment.get("key", "")), String(raw_assignment.get("variant", ""))
		])
	var became_ready := not _ready
	_ready = true
	status = "ready" if preload_ok and snapshot_saved else "degraded"
	last_error = "" if preload_ok and snapshot_saved \
		else ("snapshot_persistence_failed" if not snapshot_saved else "preload_failed")
	config_refreshed.emit(config.duplicate(true))
	if _startup_finished:
		_startup_success = true
		if became_ready:
			sdk_ready.emit(false)
	# Offline startup defers IDFV until this session has a real context. Only
	# the current-session path reaches here; historical recovery cannot claim
	# the once-per-startup report. Direct refresh without start stays unchanged.
	if _started:
		_report_identifier_for_vendor()
	return true


func _bind_pending_config(session: String) -> bool:
	var context_id := String(_recovered_contexts[session])
	var events_saved := tracker.bind_session_context(session, context_id)
	for provider: String in _pending_attributions:
		var body: Dictionary = _pending_attributions[provider]
		if String(body["sessionId"]) == session and String(body.get("contextId", "")).is_empty():
			body["contextId"] = context_id
	var attribution_saved := _persist_request_queue("pending_attribution_", _pending_attributions)
	if not events_saved or not attribution_saved or not tracker.measurement_resolved():
		return false
	_pending_work_changed()
	_pending_configs.erase(session)
	_pending_work_changed()
	_recovered_contexts.erase(session)
	_pending_work_changed()
	_retry_states.erase("config:" + session)
	_persist_request_queue("config_requests_", _pending_configs)
	return true


func new_session(session_id: String = "") -> bool:
	if status == "unconfigured":
		last_error = "not_configured"
		return false
	if GameAlgoUtil.clean(session_id) == tracker.current_session_id():
		return true
	if not tracker.new_session(session_id):
		last_error = "session_persistence_failed"
		return false
	_cached_request_fingerprint = ""
	_cached_expiry_unix = 0.0
	_remember_config_request()
	return await refresh(true)


func set_measurement_allowed(allowed: bool) -> bool:
	var ok := tracker.set_measurement_allowed(allowed)
	if ok and allowed and _started and tracker.has_bound_session_end():
		tracker.flush()
	return ok


func assignment_script_ready(assignment: Dictionary) -> bool:
	var script: Variant = assignment.get("script", null)
	if not script is Dictionary or _runtime == null or not _runtime.has_method("execute"):
		return false
	var version_id := GameAlgoUtil.clean(script.get("versionId", ""))
	var hash_value := String(script.get("hash", "")).to_lower()
	var file: Variant = _snapshot.get("configFiles", {}).get("script:" + version_id, null)
	var preparation_key := "%s:%s" % [version_id, hash_value]
	return not version_id.is_empty() and _valid_hash(hash_value) and file is Dictionary \
		and file.get("content", null) is String \
		and _content_matches_hash(String(file["content"]), hash_value) \
		and bool(_prepared_script_hashes.get(preparation_key, false))


func snapshot() -> Dictionary:
	return _snapshot.duplicate(true)


func config_generation() -> int:
	return _generation


func user_identity() -> Dictionary:
	return _identity.duplicate(true)


func assignment_for_key(key: String) -> Dictionary:
	var config: Variant = _snapshot.get("config", null)
	if not config is Dictionary:
		return {}
	for raw_assignment: Variant in config.get("experiments", []):
		if raw_assignment is Dictionary and String(raw_assignment.get("key", "")) == key:
			return (raw_assignment as Dictionary).duplicate(true)
	return {}


func executor(key: String) -> GameAlgoExperimentExecutor:
	return GameAlgoExperimentExecutor.new(self, key)


## Live Ops returns {ok, data} on success. Each player request needs a verified
## cloudToken in options, separate from the JSON payload.
func get_live_ops_state(options: Dictionary = {}) -> Dictionary:
	var platform := String(options.get("platform", _platform)).uri_encode()
	var build := String(options.get("clientBuild", _app_version)).uri_encode()
	var query := "?platform=" + platform + ("&clientBuild=" + build if not build.is_empty() else "")
	return await _live_ops("state" + query, null, {} if options.get("publicOnly", false) else options, false)


func sync_live_ops_player(profile: Dictionary, options: Dictionary = {}) -> Dictionary:
	var body := profile.duplicate()
	body.merge({"platform": _platform, "clientBuild": _app_version})
	return await _live_ops("players/sync", body, options)


func list_live_ops_mail(options: Dictionary = {}) -> Dictionary:
	return await _live_ops("mail", null, options)


func claim_live_ops_mail(mail_id: String, options: Dictionary = {}) -> Dictionary:
	var id := mail_id.strip_edges()
	if id.is_empty() or id == "." or id == "..":
		return {"ok": false, "error": {"code": "invalid_mail_id"}}
	return await _live_ops("mail/" + id.uri_encode() + "/claim", {}, options)


func redeem_live_ops_code(code: String, options: Dictionary = {}) -> Dictionary:
	if code.strip_edges().is_empty():
		return {"ok": false, "error": {"code": "invalid_code"}}
	return await _live_ops("redeem", {"code": code.strip_edges()}, options)


func submit_live_ops_feedback(input: Dictionary, options: Dictionary = {}) -> Dictionary:
	return await _live_ops("feedback", input, options)


func record_live_ops_ledger(entry: Dictionary, options: Dictionary = {}) -> Dictionary:
	return await _live_ops("ledger", entry, options)


func report_live_ops_crash(crash: Dictionary) -> Dictionary:
	return await _live_ops("crashes", crash, {}, false)


func _live_ops(path: String, body: Variant, options: Dictionary, player_required: bool = true) -> Dictionary:
	if _game_key.is_empty():
		return {"ok": false, "error": {"code": "not_configured"}}
	var token := GameAlgoUtil.clean(options.get("cloudToken", ""))
	if player_required and token.is_empty():
		return {"ok": false, "error": {"code": "unauthorized", "status": 401}}
	if body is Dictionary and body.has("cloudToken"):
		return {"ok": false, "error": {"code": "pass_token_separately"}}
	var result := await _request_json("GET" if body == null else "POST", "/v1/liveops/" + path, body, token)
	if not result.ok:
		return {"ok": false, "error": {"code": result.error, "status": result.get("status", 0)}}
	return {"ok": true, "data": result.value}


func fetch_config_file(name: String) -> Dictionary:
	var normalized := _normalize_file_name(name)
	if normalized.is_empty():
		last_error = "invalid_config_file_name"
		return {}
	var response := await _request_raw("GET", "/v1/config-files/" + normalized.uri_encode())
	if not response.get("ok", null) is bool or not response["ok"]:
		last_error = String(response.get("error", "config_file_request_failed"))
		return {}
	var content: Variant = _body_text(response.get("body", PackedByteArray()))
	if content == null:
		last_error = "config_file_invalid_utf8"
		return {}
	var headers: Dictionary = response.get("headers", {})
	var file := {
		"name": normalized,
		"content": String(content),
		"contentType": String(headers.get("content-type", "application/octet-stream")),
		"etag": String(headers.get("etag", "")),
	}
	if not _store_config_file(normalized, file):
		last_error = "config_file_persistence_failed"
		return {}
	last_error = ""
	return file.duplicate(true)


func upload_events(events: Array[Dictionary]) -> Dictionary:
	if events.is_empty() or events.size() > 100:
		return {"ok": false, "accepted": 0, "error": "invalid_event_batch"}
	var response := await _request_json("POST", "/v1/events/batch", {"events": events})
	if not response.get("ok", null) is bool or not response["ok"] \
			or not response.get("value", null) is Dictionary:
		# Config failures already surfaced through request_failed; event uploads
		# were silent, which is the half that matters once a game is live.
		var error := String(response.get("error", "upload_failed"))
		_log("event upload failed: %d events, error=%s" % [events.size(), error])
		request_failed.emit(error)
		return {"ok": false, "accepted": 0, "error": error}
	var result := GameAlgoUtil.event_batch_result(response["value"], events.size())
	if not result["ok"]:
		var error := String(result["error"])
		_log("event upload failed: %d events, error=%s" % [events.size(), error])
		request_failed.emit(error)
	return result


## Starts the event upload before the first await. On Android and iOS the
## default backend then owns the work, so callers may intentionally omit await
## when entering the background. Await it when the ACK result is needed.
func flush(timeout_ms: int = 10000) -> Dictionary:
	return await tracker.flush(timeout_ms)


## Uploads install attribution for one provider. Call it after every attribution
## callback; the SDK keeps the acknowledged hash and skips an unchanged upload,
## so the game does not need to track retry state itself.
func set_attribution(
	provider: String, attribution: Dictionary, options: Dictionary = {}
) -> Dictionary:
	var result := await _queue_attribution(provider, attribution, options)
	last_error = "" if bool(result.get("ok", false)) else String(result.get("error", ""))
	return result


## Advertising attribution is independent of event measurement. Pausing keeps
## already authorized data; explicit revocation also clears pending and ack data.
## An HTTP request already handed to the transport cannot be recalled, but its
## response cannot mutate a later consent generation.
func set_attribution_allowed(allowed: bool, clear_pending: bool = false) -> bool:
	if status == "unconfigured":
		return false
	if allowed and clear_pending:
		return false
	if _attribution_allowed != allowed or clear_pending:
		_attribution_generation += 1
	_pending_work_changed()
	_attribution_allowed = false
	if clear_pending:
		_attribution_clear_required = true
		_pending_work_changed()
		_pending_attributions.clear()
		for key: String in _retry_states.keys():
			if key.begins_with("attribution:"):
				_pending_work_changed()
				_retry_states.erase(key)
	if _attribution_clear_required:
		var pending_cleared := _persist_request_queue("pending_attribution_", {})
		var acks_cleared := _persist_request_queue("attribution_", {})
		if not pending_cleared or not acks_cleared:
			return false
		_attribution_clear_required = false
	_pending_work_changed()
	_attribution_allowed = allowed
	return true


func _queue_attribution(provider: String, attribution: Dictionary, options: Dictionary) -> Dictionary:
	var clean_provider := GameAlgoUtil.clean(provider)
	if clean_provider.is_empty():
		return {"ok": false, "accepted": 0, "error": "invalid_attribution_provider"}
	if status == "unconfigured":
		return {"ok": false, "accepted": 0, "error": "not_configured"}
	if not _attribution_allowed:
		return {"ok": false, "accepted": 0, "error": "attribution_paused"}
	if not GameAlgoUtil.valid_json_value(attribution):
		return {"ok": false, "accepted": 0, "error": "invalid_attribution"}
	var payload := attribution.duplicate(true)
	var status_value := GameAlgoUtil.attribution_status(
		clean_provider, GameAlgoUtil.clean(options.get("status", "")), payload
	)
	var attributed_at := GameAlgoUtil.clean(options.get("attributed_at", ""))
	var hash_value := GameAlgoUtil.clean(options.get("attribution_hash", ""))
	var acknowledged := _attribution_acks()
	var ack: Variant = acknowledged.get(clean_provider)
	var pending: Dictionary = _pending_attributions.get(clean_provider, {})
	if attributed_at.is_empty() and hash_value.is_empty() and not _attribution_inflight.has(clean_provider):
		# Older SDKs acknowledged the empty-time content hash as a string. Do not
		# turn that durable acknowledgement into a new occurrence on upgrade.
		var legacy_content_hash := _attribution_digest(_platform, clean_provider, status_value, payload, "")
		if pending.is_empty() and ack is String and ack == legacy_content_hash:
			return {"ok": true, "accepted": 0, "attributionHash": ack}
		if not pending.is_empty() and pending.get("platform") == _platform \
				and pending.get("status") == status_value and pending.get("attribution") == payload \
				and _ack_hash(ack) == String(pending.get("attributionHash", "")):
			return await _send_pending_attribution(clean_provider)
	# An identical callback may beat the restart worker. Repair the old wire
	# digest in place before comparing it so its original context/session survive.
	if _pending_attributions.has(clean_provider):
		_repair_legacy_attribution_digest(clean_provider)
	if attributed_at.is_empty():
		# Repeated notifications describe the same observation until content changes.
		# Reuse its occurrence time even across retry/restart.
		var content_key := _attribution_digest(_platform, clean_provider, status_value, payload, "")
		if not pending.is_empty() and pending.get("status") == status_value and pending.get("attribution") == payload:
			attributed_at = String(pending.get("attributedAt", ""))
		elif pending.is_empty() and ack is Dictionary and ack.get("content") == content_key:
			attributed_at = String(ack.get("time", ""))
		if attributed_at.is_empty():
			attributed_at = GameAlgoUtil.utc_timestamp()
	if hash_value.is_empty():
		hash_value = _attribution_digest(_platform, clean_provider, status_value, payload, attributed_at)
	if not _pending_attributions.has(clean_provider) and not _attribution_inflight.has(clean_provider) \
			and _ack_hash(ack) == hash_value:
		return {"ok": true, "accepted": 0, "attributionHash": hash_value}
	# An unchanged callback keeps its original occurrence and session. A newer
	# callback replaces only the pending slot, never the in-flight request.
	if String(_pending_attributions.get(clean_provider, {}).get("attributionHash", "")) != hash_value:
		_pending_work_changed()
		var attribution_body := {
			"userId": _identity["userId"],
			"sessionId": tracker.current_session_id(), "contextId": _context_id(),
			"platform": _platform, "provider": clean_provider, "status": status_value,
			"attribution": payload,
			"attributedAt": attributed_at,
			"attributionHash": hash_value,
		}
		var identity_created_at := GameAlgoUtil.clean(_identity.get("userCreatedAt", ""))
		if not identity_created_at.is_empty():
			attribution_body["userCreatedAt"] = identity_created_at
		_pending_attributions[clean_provider] = attribution_body
		_pending_work_changed()
		_retry_states.erase("attribution:" + clean_provider)
	if not _persist_request_queue("pending_attribution_", _pending_attributions):
		_schedule_retry("attribution:" + clean_provider)
		return {"ok": false, "accepted": 0, "error": "attribution_persistence_failed"}
	if _attribution_inflight.has(clean_provider):
		return {"ok": false, "accepted": 0, "error": "attribution_in_progress"}
	return await _send_pending_attribution(clean_provider)


static func _ack_hash(ack: Variant) -> String:
	return String(ack.get("hash", "")) if ack is Dictionary else (ack if ack is String else "")


static func _attribution_digest(platform: String, provider: String, state: String, payload: Dictionary, at: String) -> String:
	return GameAlgoUtil.sha256_text(GameAlgoUtil.canonical_json({
		"platform": platform, "provider": provider, "status": state, "attribution": payload, "attributedAt": at,
	}))


func _repair_legacy_attribution_digest(provider: String) -> void:
	var old: Dictionary = _pending_attributions[provider]
	if String(old.get("attributedAt", "")).is_empty(): return
	var legacy := _attribution_digest(old.platform, provider, old.status, old.attribution, "")
	if old.attributionHash == legacy:
		old.attributionHash = _attribution_digest(old.platform, provider, old.status, old.attribution, old.attributedAt)


func _send_pending_attribution(provider: String) -> Dictionary:
	if not _attribution_allowed:
		return {"ok": false, "accepted": 0, "error": "attribution_paused"}
	var acknowledged_hash := _ack_hash(_attribution_acks().get(provider))
	# An acknowledged legacy envelope only needs cleanup, never a new digest.
	if acknowledged_hash != String(_pending_attributions[provider].get("attributionHash", "")):
		_repair_legacy_attribution_digest(provider)
	var body: Dictionary = _pending_attributions[provider].duplicate(true)
	# A server acknowledgement is persisted before the pending envelope is
	# removed. If that cleanup failed before a restart, reconcile storage without
	# sending the already acknowledged occurrence over the network again.
	if acknowledged_hash == String(body["attributionHash"]):
		if _remove_pending_attribution(provider, body):
			_pending_work_changed()
			_retry_states.erase("attribution:" + provider)
		else:
			_schedule_retry("attribution:" + provider)
		return {"ok": true, "accepted": 0, "attributionHash": body["attributionHash"]}
	var content_key := _attribution_digest(body.platform, provider, body.status, body.attribution, "")
	if String(body.get("contextId", "")).is_empty():
		_schedule_retry("attribution:" + provider)
		return {"ok": false, "accepted": 0, "error": "context_not_ready"}
	if not _persist_request_queue("pending_attribution_", _pending_attributions):
		_schedule_retry("attribution:" + provider)
		return {"ok": false, "accepted": 0, "error": "attribution_persistence_failed"}
	var generation := _attribution_generation
	_pending_work_changed()
	_attribution_inflight[provider] = true
	var response := await _request_json("POST", "/v1/attribution", body)
	_pending_work_changed()
	_attribution_inflight.erase(provider)
	if not _attribution_allowed or generation != _attribution_generation:
		return {"ok": false, "accepted": 0, "error": "attribution_consent_changed"}
	var value: Variant = response.get("value", null)
	if not bool(response.get("ok", false)) or not value is Dictionary \
			or not value.get("ok", null) is bool or not value["ok"] or not _integer_value(value.get("accepted", null), 0, 1) \
			or String(value.get("attributionHash", "")) != String(body["attributionHash"]):
		_schedule_retry("attribution:" + provider)
		var error := String(response.get("error", "invalid_attribution_response"))
		_log("attribution sync failed: provider=%s, error=%s" % [provider, error])
		return {"ok": false, "accepted": 0, "error": error}
	var acknowledged := _attribution_acks()
	acknowledged[provider] = {"hash": body.attributionHash, "content": content_key, "time": body.attributedAt}
	if not _store_attribution_acks(acknowledged):
		_schedule_retry("attribution:" + provider)
		return {"ok": false, "accepted": int(value["accepted"]), "error": "attribution_ack_persistence_failed"}
	if _remove_pending_attribution(provider, body):
		_pending_work_changed()
		_retry_states.erase("attribution:" + provider)
	else:
		_schedule_retry("attribution:" + provider)
		_log("attribution pending cleanup deferred: provider=%s" % provider)
	_log("attribution synced: provider=%s, accepted=%d" % [provider, int(value["accepted"])])
	return {"ok": true, "accepted": int(value["accepted"]), "attributionHash": body["attributionHash"]}


func _remove_pending_attribution(provider: String, body: Dictionary) -> bool:
	if _pending_attributions.get(provider, {}) != body:
		return true
	var remaining := _pending_attributions.duplicate(true)
	remaining.erase(provider)
	if not _persist_request_queue("pending_attribution_", remaining):
		return false
	_pending_work_changed()
	_pending_attributions.erase(provider)
	return true


func set_adjust_adid(value: Variant, observed_at: String = "") -> Dictionary:
	return await _set_context_identifier("adjust_adid", value, observed_at)


func set_firebase_app_instance_id(value: Variant, observed_at: String = "") -> Dictionary:
	return await _set_context_identifier("firebase_app_instance_id", value, observed_at)


func set_google_advertising_id(value: Variant, observed_at: String = "") -> Dictionary:
	return await _set_context_identifier("gaid", value, observed_at)


func set_idfa(value: Variant, observed_at: String = "") -> Dictionary:
	return await _set_context_identifier("idfa", value, observed_at)


func set_idfv(value: Variant, observed_at: String = "") -> Dictionary:
	return await _set_context_identifier("idfv", value, observed_at)


func set_oaid(value: Variant, observed_at: String = "") -> Dictionary:
	return await _set_context_identifier("oaid", value, observed_at)


## Accepts [{"caid": "...", "version": "..."}, ...]; the SDK serializes the list.
## null or [] clears the existing CAID mapping.
func set_caid(values: Variant, observed_at: String = "") -> Dictionary:
	var serialized := GameAlgoUtil.serialize_caid(values)
	if not serialized["ok"]:
		last_error = "invalid_caid"
		return {"ok": false, "accepted": 0, "error": last_error}
	return await _set_context_identifier("caid", serialized["value"], observed_at)


## Reports one SDK diagnostic without failing the caller. The tracker uses this
## for quota refusals; it never blocks gameplay and never retries.
func report_sdk_diagnostic(diagnostic: Dictionary) -> void:
	if status == "unconfigured" or not GameAlgoUtil.valid_json_value(diagnostic):
		return
	await _request_json("POST", "/v1/diagnostics/sdk", diagnostic)


func execute_assignment_script(assignment: Dictionary, state: Variant) -> Dictionary:
	if _runtime == null or not _runtime.has_method("execute"):
		last_error = "script_runtime_unavailable"
		return {}
	var script: Variant = assignment.get("script", null)
	if not script is Dictionary:
		return {}
	var version_id := GameAlgoUtil.clean(script.get("versionId", ""))
	if version_id.is_empty():
		return {}
	var files: Variant = _snapshot.get("configFiles", null)
	var cache_key := "script:" + version_id
	if not files is Dictionary or not files.has(cache_key):
		last_error = "script_not_loaded"
		return {}
	var file: Variant = files[cache_key]
	if not file is Dictionary or not file.get("content", null) is String \
			or GameAlgoUtil.sha256_text(String(file["content"])) != String(script.get("hash", "")).to_lower():
		last_error = "script_hash_mismatch"
		return {}
	var config: Dictionary = _snapshot["config"]
	var input := {
		"state": state,
		"config": assignment.get("config", null),
		"meta": {
			"gameId": config["gameId"],
			"userId": _identity["userId"],
			"environment": config["environment"],
			"strategy": assignment["key"],
			"experimentId": assignment["experimentId"],
			"variant": assignment["variant"],
		},
	}
	var raw: Variant = _runtime.call(
		"execute", String(file["content"]), input, version_id, String(script.get("hash", ""))
	)
	var output: Variant = raw
	if raw is Dictionary and raw.get("status", "") == "ok":
		output = raw.get("result", null)
	if not output is Dictionary or not output.has("payload") \
			or not GameAlgoUtil.valid_json_value(output):
		last_error = "script_execution_failed"
		return {}
	var diagnostics: Variant = output.get("diagnostics", {})
	if not diagnostics is Dictionary:
		diagnostics = {}
	last_error = ""
	return {
		"payload": output["payload"],
		"diagnostics": (diagnostics as Dictionary).duplicate(true),
		"assignment": assignment.duplicate(true),
	}


func _restore_pending_requests() -> bool:
	for prefix: String in ["config_requests_", "pending_attribution_"]:
		var loaded := _load_json_result(prefix + _namespace)
		if loaded["status"] == GameAlgoJsonStore.STATUS_MISSING:
			continue
		var value: Variant = loaded.get("value", null)
		if loaded["status"] != GameAlgoJsonStore.STATUS_LOADED or not value is Dictionary:
			return false
		for key: Variant in value:
			var body: Variant = value[key]
			if not key is String or not body is Dictionary or not GameAlgoUtil.valid_json_value(body) \
					or String(body.get("userId", "")) != String(_identity["userId"]) \
					or GameAlgoUtil.clean(body.get("sessionId", "")).is_empty():
				return false
			if prefix == "config_requests_" and String(key) != String(body["sessionId"]):
				return false
			if prefix == "pending_attribution_" and (String(key) != String(body.get("provider", "")) \
					or GameAlgoUtil.clean(body.get("attributionHash", "")).is_empty()):
				return false
		if prefix == "config_requests_":
			_pending_work_changed()
			_pending_configs = value.duplicate(true)
		else:
			_pending_work_changed()
			_pending_attributions = value.duplicate(true)
	return true


func _persist_request_queue(prefix: String, queue: Dictionary) -> bool:
	var result: Variant = _storage.call("remove", prefix + _namespace) if queue.is_empty() \
		else _storage.call("save_json", prefix + _namespace, queue)
	return result is bool and bool(result)


func _schedule_retry(key: String) -> void:
	var attempt := mini(int(_retry_states.get(key, {}).get("attempt", 0)) + 1, 7)
	_pending_work_changed()
	_retry_states[key] = {"attempt": attempt, "remaining": minf(pow(2.0, attempt - 1), 60.0)}


func _retry_ready(key: String) -> bool:
	return float(_retry_states.get(key, {}).get("remaining", 0.0)) <= 0.0


func _prune_pending_configs() -> void:
	if not _retry_ready("config:prune") or not tracker.measurement_resolved():
		return
	var retired: Array[String] = []
	for session: String in _pending_configs:
		# A recovered context can still be waiting for an event/attribution write.
		# Its binder is responsible for deleting the request after both persist.
		if _recovered_contexts.has(session):
			continue
		if session != tracker.current_session_id() and not tracker.has_unbound_session(session) \
				and not _attribution_needs_context(session):
			retired.append(session)
	if retired.is_empty():
		return
	if not tracker.persist_pending():
		_schedule_retry("config:prune")
		return
	_pending_work_changed()
	_retry_states.erase("config:prune")
	# Confirm event removals on disk before removing their recovery envelopes.
	for session: String in retired:
		_pending_work_changed()
		_pending_configs.erase(session)
		_pending_work_changed()
		_recovered_contexts.erase(session)
		_pending_work_changed()
		_retry_states.erase("config:" + session)
	_persist_config_requests()


func _pending_work_changed() -> void:
	_pending_work_revision += 1
	# Advance existing retries before a callback inserts a fresh delay.
	if _pending_scan_elapsed > 0.0:
		for state: Dictionary in _retry_states.values():
			state["remaining"] = maxf(float(state["remaining"]) - _pending_scan_elapsed, 0.0)
		_pending_scan_elapsed = 0.0
	_pending_scan_in = 0.0


func _tick_pending_requests(delta: float) -> void:
	var elapsed := maxf(delta, 0.0)
	_pending_scan_elapsed += elapsed
	_pending_scan_in -= elapsed
	if _pending_scan_in > 0.0:
		return
	_pending_work_changed()
	var revision := _pending_work_revision
	if _config_recovery_enabled and not _refreshing:
		_prune_pending_configs()
		for session: String in _pending_configs.keys():
			# An unresolved measurement decision leaves events on disk, outside
			# the in-memory tracker. Retain their ownership requests until grant.
			if not tracker.measurement_resolved() and session != tracker.current_session_id() \
					and not _attribution_needs_context(session):
				continue
			if _recovered_contexts.has(session):
				if _retry_ready("config:" + session) and not _bind_pending_config(session):
					_schedule_retry("config:" + session)
				continue
			if _retry_ready("config:" + session):
				_fetch_pending_config(session)
				break
	if _attribution_allowed:
		for provider: String in _pending_attributions.keys():
			if not _attribution_inflight.has(provider) and _retry_ready("attribution:" + provider):
				_send_pending_attribution(provider)

	# Queue/config changes wake this driver. Otherwise wait until the earliest
	# retry instead of rescanning recovery envelopes on every frame.
	_pending_scan_in = INF
	for state: Dictionary in _retry_states.values():
		var remaining := float(state["remaining"])
		if remaining > 0.0:
			_pending_scan_in = minf(_pending_scan_in, remaining)
	if revision != _pending_work_revision:
		_pending_scan_in = 0.0


func _attribution_needs_context(session: String) -> bool:
	for body: Dictionary in _pending_attributions.values():
		if String(body["sessionId"]) == session and String(body.get("contextId", "")).is_empty():
			return true
	return false


## Cumulative sampled foreground time since configure; no I/O or sampling on read.
func get_foreground_time_ms() -> int:
	return tracker.get_foreground_time_ms()


func _process(delta: float) -> void:
	_tick_pending_requests(delta)
	tracker.tick(delta)


func _notification(what: int) -> void:
	if what in [NOTIFICATION_APPLICATION_PAUSED, NOTIFICATION_WM_CLOSE_REQUEST]:
		if status == "unconfigured":
			return
		if what == NOTIFICATION_APPLICATION_PAUSED and _background_paused_ticks_ms < 0:
			_background_paused_ticks_ms = Time.get_ticks_msec()
		_persist_config_requests()
		tracker.persist_pending()
		tracker.flush(10000)
	elif what == NOTIFICATION_APPLICATION_RESUMED:
		if status == "unconfigured":
			return
		_check_background_idle_rotation(Time.get_ticks_msec())


func _check_background_idle_rotation(now_ticks_ms: int) -> bool:
	var paused_at := _background_paused_ticks_ms
	_background_paused_ticks_ms = -1
	if paused_at < 0 or _session_idle_timeout_ms <= 0:
		return false
	if now_ticks_ms - paused_at < _session_idle_timeout_ms:
		return false
	new_session()
	return true


func _allocate_initial_session_seq() -> int:
	var previous := 0
	if _storage != null and not _session_seq_key.is_empty():
		var loaded := _load_json_result(_session_seq_key)
		if loaded.get("status") == GameAlgoJsonStore.STATUS_LOADED:
			var val: Variant = loaded.get("value", null)
			if (val is int or val is float) and int(val) > 0:
				previous = int(val)
	var next_seq := previous + 1
	_commit_session_seq(next_seq)
	return next_seq


func _commit_session_seq(seq: int) -> void:
	_session_seq = maxi(1, seq)
	if _storage != null and not _session_seq_key.is_empty():
		_storage.call("save_json", _session_seq_key, _session_seq)


func _config_request() -> Dictionary:
	var request := {
		"userId": _identity["userId"],
		"accountUserId": _account_user_id if not _account_user_id.is_empty() else null,
		"accountUserCreatedAt": _account_user_created_at if not _account_user_created_at.is_empty() else null,
		"createdLocalAt": GameAlgoUtil.local_timestamp(),
		"sessionId": tracker.current_session_id(),
		"platform": _platform,
		"sdkVersion": _sdk_version,
		"appVersion": _app_version if not _app_version.is_empty() else null,
		"experimentIntegrationVersion": _integration_version,
		"timezone": _timezone,
		"device": _device.duplicate(true),
		"isDebug": _is_debug,
	}
	var created_at := GameAlgoUtil.clean(_identity.get("userCreatedAt", ""))
	if not created_at.is_empty():
		request["userCreatedAt"] = created_at
		var created_local_at := GameAlgoUtil.clean(_identity.get("userCreatedLocalAt", ""))
		if not created_local_at.is_empty():
			request["userCreatedLocalAt"] = created_local_at
	if _is_old_user is bool:
		request["isOldUser"] = _is_old_user
	return request


func _request_json(method: String, path: String, body: Variant = null, cloud_token: String = "") -> Dictionary:
	var response := await _request_raw(method, path, body, 2 * 1024 * 1024, cloud_token)
	if not response.get("ok", null) is bool or not response["ok"]:
		return {"ok": false, "error": response.get("error", "request_failed"), "status": response.get("status", 0)}
	var body_value: Variant = response.get("body", PackedByteArray())
	var response_bytes := PackedByteArray()
	if body_value is PackedByteArray:
		response_bytes = (body_value as PackedByteArray).duplicate()
	elif body_value is String:
		response_bytes = String(body_value).to_utf8_buffer()
	else:
		return {"ok": false, "error": "response_invalid_utf8"}
	if _json_decoder == null:
		_json_decoder = GameAlgoAsyncJsonDecoder.new()
		add_child(_json_decoder)
	var decoded: Variant = await _json_decoder.call(
		"decode_dictionary", response_bytes, 2 * 1024 * 1024
	)
	if not decoded is Dictionary or not decoded.get("ok", null) is bool or not decoded["ok"]:
		var decode_error := String(decoded.get("error", "")) if decoded is Dictionary else ""
		var client_error := "response_invalid_json"
		match decode_error:
			"invalid_utf8": client_error = "response_invalid_utf8"
			"body_too_large": client_error = "response_body_too_large"
			"decoder_unavailable": client_error = "json_decoder_unavailable"
			"worker_failed": client_error = "json_decoder_failed"
		return {"ok": false, "error": client_error}
	return {"ok": true, "value": decoded.get("value", {})}


func _request_raw(
	method: String,
	path: String,
	body: Variant = null,
	body_limit_bytes: int = 2 * 1024 * 1024,
	cloud_token: String = ""
) -> Dictionary:
	if _transport == null:
		_transport = GameAlgoHttpTransport.new()
		add_child(_transport)
	var url := path if path.begins_with("https://") else GameAlgoUtil.endpoint(_base_url, path)
	if GameAlgoUtil.origin(url) != GameAlgoUtil.origin(_base_url):
		return {"ok": false, "error": "cross_origin_request_rejected"}
	var headers := {"Accept": "application/json", "X-GameAlgo-Key": _game_key}
	if not cloud_token.is_empty():
		headers["X-GameAlgo-Cloud-Token"] = cloud_token
	var encoded := ""
	if body != null:
		if not GameAlgoUtil.valid_json_value(body):
			return {"ok": false, "error": "request_invalid_json"}
		headers["Content-Type"] = "application/json"
		encoded = GameAlgoUtil.canonical_json(body)
	var response: Variant = await _transport.call("send", {
		"url": url,
		"method": method,
		"headers": headers,
		"body": encoded,
		"body_limit_bytes": body_limit_bytes,
	})
	return response if response is Dictionary else {"ok": false, "error": "invalid_transport_result"}


## Mirrors the iOS and Android SDKs: on by default, prefixed, and silenced by
## passing logger = null. Games ship with it off or routed to their own sink.
## The iOS SDK reports IDFV once per startup; Godot exposes the same value
## through OS.get_unique_id(), which is identifierForVendor on iOS.
##
## Not gated on measurement consent: IDFV needs no ATT authorization, that flag
## governs events here, and neither set_attribution nor the manual identifier
## setters consult it. The iOS SDK reports it unconditionally too.
## Fire and forget: a failure here must never hold up startup.
func _report_identifier_for_vendor() -> void:
	if _reported_idfv or _platform != "ios":
		return
	if _context_id().is_empty():
		return
	_reported_idfv = true
	var idfv := GameAlgoUtil.clean(OS.get_unique_id())
	if idfv.is_empty():
		_log("idfv auto-report skipped: no vendor identifier")
		return
	var result: Dictionary = await _send_context_identifier("idfv", idfv, "")
	if not bool(result.get("ok", false)):
		_log("idfv auto-report failed: %s" % String(result.get("error", "unknown")))


static func _default_logger(message: String) -> void:
	print(message)


func _log(message: String) -> void:
	var line := "[GameAlgoSDK] " + message
	sdk_log.emit(line)
	if _logger == null:
		return
	(_logger as Callable).call(line)


func _context_id() -> String:
	# Cached assignments may belong to an earlier session. Telemetry ownership
	# comes only from a context matched to the tracker's current session.
	return tracker.current_context_id()


func _attribution_acks() -> Dictionary:
	var result: Variant = _storage.call("load_json_result", "attribution_" + _namespace)
	if not result is Dictionary or String(result.get("status", "")) != "loaded":
		return {}
	var value: Variant = result.get("value", null)
	return (value as Dictionary).duplicate(true) if value is Dictionary else {}


func _store_attribution_acks(acknowledged: Dictionary) -> bool:
	return _persist_request_queue("attribution_", acknowledged)


## Maps one advertising or analytics identifier onto the current context. The
## context must exist, because the mapping is what joins GameAlgo identity to
## the attribution provider's own reporting.
## Performs the request and reports the outcome, without touching last_error.
## The automatic IDFV report runs detached from start(), so it must not write to
## an error channel that belongs to whatever the caller was doing.
func _send_context_identifier(
	identifier_type: String, value: Variant, observed_at: String
) -> Dictionary:
	if status == "unconfigured":
		return {"ok": false, "accepted": 0, "error": "not_configured"}
	var context_id := _context_id()
	if context_id.is_empty():
		return {"ok": false, "accepted": 0, "error": "context_not_ready"}
	var identifier_value: Variant = GameAlgoUtil.normalize_context_identifier(identifier_type, value)
	var observed := GameAlgoUtil.clean(observed_at)
	var body := {
		"userId": _identity["userId"],
		"sessionId": tracker.current_session_id(),
		"contextId": context_id,
		"platform": _platform,
		"identifierType": identifier_type,
		"identifierValue": identifier_value,
		"observedAt": observed if not observed.is_empty() else GameAlgoUtil.utc_timestamp(),
		"identifierHash": GameAlgoUtil.sha256_text(GameAlgoUtil.canonical_json({
			"identifierType": identifier_type,
			"identifierValue": identifier_value,
		})),
	}
	var response := await _request_json("POST", "/v1/context-identifiers", body)
	if not response.get("ok", null) is bool or not response["ok"] \
			or not response.get("value", null) is Dictionary:
		var error := String(response.get("error", "context_identifier_failed"))
		_log("context identifier sync failed: type=%s, error=%s" % [identifier_type, error])
		return {"ok": false, "accepted": 0, "error": error}
	var value_dict := response["value"] as Dictionary
	if not value_dict.get("ok", null) is bool or not value_dict["ok"] \
			or not _integer_value(value_dict.get("accepted", null), 0, 1):
		_log("context identifier sync failed: type=%s, error=invalid_context_identifier_response" % identifier_type)
		return {"ok": false, "accepted": 0, "error": "invalid_context_identifier_response"}
	_log("context identifier synced: type=%s, accepted=%d" % [
		identifier_type, int(value_dict.get("accepted", 0))
	])
	return {"ok": true, "accepted": int(value_dict["accepted"])}


## The caller-facing path: the public setters own last_error.
func _set_context_identifier(
	identifier_type: String, value: Variant, observed_at: String
) -> Dictionary:
	var result: Dictionary = await _send_context_identifier(identifier_type, value, observed_at)
	last_error = "" if bool(result.get("ok", false)) else String(result.get("error", ""))
	return result


func _preload_config(config: Dictionary) -> bool:
	var names: Array[String] = []
	if _preload is String and String(_preload) == "all":
		for raw_ref: Variant in config["configFiles"]:
			names.append(String(raw_ref["name"]))
	elif _preload is Array:
		for raw_name: Variant in _preload:
			names.append(String(raw_name))
	if names.is_empty():
		_log("no config files to preload")
	else:
		var sorted_names := names.duplicate()
		sorted_names.sort()
		_log("preloading config files: %s" % ", ".join(sorted_names))
	var ok := true
	for name: String in names:
		var file := await fetch_config_file(name)
		if file.is_empty():
			ok = false
		else:
			_log("config file loaded: %s (%s)" % [file["name"], file["contentType"]])
	if _preload is String and String(_preload) == "all" \
			and _runtime != null and _runtime.has_method("execute"):
		for raw_assignment: Variant in config["experiments"]:
			var script: Variant = raw_assignment.get("script", null)
			if script is Dictionary and not await _fetch_script(script):
				ok = false
	if ok and not names.is_empty():
		_log("all config files loaded")
	return ok


func _fetch_script(script: Dictionary) -> bool:
	var version_id := GameAlgoUtil.clean(script.get("versionId", ""))
	var hash_value := String(script.get("hash", "")).to_lower()
	var url_value := GameAlgoUtil.clean(script.get("url", ""))
	if version_id.is_empty() or not _valid_hash(hash_value) or url_value.is_empty():
		return false
	var resolved := GameAlgoUtil.resolve_url(_base_url, url_value)
	var response := await _request_raw("GET", resolved, null, 10 * 1024 * 1024)
	if not response.get("ok", null) is bool or not response["ok"]:
		return false
	var content: Variant = _body_text(response.get("body", PackedByteArray()))
	if content == null or not _content_matches_hash(String(content), hash_value):
		return false
	if not _prepare_script(version_id, hash_value, String(content)):
		return false
	return _store_config_file("script:" + version_id, {
		"name": "script:" + version_id,
		"content": String(content),
		"contentType": String(response.get("headers", {}).get(
			"content-type", script.get("contentType", "application/javascript")
		)),
		"etag": String(response.get("headers", {}).get("etag", "")),
	})


func _publish_snapshot_assignments() -> void:
	var config: Variant = _snapshot.get("config", null)
	if not config is Dictionary:
		return
	for raw_assignment: Variant in config["experiments"]:
		var assignment := raw_assignment as Dictionary
		assignment_updated.emit(assignment.duplicate(true), _generation)
		if assignment.get("script", null) == null:
			assignment_received.emit(
				String(assignment["key"]), assignment.get("config", null), _generation
			)


func _load_cached_snapshot() -> bool:
	var loaded := _load_json_result(_snapshot_key)
	if loaded.get("status", "") != GameAlgoJsonStore.STATUS_LOADED:
		return false
	var cached: Variant = loaded.get("value", null)
	if not _valid_snapshot(cached):
		return false
	if String(cached["userId"]) != String(_identity["userId"]):
		return false
	var config := _normalize_config(cached["config"])
	if config.is_empty():
		return false
	_snapshot = (cached as Dictionary).duplicate(true)
	_snapshot["config"] = config
	_prepared_script_hashes.clear()
	_prepare_cached_scripts(config)
	_generation += 1
	# Preserve cached assignments without binding the new session to an old context.
	return true


func _prepare_cached_scripts(config: Dictionary) -> void:
	for raw_assignment: Variant in config.get("experiments", []):
		var script: Variant = raw_assignment.get("script", null)
		if not script is Dictionary:
			continue
		var version_id := GameAlgoUtil.clean(script.get("versionId", ""))
		var hash_value := String(script.get("hash", "")).to_lower()
		var file: Variant = _snapshot.get("configFiles", {}).get("script:" + version_id, null)
		if version_id.is_empty() or not _valid_hash(hash_value) or not file is Dictionary \
				or not file.get("content", null) is String:
			continue
		var content := String(file["content"])
		if _content_matches_hash(content, hash_value):
			_prepare_script(version_id, hash_value, content)


func _prepare_script(version_id: String, hash_value: String, content: String) -> bool:
	if _runtime == null or not _runtime.has_method("prepare"):
		return false
	var prepared: Variant = _runtime.call("prepare", content, version_id, hash_value)
	if not (prepared is bool and bool(prepared)) \
			and not (prepared is Dictionary and prepared.get("status", "") == "ok"):
		return false
	_prepared_script_hashes["%s:%s" % [version_id, hash_value]] = true
	return true


func _persist_snapshot() -> bool:
	var saved: Variant = _storage.call("save_json", _snapshot_key, _snapshot)
	return saved is bool and saved


func _store_config_file(key: String, file: Dictionary) -> bool:
	if not _snapshot.get("configFiles", null) is Dictionary:
		_snapshot["configFiles"] = {}
	_snapshot["configFiles"][key] = file.duplicate(true)
	_snapshot["updatedAtUnix"] = Time.get_unix_time_from_system()
	return _persist_snapshot()


func _calibrate_identity_from_server_time(server_time: String) -> void:
	if not GameAlgoUtil.clean(_identity.get("userCreatedAt", "")).is_empty():
		return
	var clean_server_time := GameAlgoUtil.clean(server_time)
	if clean_server_time.is_empty():
		return
	var parsed := Time.get_unix_time_from_datetime_string(clean_server_time)
	if parsed <= 0:
		return
	_identity["userCreatedAt"] = clean_server_time
	_identity["userCreatedLocalAt"] = GameAlgoUtil.local_timestamp(float(parsed))
	if _storage != null:
		_storage.call("save_json", "identity", _identity)
	if tracker != null:
		tracker.identify({"user_created_at": clean_server_time})


func _load_or_create_identity(
	explicit_user_id: String,
	explicit_created_at: String,
	explicit_created_local_at: String
) -> Dictionary:
	var loaded := _load_json_result("identity")
	var status := String(loaded.get("status", ""))
	var stored: Variant = loaded.get("value", null)
	if status == GameAlgoJsonStore.STATUS_LOADED:
		var stored_user_id: Variant = stored.get("userId", null) if stored is Dictionary else null
		var stored_created_at: Variant = stored.get("userCreatedAt", null) if stored is Dictionary else null
		var stored_created_local_at: Variant = stored.get("userCreatedLocalAt", null) if stored is Dictionary else null
		if not stored is Dictionary or GameAlgoUtil.clean(stored_user_id).is_empty() \
				or not stored_created_at is String or not stored_created_local_at is String:
			last_error = "identity_storage_invalid"
			return {}
		var clean_stored_created_at := GameAlgoUtil.clean(stored_created_at)
		var clean_stored_created_local_at := GameAlgoUtil.clean(stored_created_local_at)
		if not clean_stored_created_at.is_empty() and clean_stored_created_local_at.is_empty():
			last_error = "identity_storage_invalid"
			return {}
		if explicit_user_id.is_empty() or explicit_user_id == String(stored_user_id):
			return {
				"userId": String(stored_user_id),
				"userCreatedAt": clean_stored_created_at,
				"userCreatedLocalAt": clean_stored_created_local_at,
			}
	elif status != GameAlgoJsonStore.STATUS_MISSING:
		last_error = "identity_storage_read_failed"
		return {}
	var resolved_created_at := explicit_created_at
	var resolved_created_local_at := ""
	if not resolved_created_at.is_empty():
		if not explicit_created_local_at.is_empty():
			resolved_created_local_at = explicit_created_local_at
		else:
			var parsed_explicit := Time.get_unix_time_from_datetime_string(resolved_created_at)
			resolved_created_local_at = GameAlgoUtil.local_timestamp(float(parsed_explicit)) \
				if parsed_explicit > 0 else GameAlgoUtil.local_timestamp()
	var identity := {
		"userId": explicit_user_id if not explicit_user_id.is_empty() else GameAlgoUtil.uuid(),
		"userCreatedAt": resolved_created_at,
		"userCreatedLocalAt": resolved_created_local_at,
	}
	var saved: Variant = _storage.call("save_json", "identity", identity)
	if not saved is bool or not saved:
		return {}
	return identity


func _load_json_result(key: String) -> Dictionary:
	var result: Variant = _storage.call("load_json_result", key)
	if not result is Dictionary:
		return {"status": GameAlgoJsonStore.STATUS_ERROR, "value": null}
	var status := String(result.get("status", ""))
	if status not in [GameAlgoJsonStore.STATUS_LOADED, GameAlgoJsonStore.STATUS_MISSING]:
		return {"status": GameAlgoJsonStore.STATUS_ERROR, "value": null}
	return {"status": status, "value": result.get("value", null)}


func _normalize_config(value: Variant) -> Dictionary:
	if not value is Dictionary:
		return {}
	var config := value as Dictionary
	for field: String in ["contextId", "gameId", "environment", "configVersion", "serverTime"]:
		if not config.get(field, null) is String or String(config[field]).is_empty():
			return {}
	if String(config["environment"]) not in ["test", "live"] \
			or not _integer_value(config.get("ttlSeconds", null), 0) \
			or not config.get("experiments", null) is Array \
			or not config.get("configFiles", null) is Array:
		return {}
	var experiments: Array[Dictionary] = []
	for raw_assignment: Variant in config["experiments"]:
		var assignment := _normalize_assignment(raw_assignment)
		if assignment.is_empty():
			return {}
		experiments.append(assignment)
	var files: Array[Dictionary] = []
	for raw_file: Variant in config["configFiles"]:
		var file := _normalize_file_reference(raw_file, false)
		if file.is_empty():
			return {}
		files.append(file)
	var normalized := {
		"contextId": String(config["contextId"]),
		"gameId": String(config["gameId"]),
		"environment": String(config["environment"]),
		"configVersion": String(config["configVersion"]),
		"ttlSeconds": int(config["ttlSeconds"]),
		"serverTime": String(config["serverTime"]),
		"experiments": experiments,
		"configFiles": files,
	}
	if config.has("eventQuota"):
		var event_quota := _normalize_event_quota(config["eventQuota"])
		if event_quota.is_empty():
			return {}
		normalized["eventQuota"] = event_quota
	return normalized


func _normalize_event_quota(value: Variant) -> Dictionary:
	if not value is Dictionary:
		return {}
	var quota := value as Dictionary
	if String(quota.get("mode", "")) not in ["off", "shadow", "enforce"] \
			or not _integer_value(quota.get("policyVersion", null), 0) \
			or not _integer_value(quota.get("ordinaryEventLimit", null), 0) \
			or not quota.get("quotaDate", null) is String \
			or not quota.get("resetAt", null) is String \
			or not quota.get("exemptEventTypes", null) is Array:
		return {}
	var exempt_types: Array[String] = []
	for raw_event_type: Variant in quota["exemptEventTypes"]:
		if not raw_event_type is String or String(raw_event_type).is_empty():
			return {}
		exempt_types.append(String(raw_event_type))
	return {
		"mode": String(quota["mode"]),
		"policyVersion": int(quota["policyVersion"]),
		"ordinaryEventLimit": int(quota["ordinaryEventLimit"]),
		"quotaDate": String(quota["quotaDate"]),
		"resetAt": String(quota["resetAt"]),
		"exemptEventTypes": exempt_types,
	}


func _normalize_assignment(value: Variant) -> Dictionary:
	if not value is Dictionary:
		return {}
	var assignment := value as Dictionary
	for field: String in ["key", "experimentId", "variant"]:
		if not assignment.get(field, null) is String or String(assignment[field]).is_empty():
			return {}
	if not assignment.has("config") or not GameAlgoUtil.valid_json_value(assignment["config"]):
		return {}
	var script: Variant = null
	if assignment.has("script") and assignment["script"] != null:
		script = _normalize_file_reference(assignment["script"], true)
		if (script as Dictionary).is_empty():
			return {}
	return {
		"key": String(assignment["key"]),
		"experimentId": String(assignment["experimentId"]),
		"variant": String(assignment["variant"]),
		"config": assignment["config"],
		"script": script,
	}


func _normalize_file_reference(value: Variant, require_version: bool) -> Dictionary:
	if not value is Dictionary:
		return {}
	var reference := value as Dictionary
	for field: String in ["name", "url", "hash"]:
		if not reference.get(field, null) is String or String(reference[field]).is_empty():
			return {}
	if _normalize_file_name(String(reference["name"])).is_empty():
		return {}
	var version_id := GameAlgoUtil.clean(reference.get("versionId", ""))
	# Protocol v1 requires the sha256 form only for executable script refs.
	# Ordinary configFiles retain their opaque server hash, matching 1.0.5.
	if require_version and (version_id.is_empty() \
			or not _valid_hash(String(reference["hash"]).to_lower())):
		return {}
	return {
		"versionId": version_id if not version_id.is_empty() else null,
		"name": String(reference["name"]),
		"url": String(reference["url"]),
		"hash": String(reference["hash"]).to_lower(),
		"contentType": String(reference.get("contentType", "")),
		"updatedAt": String(reference.get("updatedAt", "")),
	}


func _valid_snapshot(value: Variant) -> bool:
	return value is Dictionary and int(value.get("schemaVersion", 0)) == 1 \
		and value.get("config", null) is Dictionary \
		and value.get("configFiles", null) is Dictionary \
		and (value.get("updatedAtUnix", null) is int or value.get("updatedAtUnix", null) is float) \
		and value.get("userId", null) is String \
		and GameAlgoUtil.valid_json_value(value)


func _valid_preload(value: Variant) -> bool:
	if value is String:
		return value in ["all", "none"]
	if value is Array:
		for raw_name: Variant in value:
			if not raw_name is String or _normalize_file_name(String(raw_name)).is_empty():
				return false
		return true
	return false


func _valid_event_backend(backend: Variant) -> bool:
	if not backend is Object:
		return false
	if _platform in ["android", "ios"] and not backend.has_method("event_backend_start_session"):
		return false
	for method: String in [
		"event_backend_configure",
		"event_backend_enqueue",
		"event_backend_import",
		"event_backend_bind_context",
		"event_backend_clear",
		"event_backend_snapshot_json",
		"event_backend_pending_count",
		"event_backend_flush",
		"event_backend_result_json",
		"event_backend_last_error",
	]:
		if not backend.has_method(method):
			return false
	return true


func _normalize_file_name(value: String) -> String:
	var normalized := value.strip_edges()
	if normalized.is_empty() or normalized != value or normalized.contains(".."):
		return ""
	var regex := RegEx.new()
	regex.compile("^[A-Za-z0-9][A-Za-z0-9_.-]*$")
	return normalized if regex.search(normalized) != null else ""


func _valid_hash(value: String) -> bool:
	var regex := RegEx.new()
	regex.compile("^sha256:[a-f0-9]{64}$")
	return regex.search(value) != null


func _content_matches_hash(content: String, expected: String) -> bool:
	return GameAlgoUtil.sha256_text(content) == String(expected).to_lower()


func _body_text(body: Variant) -> Variant:
	if body is String:
		return body
	if body is PackedByteArray:
		var bytes := body as PackedByteArray
		var decoded := bytes.get_string_from_utf8()
		return decoded if decoded.to_utf8_buffer() == bytes else null
	return null


func _integer_value(value: Variant, minimum: int, maximum: int = 2147483647) -> bool:
	if value is int:
		return int(value) >= minimum and int(value) <= maximum
	return value is float and is_finite(float(value)) and floor(float(value)) == float(value) \
		and float(value) >= minimum and float(value) <= maximum


func _default_platform() -> String:
	return OS.get_name().to_lower()


func _default_device() -> Dictionary:
	var device := {
		"runtime": "godot",
		"godotVersion": String(Engine.get_version_info().get("string", "")),
		"osName": OS.get_name(),
		"osVersion": OS.get_version(),
		"model": OS.get_model_name(),
		"locale": TranslationServer.get_locale(),
	}
	if OS.get_name() == "Android":
		# Godot's OS.get_version() is API level + build, not the Android release.
		# Never mix that fallback into the native SDK's osVersion dimension.
		device.erase("osVersion")
		if Engine.has_singleton("JavaClassWrapper"):
			var wrapper := Engine.get_singleton("JavaClassWrapper")
			var version_class: Variant = wrapper.call("wrap", "android.os.Build$VERSION")
			if version_class is Object:
				device.merge(_android_version_info(version_class))
	return device


func _android_version_info(version_class: Object) -> Dictionary:
	var info := {}
	if version_class == null:
		return info
	var release: Variant = version_class.get("RELEASE")
	if release is String and not release.strip_edges().is_empty():
		info["osVersion"] = release.strip_edges()
	var sdk_int: Variant = version_class.get("SDK_INT")
	if sdk_int is int and sdk_int > 0:
		info["sdkInt"] = sdk_int
	return info
