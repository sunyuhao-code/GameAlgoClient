extends SceneTree

## Protocol v1 contracts for the Godot SDK.
##
## These pin the wire shape, not game behavior: what the SDK puts on the wire,
## which platforms it accepts, and where it fails closed. A protocol change that
## lands in the other SDKs but not here should break one of these.

const Client := preload("res://addons/gamealgo/gamealgo_client.gd")
const Tracker := preload("res://addons/gamealgo/gamealgo_tracker.gd")
const Util := preload("res://addons/gamealgo/gamealgo_util.gd")
const Executor := preload("res://addons/gamealgo/gamealgo_executor.gd")
const Runtime := preload("res://addons/gamealgo/gamealgo_script_runtime.gd")

const BASE_URL := "https://gamealgo.example/api"
const GAME_KEY := "ga_live_fixture"

class OwnershipProbe:
	extends "res://addons/gamealgo/gamealgo_tracker.gd"
	var checks := 0
	func has_unbound_session(_session: String) -> bool:
		checks += 1
		return true


var _passed := 0
var _failed := 0


class AndroidVersionFixture:
	extends RefCounted

	var RELEASE: Variant = "14"
	var SDK_INT: Variant = 34


class MemoryStore:
	extends RefCounted

	var values: Dictionary = {}

	func load_json_result(key: String) -> Dictionary:
		if not values.has(key):
			return {"status": "missing", "value": null}
		var value: Variant = values[key]
		return {
			"status": "loaded",
			"value": value.duplicate(true) if value is Dictionary or value is Array else value,
		}

	func save_json(key: String, value: Variant) -> bool:
		values[key] = value.duplicate(true) if value is Dictionary or value is Array else value
		return true

	func remove(key: String) -> bool:
		values.erase(key)
		return true


class TransportFixture:
	extends RefCounted

	var requests: Array[Dictionary] = []
	var experiments: Array = []
	var config_files: Array = []
	var event_quota: Dictionary = {}
	var accepted_override := -1
	var event_response_override: Variant = null
	var config_calls := 0
	var attribution_ok := true
	var events_ok := true
	var identifiers_ok := true
	var attribution_hash_override := ""
	var identifier_response: Dictionary = {"ok": true, "accepted": 1}

	func send(spec: Dictionary) -> Dictionary:
		requests.append(spec.duplicate(true))
		var url := String(spec.get("url", ""))
		if url.contains("/v1/liveops/"):
			return _json({"test": true})
		if url.ends_with("/v1/attribution"):
			if not attribution_ok:
				return {
					"ok": false, "status": 503, "headers": {},
					"body": PackedByteArray(), "error": "http_503",
				}
			var sent: Variant = JSON.parse_string(String(spec.get("body", "")))
			var echoed := Util.sha256_text(Util.canonical_json({
				"platform": sent.platform, "provider": sent.provider, "status": sent.status,
				"attribution": sent.attribution, "attributedAt": sent.attributedAt,
			}))
			return _json({
				"ok": true,
				"accepted": 1,
				"attributionHash": attribution_hash_override if not attribution_hash_override.is_empty() else echoed,
			})
		if url.ends_with("/v1/context-identifiers"):
			if not identifiers_ok:
				return {
					"ok": false, "status": 404, "headers": {},
					"body": PackedByteArray(), "error": "http_404",
				}
			return _json(identifier_response)
		if url.ends_with("/v1/diagnostics/sdk"):
			return _json({"ok": true, "accepted": 1})
		if url.ends_with("/v1/config"):
			config_calls += 1
			var config := {
				"contextId": "context-1",
				"gameId": "fixture",
				"environment": "live",
				"configVersion": "config-1",
				"ttlSeconds": 60,
				"serverTime": "2026-01-01T00:00:00.000Z",
				"experiments": experiments.duplicate(true),
				"configFiles": config_files.duplicate(true),
			}
			if not event_quota.is_empty():
				config["eventQuota"] = event_quota.duplicate(true)
			return _json(config)
		if url.ends_with("/v1/events/batch"):
			if not events_ok:
				return {
					"ok": false, "status": 503, "headers": {},
					"body": PackedByteArray(), "error": "http_503",
				}
			if event_response_override != null:
				return _json(event_response_override)
			var parsed: Variant = JSON.parse_string(String(spec.get("body", "")))
			var events: Array = parsed.get("events", []) if parsed is Dictionary else []
			var accepted := accepted_override if accepted_override >= 0 else events.size()
			return _json({"ok": true, "accepted": accepted})
		if url.contains("/v1/config-files/"):
			return {
				"ok": true,
				"status": 200,
				"headers": {"content-type": "application/json"},
				"body": "{}".to_utf8_buffer(),
				"error": "",
			}
		return {"ok": false, "status": 404, "headers": {}, "body": PackedByteArray(), "error": "http_404"}

	func bodies_for(suffix: String) -> Array:
		var out: Array = []
		for request: Dictionary in requests:
			if String(request.get("url", "")).ends_with(suffix):
				var parsed: Variant = JSON.parse_string(String(request.get("body", "")))
				if parsed is Dictionary:
					out.append(parsed)
		return out

	func _json(value: Dictionary) -> Dictionary:
		return {
			"ok": true,
			"status": 200,
			"headers": {"content-type": "application/json"},
			"body": JSON.stringify(value).to_utf8_buffer(),
			"error": "",
		}


class ImmediateDecoder:
	extends RefCounted

	func decode_dictionary(bytes: PackedByteArray, _limit: int) -> Dictionary:
		return {"ok": true, "value": JSON.parse_string(bytes.get_string_from_utf8())}


class RecoveryTransport:
	extends TransportFixture

	signal released
	var config_ok := true
	var hold_config := false
	var hold_attribution := false
	var hold_events := false
	var held_event_batches: Array = []

	func send(spec: Dictionary) -> Dictionary:
		var url := String(spec.get("url", ""))
		if url.ends_with("/v1/config"):
			requests.append(spec.duplicate(true))
			config_calls += 1
			if hold_config:
				await released
			if not config_ok:
				return {"ok": false, "error": "offline"}
			var body: Dictionary = JSON.parse_string(String(spec["body"]))
			return _json({
				"contextId": "context-" + String(body["sessionId"]),
				"gameId": "fixture", "environment": "live", "configVersion": body["sessionId"],
				"ttlSeconds": 60, "serverTime": "2026-01-01T00:00:00.000Z",
				"experiments": experiments.duplicate(true), "configFiles": [],
			})
		if url.ends_with("/v1/events/batch") and hold_events:
			held_event_batches.append(JSON.parse_string(String(spec["body"]))["events"])
			await released
		if url.ends_with("/v1/attribution") and hold_attribution:
			await released
		return await super.send(spec)


class FailingStore:
	extends MemoryStore

	var refuse_saves := false

	func save_json(key: String, value: Variant) -> bool:
		if refuse_saves:
			return false
		return super.save_json(key, value)


class ConfigSaveFailureStore:
	extends MemoryStore

	var failures_remaining := 1
	var failing_prefix := "config_requests_"

	func save_json(key: String, value: Variant) -> bool:
		if key.begins_with(failing_prefix) and failures_remaining > 0:
			failures_remaining -= 1
			return false
		return super.save_json(key, value)


class RemovalFailureStore:
	extends MemoryStore

	var failures_remaining := 0
	var failing_prefix := ""

	func remove(key: String) -> bool:
		if key.begins_with(failing_prefix) and failures_remaining > 0:
			failures_remaining -= 1
			return false
		return super.remove(key)


class NativeEventBackendFixture:
	extends RefCounted

	var queue: Array[Dictionary] = []
	var results: Dictionary = {}
	var next_job_id := 1
	var max_batch := 100
	var queue_limit := 1000
	var flush_calls := 0
	var last_flush_timeout_ms := 0
	var fail_with_timeout := false
	var last_error := ""
	var session_events: Array[Dictionary] = []
	var session_write_fails := false

	func event_backend_start_session(event_json: String, _started_at_ms: int) -> bool:
		if session_write_fails:
			return false
		session_events.append(JSON.parse_string(event_json))
		return true

	func event_backend_configure(
		_storage_path: String,
		_endpoint: String,
		_game_key: String,
		configured_max_batch: int,
		configured_queue_limit: int,
		_platform: String
	) -> bool:
		max_batch = configured_max_batch
		queue_limit = configured_queue_limit
		return true

	func event_backend_enqueue(event_json: String) -> bool:
		var value: Variant = JSON.parse_string(event_json)
		if not value is Dictionary:
			last_error = "invalid_native_event_json"
			return false
		var event := (value as Dictionary).duplicate(true)
		for existing: Dictionary in queue:
			if existing.get("eventId", "") == event.get("eventId", ""):
				return true
		queue.append(event)
		while queue.size() > queue_limit:
			queue.pop_front()
		last_error = ""
		return true

	func event_backend_import(events_json: String) -> bool:
		var values: Variant = JSON.parse_string(events_json)
		if not values is Array:
			last_error = "invalid_native_event_import"
			return false
		for value: Variant in values:
			if not value is Dictionary:
				return false
			var exists := false
			for current: Dictionary in queue:
				if current.get("eventId", "") == value.get("eventId", ""):
					exists = true
					break
			if not exists:
				queue.append((value as Dictionary).duplicate(true))
		while queue.size() > queue_limit:
			queue.pop_front()
		return true

	func event_backend_bind_context(session_id: String, context_id: String) -> bool:
		for index: int in range(queue.size()):
			if queue[index].get("sessionId", "") == session_id \
					and String(queue[index].get("contextId", "")).is_empty():
				queue[index]["contextId"] = context_id
		return true

	func event_backend_clear() -> bool:
		queue.clear()
		return true

	func event_backend_snapshot_json() -> String:
		return JSON.stringify(queue)

	func event_backend_pending_count() -> int:
		return queue.size()

	func event_backend_flush(timeout_ms: int) -> int:
		flush_calls += 1
		last_flush_timeout_ms = timeout_ms
		var job_id := next_job_id
		next_job_id += 1
		if fail_with_timeout:
			results[job_id] = JSON.stringify({
				"ok": false, "accepted": 0, "remaining": queue.size(),
				"timed_out": true, "error": "timeout", "acked_event_ids": [],
			})
			return job_id
		var retained: Array[Dictionary] = []
		var acked: Array[String] = []
		for event: Dictionary in queue:
			if String(event.get("contextId", "")).is_empty():
				retained.append(event)
			else:
				acked.append(String(event["eventId"]))
		queue = retained
		results[job_id] = JSON.stringify({
			"ok": queue.is_empty(),
			"accepted": acked.size(),
			"remaining": queue.size(),
			"timed_out": false,
			"error": "" if queue.is_empty() else "context_not_ready",
			"acked_event_ids": acked,
		})
		return job_id

	func event_backend_result_json(job_id: int) -> String:
		return String(results.get(job_id, ""))

	func event_backend_last_error() -> String:
		return last_error


class UnavailableRuntime:
	extends RefCounted

	## Mirrors the shape the client requires without a working native runtime.

	func prepare(_script: String, _version_id: String = "", _hash: String = "") -> bool:
		return false

	func execute(
		_script: String, _input: Variant, _version_id: String = "", _hash: String = ""
	) -> Dictionary:
		return {}


func _init() -> void:
	call_deferred("_run")


func _test_recovery_checks_wait_for_changes_or_retry_deadlines() -> void:
	var client := Client.new()
	var probe := OwnershipProbe.new()
	client.tracker = probe
	client._config_recovery_enabled = true
	client._pending_configs["old"] = {"sessionId": "old"}
	for index in range(6):
		client._schedule_retry("config:old")
	client._tick_pending_requests(0.0)
	_check(probe.checks == 1, "recovery initially checks ownership once")
	for index in range(120):
		client._tick_pending_requests(1.0 / 60.0)
	_check(probe.checks == 1, "backoff does not rescan pending sessions each frame")
	client._pending_work_changed()
	client._tick_pending_requests(0.0)
	_check(probe.checks == 2, "state changes wake recovery immediately")
	client.free()


func _run() -> void:
	print("GameAlgo Godot SDK Protocol v1 contracts")
	_test_platform_allowlist()
	_test_recovery_checks_wait_for_changes_or_retry_deadlines()
	_test_base_url_and_key_validation()
	_test_device_os_version()
	_test_string_name_payload_normalization()
	await _test_foreground_clock()
	await _test_live_ops()
	await _test_config_request_envelope()
	await _test_old_user_classification()
	await _test_device_version_override()
	await _test_event_envelope_and_batching()
	await _test_string_name_event_payloads()
	await _test_session_state_and_exit_page()
	await _test_registered_ad_placement()
	await _test_event_batch_completion_policy()
	await _test_native_event_backend_migration_and_recovery()
	await _test_native_mobile_session_registration()
	await _test_native_queue_full_triggers_flush()
	await _test_session_end_flushes_on_bind_and_startup()
	await _test_bound_event_admission_survives_restart()
	await _test_event_admission_storage_failure()
	await _test_cached_snapshot_does_not_own_new_session()
	await _test_attribution_and_identifiers_wait_for_matching_context()
	await _test_queue_limit_drops_oldest_silently()
	await _test_queue_limit_across_restarts()
	await _test_queue_limit_restores_oversized_storage()
	await _test_queue_limit_preserves_inflight()
	await _test_queue_limit_mixed_sessions()
	await _test_queue_restore_trim_storage_retry()
	await _test_config_envelope_recovers_first_save_failure()
	await _test_config_envelope_lifecycle_retries_save()
	await _test_config_envelope_waits_for_attribution_save()
	await _test_cross_origin_rejected()
	await _test_executor_typed_reads()
	await _test_script_runtime_fails_closed()
	await _test_custom_event_quota()
	await _test_downloaded_context_event_quota()
	await _test_quota_buckets_follow_the_context()
	await _test_quota_survives_restart()
	await _test_quota_diagnostic_is_reported_once()
	await _test_milestone_deduplication()
	await _test_milestone_survives_restart()
	await _test_attribution_upload_and_ack()
	await _test_attribution_status_normalization()
	await _test_bound_events_bypass_unbound()
	await _test_config_recovery_with_unresolved_measurement()
	await _test_config_binding_storage_failure()
	await _test_config_backoff_bound()
	await _test_config_recovers_without_foreground()
	await _test_unbound_sessions_survive_restart()
	await _test_overlapping_config_sessions()
	await _test_attribution_autonomous_retry()
	await _test_legacy_attribution_ack()
	await _test_legacy_attribution_ack_cleanup(false)
	await _test_legacy_attribution_ack_cleanup(true)
	await _test_legacy_default_observation_time(false)
	await _test_legacy_default_observation_time(true)
	await _test_attribution_ack_cleanup_survives_restart()
	await _test_attribution_consent_and_restart()
	await _test_attribution_newer_value_race()
	await _test_attribution_pause_inflight()
	await _test_attribution_revoke_inflight()
	await _test_context_identifiers()
	await _test_oaid_caid_identifiers()
	await _test_malformed_identifier_responses()
	await _test_observability()
	await _test_automatic_idfv()
	await _test_automatic_idfv_after_context_recovery()
	await _test_idfv_does_not_steal_last_error()
	print("RESULT: %d passed, %d failed" % [_passed, _failed])
	quit(0 if _failed == 0 else 1)


# --- contracts ---------------------------------------------------------------


func _test_foreground_clock() -> void:
	var storage := MemoryStore.new()
	var tracker := Tracker.new()
	_check(tracker.configure(null, storage, {
		"user_id": "clock-user", "session_id": "clock-old", "measurement_allowed": true,
		"flush_interval": 0.0,
	}), "foreground clock configures")
	_check(tracker.get_foreground_time_ms() == 0, "clock starts at zero")
	tracker._duration_sample_at = Time.get_ticks_msec() - 41_000
	tracker.tick(0.0)
	var start := tracker.get_foreground_time_ms()
	_check(start == 1000, "delayed tick adds at most one second")
	var saved := storage.values.duplicate(true)
	var unchanged := true
	for _index: int in range(100):
		unchanged = unchanged and tracker.get_foreground_time_ms() == start
	_check(unchanged, "repeated reads do not advance clock")
	_check(storage.values == saved, "reads never write storage")
	_check(tracker.new_session("clock-next"), "new session starts")
	_check(tracker.get_foreground_time_ms() == start, "new session preserves cumulative time")
	tracker._duration_sample_at = Time.get_ticks_msec() - 1000
	tracker.tick(0.0)
	_check(tracker.get_foreground_time_ms() - start == 1000, "elapsed time spans session rotation")
	tracker.set_context_id("clock-ctx")
	_check(await tracker.track_session_end({}, false), "manual end uses the clock")
	var events := tracker.pending_events_for_testing()
	_check(events[-1]["payload"]["sessionDurationMs"] == 1000, "session end uses clock offset")
	var client := _make_client({})
	_check(client.get_foreground_time_ms() == client.tracker.get_foreground_time_ms(), "client exposes tracker clock")
	client.free()


func _test_platform_allowlist() -> void:
	# The wire value is the running OS, never the engine. Keep this list in step
	# with the platform enum in protocol/openapi.yaml.
	_check(
		Client.ALLOWED_PLATFORMS == ["android", "ios"],
		"only the two mobile platforms are accepted"
	)
	for platform: String in Client.ALLOWED_PLATFORMS:
		var client := _make_client({"platform": platform})
		_check(client != null, "platform %s accepted" % platform)
		if client != null:
			client.free()
	# Desktop exports are refused locally rather than sending a value the server
	# rejects with 400.
	for platform: String in ["web", "maker", "godot", "macos", "windows", "linux", ""]:
		var rejected := _configure_result({"platform": platform})
		_check(
			not rejected["ok"] and rejected["error"] == "invalid_platform",
			"platform %s rejected" % ("<empty>" if platform.is_empty() else platform)
		)
	# Case is normalized rather than rejected, so a caller passing OS.get_name()
	# verbatim still lands on a protocol value.
	_check(_configure_result({"platform": "IOS"})["ok"], "platform case is normalized")


func _test_base_url_and_key_validation() -> void:
	for base_url: String in [
		"http://gamealgo.example/api",
		"https://127.0.0.1/api",
		"https://gamealgo.example/api?token=x",
		"https://user@gamealgo.example/api",
	]:
		var result := _configure_result({"base_url": base_url})
		_check(
			not result["ok"] and result["error"] == "invalid_base_url",
			"base URL rejected: %s" % base_url
		)
	var bad_key := _configure_result({"game_key": "ga_admin_fixture"})
	_check(not bad_key["ok"], "admin key rejected as client key")
	var blank_key := _configure_result({"game_key": "ga_live_bad key"})
	_check(not blank_key["ok"], "game key with whitespace rejected")


func _test_device_os_version() -> void:
	var client := Client.new()
	var version := AndroidVersionFixture.new()
	_check(client._android_version_info(version) == {"osVersion": "14", "sdkInt": 34},
		"Android release and API level occupy separate device fields")
	version.RELEASE = " 12.1 "
	version.SDK_INT = 32
	_check(client._android_version_info(version) == {"osVersion": "12.1", "sdkInt": 32},
		"Android release is read directly without a hardcoded API mapping")
	version.RELEASE = " "
	_check(client._android_version_info(version) == {"sdkInt": 32},
		"an empty release never falls back to the API/build version")
	version.RELEASE = 14
	version.SDK_INT = "34"
	_check(client._android_version_info(version).is_empty(),
		"invalid Android version field types are omitted")
	version.RELEASE = "14"
	for invalid_sdk: Variant in [0, -1, 34.5, null]:
		version.SDK_INT = invalid_sdk
		_check(client._android_version_info(version) == {"osVersion": "14"},
			"invalid API level is omitted without dropping a valid release")
	_check(client._android_version_info(null).is_empty(), "an unavailable Android version class is safe")
	if OS.get_name() != "Android":
		var device := client._default_device()
		_check(device.get("osVersion") == OS.get_version(), "non-Android OS versions remain unchanged")
		_check(not device.has("sdkInt"), "non-Android devices do not gain an Android API level")
	client.free()


func _test_device_version_override() -> void:
	var transport := TransportFixture.new()
	var client := _make_client({
		"platform": "android", "transport": transport,
		"device": {"osVersion": "14", "sdkInt": 34},
	})
	if client == null:
		_check(false, "device version override fixture configured")
		return
	await client.refresh(true)
	var bodies := transport.bodies_for("/v1/config")
	_check(bodies.size() == 1, "device version override sends one config request")
	if not bodies.is_empty():
		var device: Dictionary = bodies[0]["device"]
		_check(device.get("osVersion") == "14", "config preserves an explicit OS release override")
		_check(device.get("sdkInt") == 34, "config carries the API level as a JSON number")
		_check(device.get("runtime") == "godot", "version overrides retain other default device fields")
	client.free()


func _test_old_user_classification() -> void:
	for first: bool in [true, false]:
		var storage := MemoryStore.new()
		var inputs: Array = [null, first, not first, null]
		for index: int in range(inputs.size()):
			var transport := TransportFixture.new()
			var options := {"storage": storage, "transport": transport}
			if inputs[index] is bool:
				options["is_old_user"] = inputs[index]
			var client := _make_client(options)
			if client == null:
				_check(false, "old-user fixture configured")
				continue
			await client.refresh(true)
			var bodies := transport.bodies_for("/v1/config")
			_check(bodies.size() == 1, "old-user config request issued")
			if not bodies.is_empty():
				if index == 0:
					_check(not bodies[0].has("isOldUser"), "omitted flag stays absent")
				else:
					_check(bodies[0].get("isOldUser") == first, "first explicit flag survives restart")
			client.free()
	_check(not _configure_result({"is_old_user": "false"})["ok"], "old-user string rejected")


func _test_live_ops() -> void:
	var transport := TransportFixture.new()
	var client := _make_client({"transport": transport, "app_version": "1.2.3"})
	var auth := {"cloudToken": "session"}
	var state: Dictionary = await client.get_live_ops_state({"platform": "android"})
	_check(state.ok and state.data.test, "Live Ops state decoded")
	_check(transport.requests.back().url.ends_with("/state?platform=android&clientBuild=1.2.3"), "Live Ops state query")
	_check(not transport.requests.back().headers.has("X-GameAlgo-Cloud-Token"), "Live Ops public state")
	var rejected: Dictionary = await client.list_live_ops_mail()
	_check(not rejected.ok and rejected.error.status == 401, "Live Ops rejects missing session")
	await client.sync_live_ops_player({}, auth)
	await client.list_live_ops_mail(auth)
	await client.claim_live_ops_mail("a/b", auth)
	_check(transport.requests.back().url.to_lower().ends_with("/mail/a%2fb/claim"), "Live Ops mail id encoded")
	_check(transport.requests.back().body == "{}", "Live Ops claim JSON")
	await client.redeem_live_ops_code("gift", auth)
	await client.submit_live_ops_feedback({"content": "QA"}, auth)
	await client.record_live_ops_ledger({"currencyKey": "coins", "delta": 1}, auth)
	_check(transport.requests.back().headers["X-GameAlgo-Cloud-Token"] == "session", "Live Ops player auth")
	await client.report_live_ops_crash({"signature": "QA", "build": "1"})
	_check(not transport.requests.back().headers.has("X-GameAlgo-Cloud-Token"), "Live Ops crash is public")
	client.free()


func _test_config_request_envelope() -> void:
	var transport := TransportFixture.new()
	var client := _make_client({"transport": transport, "app_version": "1.2.3"})
	if client == null:
		_check(false, "config envelope fixture configured")
		return
	await client.refresh(true)
	var bodies := transport.bodies_for("/v1/config")
	_check(bodies.size() == 1, "one /v1/config request issued")
	if bodies.is_empty():
		client.free()
		return
	var body: Dictionary = bodies[0]
	for field: String in [
		"userId", "sessionId", "platform", "sdkVersion", "appVersion",
		"experimentIntegrationVersion",
		"createdLocalAt", "timezone", "device", "isDebug",
	]:
		_check(body.has(field), "/v1/config carries %s" % field)
	_check(not body.has("userCreatedAt"), "first-init /v1/config omits userCreatedAt")
	_check(not body.has("userCreatedLocalAt"), "first-init /v1/config omits userCreatedLocalAt")
	var identity: Dictionary = client.user_identity()
	_check(
		String(identity.get("userCreatedAt", "")) == "2026-01-01T00:00:00.000Z",
		"first-init /v1/config calibrates userCreatedAt from serverTime"
	)
	_check(
		not String(identity.get("userCreatedLocalAt", "")).is_empty(),
		"first-init /v1/config calibrates userCreatedLocalAt from serverTime"
	)
	await client.refresh(true)
	var bodies_after := transport.bodies_for("/v1/config")
	_check(bodies_after.size() == 2, "second /v1/config request issued on force refresh")
	if bodies_after.size() >= 2:
		var second_body: Dictionary = bodies_after[1]
		_check(
			String(second_body.get("userCreatedAt", "")) == "2026-01-01T00:00:00.000Z",
			"second /v1/config sends calibrated userCreatedAt"
		)
		_check(
			String(second_body.get("userCreatedLocalAt", "")) == String(identity.get("userCreatedLocalAt", "")),
			"second /v1/config sends calibrated userCreatedLocalAt"
		)
	_check(body.get("platform", "") == "ios", "/v1/config reports the configured platform")
	_check(body.get("appVersion", "") == "1.2.3", "/v1/config reports the app version")
	_check(
		int(body.get("experimentIntegrationVersion", 0)) == 7,
		"/v1/config reports the pinned integration version"
	)
	var device: Variant = body.get("device", {})
	_check(device is Dictionary, "device context is an object")
	if device is Dictionary:
		# The engine is reported here so it never occupies the platform dimension.
		_check(device.get("runtime", "") == "godot", "device.runtime identifies the engine")
		_check(String(device.get("godotVersion", "")) != "", "device.godotVersion is populated")
	var headers: Dictionary = transport.requests[0].get("headers", {})
	_check(headers.get("X-GameAlgo-Key", "") == GAME_KEY, "every request carries X-GameAlgo-Key")
	_check(headers.get("Content-Type", "") == "application/json", "config POST is JSON")
	client.free()


func _test_registered_ad_placement() -> void:
	var path := ProjectSettings.globalize_path("res://../protocol/fixtures/ad-placement-event.json").simplify_path()
	var fixture: Dictionary = JSON.parse_string(FileAccess.get_file_as_string(path))
	var transport := TransportFixture.new()
	var client := _make_client({"transport": transport})
	await client.refresh(true)
	var id := String(fixture["adPlacementId"])
	var invalid_ids: Array = fixture["invalidIds"]
	_check(not client.tracker.has_method("track_ad"), "new SDK exposes only registered placement tracking")
	_check(not client.tracker.track_ad_placement(id, NAN), "NaN revenue is refused")
	_check(not client.tracker.track_ad_placement(id, INF), "infinite revenue is refused")
	_check(client.tracker.track_ad_placement(id, fixture["revenue"], fixture["network"], fixture["payload"]), "registered placement is admitted")
	_check(client.tracker.track_ad_placement(id, 0), "zero revenue is admitted")
	for invalid: String in invalid_ids:
		_check(client.tracker.track_ad_placement(invalid, 0), "invalid placement ID falls back without dropping ad_view")
	await client.flush()
	var bodies := transport.bodies_for("/v1/events/batch")
	_check(bodies.size() == 1, "registered ads use existing batch upload")
	var events: Array = bodies[0]["events"]
	_check(events.size() == 2 + invalid_ids.size(), "valid and unregistered fallback calls enter the queue")
	_check(events[0]["eventType"] == "ad_view", "registered ads are standard ad_view")
	_check(events[0]["payload"] == fixture["expectedPayload"], "registered ad matches shared wire fixture")
	_check(events[2]["payload"].get("adPlacementUnregistered", false) == true, "fallback ad marks unregistered placement")
	_check(events[2]["payload"].get("placement", "") == "未登记广告位", "blank fallback ad uses default placement")
	_check(fixture["payload"]["placement"] == "legacy-name", "registered ads do not mutate caller payload")
	client.free()


func _test_event_batch_completion_policy() -> void:
	var path := ProjectSettings.globalize_path("res://../protocol/fixtures/event-batch-ack.json").simplify_path()
	var fixture: Variant = JSON.parse_string(FileAccess.get_file_as_string(path))
	if not fixture is Dictionary:
		_check(false, "shared event batch completion fixtures are readable")
		return
	for case: Dictionary in fixture["cases"]:
		var transport := TransportFixture.new()
		transport.event_response_override = case["response"]
		var storage := MemoryStore.new()
		var client := _make_client({"transport": transport, "storage": storage, "logger": null})
		if client == null:
			_check(false, "batch completion client configures")
			continue
		await client.refresh(true)
		for index: int in range(int(fixture["batchSize"])):
			client.tracker.track_level_end({"level": index})
		var before: Array = client.tracker.pending_events_for_testing()
		var result: Dictionary = await client.flush()
		var label := String(case["name"])
		_check(result["ok"] == case["terminal"], label + ": terminal policy matches Maker and Rust")
		_check(transport.bodies_for("/v1/events/batch").size() == 1, label + ": one request per attempt")
		if case["terminal"]:
			_check(result["accepted"] == case["accepted"], label + ": reports the actual accepted count")
			_check(result["remaining"] == 0 and client.tracker.pending_count() == 0, label + ": entire batch leaves the queue")
			_check(result["acked_event_ids"] == _event_ids(before), label + ": completion IDs cover the resolved batch, not just accepted rows")
			await client.flush()
			_check(transport.bodies_for("/v1/events/batch").size() == 1, label + ": completed batch is never replayed")
		else:
			_check(client.tracker.pending_events_for_testing() == before, label + ": failed batch keeps original IDs and contents")
			transport.event_response_override = {"ok": true, "accepted": 1}
			var retried: Dictionary = await client.flush()
			_check(retried["ok"] and retried["accepted"] == 1 and retried["remaining"] == 0, label + ": later positive acknowledgement can drain the retry")
		client.free()
		var restored := _make_client({"transport": TransportFixture.new(), "storage": storage, "logger": null})
		_check(restored.tracker.pending_count() == 0, label + ": removed batch stays removed after restart")
		restored.free()
	# Transport failure is not a successful positive acknowledgement.
	var offline := TransportFixture.new()
	var client := _make_client({"transport": offline, "logger": null})
	await client.refresh(true)
	client.tracker.track_level_end({"level": 1})
	var before: Array = client.tracker.pending_events_for_testing()
	offline.events_ok = false
	var failed: Dictionary = await client.flush()
	_check(not failed["ok"] and failed["error"] == "http_503", "transport errors still fail the batch")
	_check(client.tracker.pending_events_for_testing() == before, "transport errors retain the original event")
	offline.events_ok = true
	_check((await client.flush())["ok"], "transport errors can recover on a later attempt")
	client.free()


func _string_name_payload() -> Dictionary:
	var payload: Dictionary = {}
	payload.result = "win"
	payload.steps = 12
	payload.durationMs = 2500.5
	payload.isNewUser = false
	payload.empty = ""
	payload.nullable = null
	payload.details = {&"stage": &"clear", &"metrics": {&"steps": 12}}
	payload.history = [{&"result": &"win", &"steps": 0}]
	return payload


func _expected_string_name_payload() -> Dictionary:
	return {
		"result": "win", "steps": 12, "durationMs": 2500.5, "isNewUser": false,
		"empty": "", "nullable": null,
		"details": '{"metrics":{"steps":12},"stage":"clear"}',
		"history": '[{"result":"win","steps":0}]',
	}


func _test_string_name_payload_normalization() -> void:
	var payload := _string_name_payload()
	var original := JSON.stringify(payload, "", true, true)
	_check(payload.keys().all(func(key: Variant): return key is StringName),
		"dot-access fixture really contains StringName keys")
	var normalized := Util.normalize_payload(payload)
	_check(normalized == _expected_string_name_payload(),
		"dot-access payload preserves results, numbers, false, null, and nested JSON strings")
	_check(normalized.keys().all(func(key: Variant): return key is String),
		"normalized payload keys are ordinary String values")
	var ordinary: Dictionary = {}
	for key: Variant in payload:
		ordinary[String(key)] = payload[key]
	_check(Util.normalize_payload(ordinary) == normalized,
		"String and StringName field names produce the same payload")
	_check(JSON.stringify(payload, "", true, true) == original \
			and payload.keys().all(func(key: Variant): return key is StringName),
		"normalization does not mutate the caller's values or key types")
	var typed: Dictionary[StringName, Variant] = {&"result": &"win", &"steps": 0}
	_check(Util.normalize_payload(typed) == {"result": "win", "steps": 0},
		"typed StringName dictionaries and StringName string values are supported")
	_check(Util.valid_json_value(payload[&"details"]) and Util.valid_json_value(payload[&"history"]),
		"nested StringName keys and values pass JSON validation")
	_check(not Util.valid_json_value({1: "invalid"}), "numeric dictionary keys remain invalid")
	var invalid: Dictionary = {
		&"": "empty", 1: "numeric-key", &"nan": NAN, &"infinity": INF,
		&"object": Vector2.ONE, &"bad_nested": {&"number": NAN}, &"bad_array": [{1: true}],
	}
	_check(Util.normalize_payload(invalid).is_empty(),
		"invalid keys, non-finite numbers, unsupported types, and invalid nested values remain omitted")
	var deep: Variant = true
	for _depth in range(Util.MAX_JSON_DEPTH + 2):
		deep = {&"next": deep}
	_check(not Util.valid_json_value(deep) and Util.normalize_payload({&"deep": deep}).is_empty(),
		"StringName support preserves the JSON depth limit")


func _test_string_name_event_payloads() -> void:
	# Godot's JSON parser reads every number as float. Compare both paths in
	# their JSON representation rather than requiring int/float Variant identity.
	var expected_wire: Dictionary = JSON.parse_string(Util.canonical_json(_expected_string_name_payload()))
	for native_queue: bool in [false, true]:
		var transport := TransportFixture.new()
		var backend: Variant = NativeEventBackendFixture.new() if native_queue else null
		var client := _make_client({"transport": transport, "event_backend": backend})
		if client == null:
			_check(false, "StringName event fixture configures")
			continue
		await client.refresh(true)
		var dot := _string_name_payload()
		var ordinary: Dictionary = {}
		for key: Variant in dot:
			ordinary[String(key)] = dot[key]
		_check(client.tracker.track_level_end(dot) and client.tracker.track_level_end(ordinary),
			"both field-name styles enter the event queue")
		var new_user: Dictionary = {}
		new_user.isNewUser = true
		_check(client.tracker.track_event("new_user", new_user), "dot-access new-user flag enters the queue")
		var queued: Array = client.tracker.pending_events_for_testing()
		_check(queued.size() == 3, "StringName fields do not alter event admission")
		if queued.size() == 3:
			for index in range(2):
				_check(JSON.parse_string(Util.canonical_json(queued[index]["payload"])) == expected_wire,
					"queued payload preserves all fields through native JSON or legacy storage")
			_check(queued[2]["eventType"] == "_new_user" and queued[2]["payload"] == {"isNewUser": true},
				"custom new-user event retains its boolean flag")
		var result: Dictionary = await client.flush()
		_check(result.get("ok", false) and result.get("accepted", 0) == 3,
			"both native and legacy paths flush all three events")
		if not native_queue:
			var bodies := transport.bodies_for("/v1/events/batch")
			_check(bodies.size() == 1, "StringName events share one JSON batch")
			if bodies.size() == 1:
				var events: Array = bodies[0]["events"]
				_check(events.size() == 3 and events[0]["payload"] == expected_wire \
						and events[1]["payload"] == expected_wire \
						and events[2]["payload"] == {"isNewUser": true},
					"actual serialized batch JSON contains identical complete payloads for both field-name styles")
		client.free()


func _test_event_envelope_and_batching() -> void:
	var transport := TransportFixture.new()
	var client := _make_client({"transport": transport, "event_max_batch_size": 3})
	if client == null:
		_check(false, "event envelope fixture configured")
		return
	await client.refresh(true)
	for index: int in range(5):
		client.tracker.track("level_end", {"level": index})
	# track() starts an automatic flush once a batch fills, so drain both that
	# upload and whatever is left before asserting.
	for _frame: int in range(4):
		await process_frame
	await client.tracker.flush()
	var bodies := transport.bodies_for("/v1/events/batch")
	_check(not bodies.is_empty(), "events are uploaded")
	if bodies.is_empty():
		client.free()
		return
	var oversized := 0
	var uploaded := 0
	for batch: Dictionary in bodies:
		var events: Array = batch.get("events", [])
		uploaded += events.size()
		if events.size() > 3:
			oversized += 1
	_check(oversized == 0, "no batch exceeds the configured batch size")
	_check(uploaded == 5, "every tracked event is uploaded exactly once")
	var first: Array = bodies[0].get("events", [])
	var event: Dictionary = first[0] if first.size() > 0 else {}
	for field: String in [
		"eventId", "contextId", "userId", "sessionId", "eventType",
		"timestamp", "createdLocalAt", "isDebug", "payload",
	]:
		_check(event.has(field), "event carries %s" % field)
	_check(String(event.get("contextId", "")) == "context-1", "queued events bind the live context")
	_check(String(event.get("eventType", "")) == "level_end", "standard event type is not prefixed")
	var ids: Dictionary = {}
	for batch: Dictionary in bodies:
		for queued: Dictionary in batch.get("events", []):
			ids[String(queued.get("eventId", ""))] = true
	_check(ids.size() == 5, "every event gets a distinct eventId")
	client.free()


func _test_native_event_backend_migration_and_recovery() -> void:
	var storage := MemoryStore.new()
	var legacy := _make_client({
		"storage": storage,
		"transport": TransportFixture.new(),
		"session_id": "native-migration",
	})
	legacy.tracker.set_context_id("native-context")
	_check(
		legacy.tracker.track_ad_placement("gap_0123456789abcdef0123456789abcdef", 0.1),
		"legacy event is durable before native migration"
	)
	var legacy_event: Dictionary = legacy.tracker.pending_events_for_testing()[0]
	var event_id := String(legacy_event["eventId"])
	var legacy_key: String = "events_" + String(legacy._namespace)
	_check(storage.values.has(legacy_key), "legacy event queue fixture is app-owned")
	legacy.free()

	var backend := NativeEventBackendFixture.new()
	var migrated := _make_client({
		"storage": storage,
		"transport": TransportFixture.new(),
		"event_backend": backend,
		"session_id": "native-current",
	})
	_check(
		_event_ids(migrated.tracker.pending_events_for_testing()) == [event_id],
		"native backend imports the legacy queue without changing event IDs"
	)
	_check(not storage.values.has(legacy_key), "legacy queue is removed after native import commits")
	var ack: Dictionary = await migrated.flush(2500)
	_check(
		bool(ack.get("ok", false)) and int(ack.get("accepted", 0)) == 1 \
				and int(ack.get("remaining", -1)) == 0 \
				and ack.get("acked_event_ids", []).has(event_id) \
				and not ack.has("acked_events"),
		"unified flush returns the original ACK shape without test-only event details"
	)
	migrated.free()
	var after_ack := _make_client({
		"storage": storage,
		"transport": TransportFixture.new(),
		"event_backend": backend,
	})
	_check(after_ack.tracker.pending_count() == 0, "ACKed native event is not restored")
	after_ack.tracker.set_context_id("timeout-context")
	_check(
		after_ack.tracker.track_ad_placement("gap_0123456789abcdef0123456789abcdef", 0.2),
		"paid callback event enters native storage"
	)
	var timeout_id := String(after_ack.tracker.pending_events_for_testing()[0]["eventId"])
	backend.fail_with_timeout = true
	var timed_out: Dictionary = await after_ack.flush(2500)
	_check(
		not bool(timed_out.get("ok", true)) and bool(timed_out.get("timed_out", false)) \
				and int(timed_out.get("remaining", 0)) == 1,
		"native timeout retains the paid event"
	)
	after_ack.free()
	var after_timeout := _make_client({
		"storage": storage,
		"transport": TransportFixture.new(),
		"event_backend": backend,
	})
	_check(
		_event_ids(after_timeout.tracker.pending_events_for_testing()) == [timeout_id],
		"timed-out native event restores with the same event ID"
	)
	after_timeout.free()


func _test_native_mobile_session_registration() -> void:
	for platform: String in ["android", "ios"]:
		await _test_native_session_registration_for_platform(platform)


func _test_native_session_registration_for_platform(platform: String) -> void:
	var backend := NativeEventBackendFixture.new()
	var transport := RecoveryTransport.new()
	var client := _make_client({
		"platform": platform, "event_backend": backend,
		"session_id": "android-session", "transport": transport,
		"json_decoder": ImmediateDecoder.new(),
	})
	_check(backend.session_events.size() == 1, "%s measurement registers a durable native session" % platform)
	var first := backend.session_events[0]
	_check(first["eventType"] == "session_end" and first["sessionId"] == "android-session",
		"native session template preserves the event and session identity")
	_check(not String(first["eventId"]).is_empty(), "native session template has a stable recovery event ID")
	await client.start()
	var previous_context: String = client.tracker.current_context_id()
	var previous_start: float = client.tracker._session_start_unix
	var config_calls := transport.config_calls
	var flush_calls := backend.flush_calls
	_check(await client.new_session("android-session") \
		and client.tracker.current_context_id() == previous_context \
		and client.tracker._session_start_unix == previous_start \
		and backend.session_events.size() == 1 \
		and backend.flush_calls == flush_calls and transport.config_calls == config_calls,
		"the current session ID is a no-op without resetting context, duration or config")
	transport.hold_config = true
	client.new_session("android-next")
	_check(backend.session_events.size() == 2 and backend.session_events[1]["sessionId"] == "android-next",
		"explicit session changes replace the native session template")
	_check(backend.flush_calls > flush_calls and client.tracker.current_session_id() == "android-next" \
		and transport.config_calls == config_calls + 1,
		"rotation starts native flush without waiting for the new config response")
	transport.hold_config = false
	transport.released.emit()
	_check(client.tracker.current_context_id() == "context-android-next",
		"new context binds normally after the rotation flush has started")
	backend.fail_with_timeout = true
	transport.config_ok = false
	flush_calls = backend.flush_calls
	_check(not await client.new_session("offline-next") \
		and backend.flush_calls > flush_calls \
		and client.tracker.current_session_id() == "offline-next",
		"upload and config failures do not roll back a durably committed session switch")
	backend.session_write_fails = true
	client.tracker.set_context_id("before-failed-rotation")
	client.tracker.set_event_quota({"mode": "enforce", "ordinaryEventLimit": 12})
	previous_context = client.tracker.current_context_id()
	previous_start = client.tracker._session_start_unix
	var previous_quota: Dictionary = client.tracker._event_quota.duplicate(true)
	flush_calls = backend.flush_calls
	_check(not await client.new_session("not-durable") \
		and client.tracker.current_session_id() == "offline-next" \
		and client.tracker.current_context_id() == previous_context \
		and client.tracker._session_start_unix == previous_start \
		and client.tracker._event_quota == previous_quota \
		and backend.flush_calls == flush_calls,
		"failed native session writes preserve session, context, duration and quota without flushing")
	client.free()
	var denied := NativeEventBackendFixture.new()
	client = _make_client({
		"platform": platform, "event_backend": denied, "measurement_allowed": false,
		"transport": TransportFixture.new(),
	})
	_check(denied.session_events.is_empty(), "denied measurement creates no native session marker")
	client.tracker.new_session("denied-next")
	_check(denied.session_events.is_empty() and denied.flush_calls == 0,
		"session rotation without measurement consent generates no marker or flush")
	denied.session_write_fails = true
	_check(not client.set_measurement_allowed(true) and not client.tracker.measurement_allowed(),
		"failed native marker persistence does not enable measurement")
	denied.session_write_fails = false
	_check(client.set_measurement_allowed(true) and denied.session_events.size() == 1,
		"measurement grant registers the current native session")
	client.free()


func _test_native_queue_full_triggers_flush() -> void:
	var backend := NativeEventBackendFixture.new()
	var client := _make_client({
		"transport": TransportFixture.new(),
		"event_backend": backend,
		"event_max_batch_size": 100,
	})
	client.tracker.set_context_id("auto-flush-context")
	for index: int in range(100):
		_check(client.tracker.track("level_end", {"level": index}), "native event %d admitted" % index)
	_check(backend.flush_calls == 1, "native queue reaching 100 starts one automatic flush")
	_check(client.tracker.pending_count() == 0, "automatic native flush commits its ACK")
	client.free()


func _test_session_end_flushes_on_bind_and_startup() -> void:
	# 1. Pre-existing bound session_end restored at startup flushes immediately on start().
	var startup_backend := NativeEventBackendFixture.new()
	startup_backend.queue.append({
		"eventId": "recovered-end", "contextId": "prev-ctx", "userId": "u1",
		"sessionId": "prev-session", "eventType": "session_end", "isDebug": false,
		"timestamp": "2026-11-23T00:00:00.000Z",
		"createdLocalAt": "2026-11-23T08:00:00.000+08:00",
		"payload": {"reason": "process_restart", "sessionDurationMs": 5000},
	})
	var startup_client := _make_client({
		"platform": "ios", "event_backend": startup_backend,
		"transport": RecoveryTransport.new(), "json_decoder": ImmediateDecoder.new(),
	})
	_check(startup_backend.flush_calls == 0, "configure alone does not flush before start()")
	await startup_client.start()
	_check(
		startup_backend.flush_calls >= 1 and startup_backend.last_flush_timeout_ms == 10000 \
				and startup_client.tracker.pending_count() == 0,
		"start() immediately flushes a restored bound session_end with the 10s default budget"
	)
	startup_client.free()

	# 2. A session_end queued before contextId arrives flushes as soon as context binds.
	var bind_backend := NativeEventBackendFixture.new()
	var bind_client := _make_client({
		"platform": "ios", "event_backend": bind_backend, "session_id": "early-bg",
		"transport": RecoveryTransport.new(), "json_decoder": ImmediateDecoder.new(),
	})
	_check(await bind_client.tracker.track_session_end({"reason": "background"}, false),
		"unbound session_end enqueues before contextId arrives")
	_check(bind_backend.flush_calls == 0, "track_session_end(flush_immediately=false) waits for context")
	_check(bind_client.tracker.bind_session_context("early-bg", "ctx-early-bg"),
		"binding context succeeds for unbound session_end")
	_check(
		bind_backend.flush_calls == 1 and bind_backend.last_flush_timeout_ms == 10000 \
				and bind_client.tracker.pending_count() == 0,
		"bind_session_context() immediately flushes a newly bound session_end"
	)
	bind_client.free()


func _test_bound_event_admission_survives_restart() -> void:
	var storage := MemoryStore.new()
	var client := _bounded_client(storage, RecoveryTransport.new(), "durable-bound", 10)
	await client.start()
	_check(client.tracker.track_ad_placement("gap_0123456789abcdef0123456789abcdef", 0.1), "bound revenue is accepted durably")
	_check(await client.tracker.track_session_end({}, false), "bound session end is accepted durably before flush")
	var events: Array = client.tracker.pending_events_for_testing()
	_check(storage.values.get("events_" + client._namespace, []) == events, "bound events reach durable storage before track returns")
	client.free()
	var restored := _bounded_client(storage, RecoveryTransport.new(), "durable-restart", 10)
	_check(restored.tracker.pending_events_for_testing() == events, "crash before first flush preserves original bound event IDs and envelopes")
	restored.free()


func _test_event_admission_storage_failure() -> void:
	for bound: bool in [false, true]:
		var storage := FailingStore.new()
		var transport := RecoveryTransport.new()
		transport.config_ok = bound
		transport.events_ok = false
		var client := _bounded_client(storage, transport, "atomic-admission", 3, 3)
		await client.start()
		for index: int in range(3):
			client.tracker.track_ad_placement("gap_0123456789abcdef0123456789abcdef", 0.1, "", {"index": index})
		var before: Array = client.tracker.pending_events_for_testing()
		var event_key: String = "events_" + client._namespace
		var durable_before: Array = storage.values.get(event_key, []).duplicate(true)
		storage.refuse_saves = true
		_check(not client.tracker.track("_admission_probe", {}), "failed persistence truthfully rejects a new event with bound=%s" % bound)
		_check(client.tracker.pending_events_for_testing() == before, "rejected event cannot evict or remain queued with bound=%s" % bound)
		_check(storage.values.get(event_key, []) == durable_before, "failed admission preserves prior durable queue with bound=%s" % bound)
		_check(client.tracker._custom_counts.is_empty(), "rejected event consumes no custom quota")
		_check(not client.tracker.track_milestone("admission", "retry"), "failed milestone persistence rejects admission")
		_check(client.tracker._reached_milestone_keys.is_empty() and client.tracker._pending_milestone_keys.is_empty(), "rejected milestone consumes no dedupe key")
		storage.refuse_saves = false
		_check(client.tracker.track_milestone("admission", "retry"), "same milestone is accepted after storage recovers")
		var after: Array = client.tracker.pending_events_for_testing()
		_check(after.size() == 3 and _event_ids(after).slice(0, 2) == _event_ids(before).slice(1), "successful retry evicts only the oldest prior event")
		_check(storage.values.get(event_key, []) == after, "successful admission commits exactly the bounded live queue")
		client.free()


func _test_cached_snapshot_does_not_own_new_session() -> void:
	var storage := MemoryStore.new()
	var original_transport := RecoveryTransport.new()
	original_transport.experiments = [{"key": "cached_probe", "experimentId": "cached-experiment", "variant": "cached", "config": {"enabled": true}}]
	var original := _bounded_client(storage, original_transport, "cache-old", 10)
	await original.start()
	original.free()
	var transport := RecoveryTransport.new()
	transport.config_ok = false
	var client := _bounded_client(storage, transport, "cache-new", 10)
	_check(await client.start(), "cached assignments remain available during offline startup")
	_check(client.executor("cached_probe").variant("missing") == "cached", "cache preserves experiment assignment usability")
	_check(client.tracker.track_ad_placement("gap_0123456789abcdef0123456789abcdef", 0.1), "cached offline event is accepted")
	var before: Dictionary = client.tracker.pending_events_for_testing()[0]
	_check(before["contextId"] == "" and before["sessionId"] == "cache-new", "cached context never binds events from the new session")
	await client.tracker.flush()
	_check(transport.bodies_for("/v1/events/batch").is_empty(), "cached offline events wait for their own session context")
	transport.config_ok = true
	await client.refresh(true)
	var after: Array = client.tracker.pending_events_for_testing()
	_check(after.size() == 1 and after[0]["contextId"] == "context-cache-new" and after[0]["eventId"] == before["eventId"], "fresh config binds the original cached-start event to its matching session")
	client.free()


func _test_attribution_and_identifiers_wait_for_matching_context() -> void:
	var storage := MemoryStore.new()
	var transport := RecoveryTransport.new()
	var client := _bounded_client(storage, transport, "ownership-old", 10)
	await client.start()
	transport.config_ok = false
	await client.new_session("ownership-pending")
	var result: Dictionary = await client.set_attribution("adjust", {"network": "network-new"})
	_check(result.get("error") == "context_not_ready", "attribution waits while the new session has no matching context")
	_check(transport.bodies_for("/v1/attribution").is_empty(), "old cached context never leaks into new attribution requests")
	var original: Dictionary = client._pending_attributions.get("adjust", {}).duplicate(true)
	_check(original.get("contextId") == "" and original.get("sessionId") == "ownership-pending", "waiting attribution durably retains its original session without a stale context")
	var identifier: Dictionary = await client.set_adjust_adid("adid-new")
	_check(identifier.get("error") == "context_not_ready" and transport.bodies_for("/v1/context-identifiers").is_empty(), "identifier setter refuses a stale context during new-session recovery")
	client.free()
	var recovered_transport := RecoveryTransport.new()
	var recovered := _bounded_client(storage, recovered_transport, "ownership-current", 10)
	await recovered.start()
	recovered._tick_pending_requests(60.0)
	var bodies: Array = recovered_transport.bodies_for("/v1/attribution")
	_check(bodies.size() == 1 and bodies[0]["sessionId"] == "ownership-pending" and bodies[0]["contextId"] == "context-ownership-pending", "historical attribution recovers with its original matching context after restart")
	if bodies.size() == 1:
		for field: String in ["userId", "attributionHash", "attributedAt", "attribution"]:
			_check(bodies[0][field] == original[field], "attribution recovery preserves " + field)
	await recovered.set_adjust_adid("adid-current")
	var identifiers := recovered_transport.bodies_for("/v1/context-identifiers")
	_check(identifiers.size() == 1 and identifiers[0]["sessionId"] == "ownership-current" and identifiers[0]["contextId"] == "context-ownership-current", "identifier uses the current session after historical attribution recovery")
	recovered.free()


func _test_queue_limit_drops_oldest_silently() -> void:
	# The queue is a ring and the quota is a separate, earlier gate. Within quota
	# the oldest events are discarded to bound memory, exactly as the other SDKs
	# do. Quota refusals are covered by the custom event quota contracts.
	var transport := TransportFixture.new()
	# The effective limit is max(queue_limit, max_batch_size), and no refresh runs
	# here so there is no context to bind: flush refuses and the queue stays put.
	var client := _make_client({
		"transport": transport,
		"event_queue_limit": 4,
		"event_max_batch_size": 4,
	})
	if client == null:
		_check(false, "queue limit fixture configured")
		return
	var accepted := 0
	for index: int in range(10):
		if client.tracker.track("custom_probe", {"index": index}):
			accepted += 1
	_check(accepted == 10, "track() accepts every event past the queue limit")
	_check(client.tracker.pending_count() == 4, "queue is capped at the configured limit")
	var pending: Array[Dictionary] = client.tracker.pending_events_for_testing()
	var first_index := int(pending[0].get("payload", {}).get("index", -1)) if pending.size() > 0 else -1
	_check(first_index == 6, "the oldest events are the ones discarded")
	client.free()


func _bounded_client(storage: MemoryStore, transport: RecoveryTransport, session: String, limit: int, batch: int = 5) -> Node:
	var client := _make_client({
		"storage": storage, "transport": transport, "session_id": session,
		"json_decoder": ImmediateDecoder.new(), "logger": null, "platform": "android",
		"event_max_batch_size": batch, "event_queue_limit": limit,
	})
	client.set_process(false)
	return client


func _event_ids(events: Array) -> Array:
	return events.map(func(event: Dictionary) -> String: return String(event["eventId"]))


func _test_queue_limit_across_restarts() -> void:
	var storage := MemoryStore.new()
	var accepted_ids: Array = []
	for iteration: int in range(4):
		var transport := RecoveryTransport.new()
		transport.config_ok = false
		var client := _bounded_client(storage, transport, "bounded-%d" % iteration, 5)
		await client.start()
		for event_index: int in range(4):
			_check(client.tracker.track_ad_placement("gap_0123456789abcdef0123456789abcdef", 0.1), "offline queue accepts newest event within bounded storage policy")
			var pending: Array = client.tracker.pending_events_for_testing()
			accepted_ids.append(pending.back()["eventId"])
			_check(pending.size() <= 5, "total pending count stays bounded across repeated restarts")
		var expected := accepted_ids.slice(maxi(accepted_ids.size() - 5, 0))
		_check(_event_ids(client.tracker.pending_events_for_testing()) == expected, "overflow deterministically retains newest event IDs")
		var persisted: Array = storage.values["events_" + client._namespace]
		_check(_event_ids(persisted) == expected, "disk queue shares the same total cap and event identities")
		var requests: Dictionary = storage.values["config_requests_" + client._namespace]
		_check(requests.size() <= 2, "overflow removes retired config envelopes no longer referenced by events")
		client.free()


func _test_queue_limit_restores_oversized_storage() -> void:
	var storage := MemoryStore.new()
	var offline := RecoveryTransport.new()
	offline.config_ok = false
	var original := _bounded_client(storage, offline, "oversized", 10)
	await original.start()
	for index: int in range(9):
		original.tracker.track_ad_placement("gap_0123456789abcdef0123456789abcdef", 0.1)
	var ids := _event_ids(original.tracker.pending_events_for_testing()).slice(4)
	original.free()
	var restored := _bounded_client(storage, RecoveryTransport.new(), "limited", 5)
	_check(restored.tracker.pending_count() == 5, "restoring a larger legacy queue enforces the configured limit")
	_check(_event_ids(restored.tracker.pending_events_for_testing()) == ids, "restore trimming retains original IDs of newest events")
	_check(_event_ids(storage.values["events_" + restored._namespace]) == ids, "restore trimming reconciles the durable queue")
	restored.free()


func _test_queue_limit_preserves_inflight() -> void:
	var transport := RecoveryTransport.new()
	var client := _bounded_client(MemoryStore.new(), transport, "inflight", 5, 3)
	await client.start()
	transport.hold_events = true
	for index: int in range(3):
		client.tracker.track_ad_placement("gap_0123456789abcdef0123456789abcdef", 0.1)
	var inflight_ids := _event_ids(transport.held_event_batches[0])
	var newest: Array = []
	for index: int in range(4):
		_check(client.tracker.track_ad_placement("gap_0123456789abcdef0123456789abcdef", 0.2), "new event replaces oldest evictable event behind an in-flight batch")
		newest.append(client.tracker.pending_events_for_testing().back()["eventId"])
		_check(client.tracker.pending_count() <= 5, "in-flight events count toward the total limit")
	_check(_event_ids(client.tracker.pending_events_for_testing()) == inflight_ids + newest.slice(2), "overflow never evicts outstanding event identities")
	transport.events_ok = false
	transport.hold_events = false
	transport.released.emit()
	_check(client.tracker.pending_count() == 5, "failed in-flight batch returns to retry storage within the same cap")
	client.free()

	var full_transport := RecoveryTransport.new()
	var full := _bounded_client(MemoryStore.new(), full_transport, "full-inflight", 3, 3)
	await full.start()
	full_transport.hold_events = true
	for index: int in range(3):
		full.tracker.track_ad_placement("gap_0123456789abcdef0123456789abcdef", 0.1)
	_check(not full.tracker.track_ad_placement("gap_0123456789abcdef0123456789abcdef", 0.2), "when all capacity is in-flight a new event is truthfully refused")
	_check(full.tracker.pending_count() == 3, "a fully in-flight queue remains bounded")
	full_transport.hold_events = false
	full_transport.released.emit()
	full.free()


func _test_queue_limit_mixed_sessions() -> void:
	var transport := RecoveryTransport.new()
	transport.config_ok = false
	transport.events_ok = false
	var client := _bounded_client(MemoryStore.new(), transport, "mixed-old", 5, 2)
	await client.start()
	for index: int in range(2):
		client.tracker.track_ad_placement("gap_0123456789abcdef0123456789abcdef", 0.1)
	var old_ids := _event_ids(client.tracker.pending_events_for_testing())
	transport.config_ok = true
	await client.new_session("mixed-current")
	var newer_ids: Array = []
	for index: int in range(4):
		client.tracker.track_ad_placement("gap_0123456789abcdef0123456789abcdef", 0.2)
		newer_ids.append(client.tracker.pending_events_for_testing().back()["eventId"])
	_check(_event_ids(client.tracker.pending_events_for_testing()) == [old_ids[1]] + newer_ids, "overflow uses original acceptance order after bound-event retry bypasses older unbound events")
	client.free()


func _test_queue_restore_trim_storage_retry() -> void:
	var storage := FailingStore.new()
	var original := _bounded_client(storage, RecoveryTransport.new(), "trim-original", 10)
	for index: int in range(9):
		original.tracker.track_ad_placement("gap_0123456789abcdef0123456789abcdef", 0.1)
	var ids := _event_ids(original.tracker.pending_events_for_testing()).slice(4)
	original.free()
	var client := _make_client({
		"storage": storage, "transport": RecoveryTransport.new(), "session_id": "trim-retry",
		"json_decoder": ImmediateDecoder.new(), "logger": null, "platform": "android",
		"event_max_batch_size": 5, "event_queue_limit": 5,
		"measurement_allowed": false, "measurement_resolved": false,
	})
	client.set_process(false)
	storage.refuse_saves = true
	_check(not client.set_measurement_allowed(true), "failed trimmed queue persistence keeps restoration unresolved")
	storage.refuse_saves = false
	_check(client.set_measurement_allowed(true), "restoration retries when storage recovers")
	_check(_event_ids(client.tracker.pending_events_for_testing()) == ids, "retrying a failed trim neither duplicates nor loses retained event identities")
	client.free()


func _test_config_envelope_recovers_first_save_failure() -> void:
	var storage := ConfigSaveFailureStore.new()
	var offline := RecoveryTransport.new()
	offline.config_ok = false
	var client := _recovery_client(storage, offline, "save-original")
	await client.start()
	client.tracker.track_ad_placement("gap_0123456789abcdef0123456789abcdef", 0.1)
	var expected: Dictionary = client._pending_configs["save-original"].duplicate(true)
	client._process(61.0)
	_check(storage.values.has("config_requests_" + client._namespace), "failed first envelope save is retried before config recovery")
	client.free()
	var online := RecoveryTransport.new()
	var restarted := _recovery_client(storage, online, "save-restarted")
	await restarted.start()
	for index: int in range(3):
		restarted._process(61.0)
	await restarted.tracker.flush()
	_check(online.bodies_for("/v1/config").has(JSON.parse_string(Util.canonical_json(expected))), "storage recovery replays the exact original config envelope")
	_check(restarted.tracker.pending_count() == 0, "one failed envelope write cannot orphan a later durable event")
	restarted.free()


func _test_config_envelope_lifecycle_retries_save() -> void:
	var storage := ConfigSaveFailureStore.new()
	storage.failures_remaining = 100
	var transport := RecoveryTransport.new()
	transport.config_ok = false
	var client := _recovery_client(storage, transport, "lifecycle-original")
	var failures: Array = []
	client.request_failed.connect(func(code: String) -> void: failures.append(code))
	await client.start()
	var expected: Dictionary = client._pending_configs["lifecycle-original"].duplicate(true)
	client.tracker.track_ad_placement("gap_0123456789abcdef0123456789abcdef", 0.1)
	_check(failures.has("config_request_persistence_failed"), "config-envelope persistence failure is observable")
	storage.failures_remaining = 0
	client._notification(Node.NOTIFICATION_APPLICATION_PAUSED)
	_check(storage.values.get("config_requests_" + client._namespace, {}).get("lifecycle-original", {}) == expected, "lifecycle save reconciles the original request without retiming it")
	client.free()


func _test_config_envelope_waits_for_attribution_save() -> void:
	var storage := ConfigSaveFailureStore.new()
	storage.failures_remaining = 0
	var transport := RecoveryTransport.new()
	transport.config_ok = false
	var client := _recovery_client(storage, transport, "attr-save-old")
	await client.start()
	await client.set_attribution("adjust", {"network": "paid"})
	transport.config_ok = true
	await client.new_session("attr-save-current")
	storage.failing_prefix = "pending_attribution_"
	storage.failures_remaining = 100
	client._process(61.0)
	client._process(61.0)
	client.free()
	storage.failures_remaining = 0
	var online := RecoveryTransport.new()
	var restarted := _recovery_client(storage, online, "attr-save-restart")
	await restarted.start()
	for index: int in range(4):
		restarted._process(61.0)
	var bodies := online.bodies_for("/v1/attribution")
	_check(bodies.size() == 1 and bodies[0]["contextId"] == "context-attr-save-old", "historical envelope remains until attribution context binding is durable")
	restarted.free()


func _test_cross_origin_rejected() -> void:
	var transport := TransportFixture.new()
	transport.experiments = [_script_assignment("https://evil.example/v1/config-files/dda.js")]
	var client := _make_client({
		"transport": transport,
		"preload_config_files": "all",
		"script_runtime": UnavailableRuntime.new(),
	})
	if client == null:
		_check(false, "cross origin fixture configured")
		return
	await client.refresh(true)
	for request: Dictionary in transport.requests:
		_check(
			not String(request.get("url", "")).begins_with("https://evil.example"),
			"a script URL on another origin never reaches the transport"
		)
	_check(client.status == "degraded", "a refused script leaves the client degraded, not ready")
	# A config file name is a name, never a URL, so it cannot smuggle an origin.
	var by_name: Dictionary = await client.fetch_config_file("https://evil.example/x.json")
	_check(by_name.is_empty(), "a URL passed as a config file name is refused")
	_check(
		String(client.last_error) == "invalid_config_file_name",
		"config file names are validated as names"
	)
	client.free()


func _test_executor_typed_reads() -> void:
	var transport := TransportFixture.new()
	transport.experiments = [{
		"key": "level_dda",
		"experimentId": "dda-1",
		"variant": "treatment",
		"config": {
			"enabled": true,
			"bias": 2,
			"rate": 0.5,
			"pacing": "flat",
			"nested": {"depth": 3},
		},
		"script": null,
	}]
	var client := _make_client({"transport": transport})
	if client == null:
		_check(false, "executor fixture configured")
		return
	await client.refresh(true)
	var executor: Executor = client.executor("level_dda")
	_check(executor.is_ready(), "assigned key is ready")
	_check(executor.variant("control") == "treatment", "variant is read from the assignment")
	_check(executor.boolean("enabled", false), "boolean config value")
	_check(executor.integer("bias", 0) == 2, "integer config value")
	_check(is_equal_approx(executor.number("rate", 0.0), 0.5), "number config value")
	_check(executor.string("pacing", "") == "flat", "string config value")
	_check(executor.integer("nested.depth", 0) == 3, "dotted path reads nested config")
	_check(executor.integer("missing.path", 42) == 42, "missing path falls back to the default")
	var absent: Executor = client.executor("not_assigned")
	_check(not absent.is_ready(), "unassigned key is not ready")
	_check(absent.variant("control") == "control", "unassigned key returns the local default")
	_check(absent.integer("bias", 9) == 9, "unassigned key never invents a value")
	client.free()


func _test_script_runtime_fails_closed() -> void:
	var transport := TransportFixture.new()
	transport.experiments = [_script_assignment("%s/v1/config-files/dda.js" % BASE_URL)]
	var client := _make_client({
		"transport": transport,
		"preload_config_files": "all",
		"script_runtime": UnavailableRuntime.new(),
	})
	if client == null:
		_check(false, "fail-closed fixture configured")
		return
	await client.refresh(true)
	var executor: Executor = client.executor("level_dda")
	var decision: Dictionary = await executor.execute({"turn": 1})
	_check(decision.is_empty(), "no decision is invented when the runtime cannot prepare")
	_check(
		not client.assignment_script_ready(executor.assignment()),
		"script-backed assignment reports itself not ready"
	)
	# Config-only reads stay available even though the script cannot run.
	_check(executor.boolean("enabled", false), "config-only values survive a dead runtime")
	# A runtime that is simply absent behaves the same way.
	var bare := Runtime.new()
	_check(not bare.is_available(), "runtime without a native singleton is unavailable")
	_check(not bare.prepare("function execute(i){return i}"), "prepare fails closed")
	_check(bare.execute("function execute(i){return i}", {}).is_empty(), "execute fails closed")
	client.free()


# --- helpers -----------------------------------------------------------------


func _test_custom_event_quota() -> void:
	var transport := TransportFixture.new()
	var client := _make_client({"transport": transport})
	if client == null:
		_check(false, "quota fixture configured")
		return
	await client.refresh(true)
	var tracker: RefCounted = client.tracker

	# Standard semantic events are exempt.
	var standard_refused := 0
	for index: int in range(1200):
		if not tracker.track("level_end", {"level": index}):
			standard_refused += 1
	_check(standard_refused == 0, "standard events are never charged against the quota")

	# Per event type: 1,000 accepted, then refused.
	var accepted := 0
	for index: int in range(1001):
		if tracker.track("custom_probe", {"index": index}):
			accepted += 1
	_check(accepted == 1000, "a custom event type is capped at 1,000 per context")
	_check(not tracker.track("custom_probe", {}), "the refusal is reported to the caller")
	_check(tracker.track("custom_other", {}), "a different event type is unaffected")

	# Distinct event types: 100 accepted, then refused.
	var distinct := _make_client({"transport": TransportFixture.new()})
	await distinct.refresh(true)
	for index: int in range(100):
		distinct.tracker.track("type_%d" % index, {})
	_check(
		not distinct.tracker.track("type_overflow", {}),
		"a context is capped at 100 distinct custom event types"
	)
	_check(distinct.tracker.track("type_7", {}), "an already-seen type still fits")
	distinct.free()

	# Per context total: 5,000 across types.
	var total := _make_client({"transport": TransportFixture.new()})
	await total.refresh(true)
	for type_index: int in range(5):
		for index: int in range(1000):
			total.tracker.track("bulk_%d" % type_index, {})
	_check(not total.tracker.track("bulk_last", {}), "a context is capped at 5,000 custom events")
	_check(total.tracker.track("level_start", {}), "standard events still pass a full context")
	total.free()
	client.free()


func _test_downloaded_context_event_quota() -> void:
	var transport := TransportFixture.new()
	transport.event_quota = {
		"mode": "enforce",
		"policyVersion": 4,
		"ordinaryEventLimit": 2,
		"quotaDate": "2026-10-15",
		"resetAt": "2026-10-16T00:00:00.000Z",
		"exemptEventTypes": ["purchase", "ad_view"],
	}
	var client := _make_client({"transport": transport})
	if client == null:
		_check(false, "context quota fixture configured")
		return
	await client.refresh(true)
	_check(client.tracker.track_level_start(), "first ordinary event fits the downloaded context quota")
	_check(client.tracker.track_level_end(), "second ordinary event fits the downloaded context quota")
	_check(not client.tracker.track_event("overflow"), "ordinary event above the context quota is refused")
	_check(not client.tracker.track_event("overflow"), "later ordinary events stay refused")
	_check(client.tracker.track_purchase("sku", 1.0, "USD"), "purchase is exempt from the context quota")
	_check(client.tracker.track_ad_placement("gap_0123456789abcdef0123456789abcdef", 1.0), "ad_view is exempt from the context quota")
	var diagnostics: Array[Dictionary] = []
	for request: Dictionary in transport.requests:
		if String(request.get("url", "")).ends_with("/v1/diagnostics/sdk"):
			var body: Variant = JSON.parse_string(String(request.get("body", "")))
			if body is Dictionary:
				diagnostics.append(body)
	_check(diagnostics.size() == 1, "context quota emits one diagnostic")
	if diagnostics.size() == 1:
		_check(String(diagnostics[0].get("reasonCode", "")) == "context_event_quota_exceeded", "context quota diagnostic has a distinct reason code")
		_check(String(diagnostics[0].get("reasonDetail", "")).contains("limit=2;observed=3;policyVersion=4"), "context quota diagnostic includes policy details")
	client.free()


func _test_quota_buckets_follow_the_context() -> void:
	var transport := TransportFixture.new()
	var client := _make_client({"transport": transport})
	if client == null:
		_check(false, "quota bucket fixture configured")
		return
	var tracker: RefCounted = client.tracker

	# Charged before a context exists, so they land in the pending bucket.
	for index: int in range(600):
		tracker.track("early_probe", {"index": index})
	await client.refresh(true)
	# The pending usage moved with the events, so only 400 of this type remain.
	var after_context := 0
	for index: int in range(500):
		if tracker.track("early_probe", {"index": index}):
			after_context += 1
	_check(after_context == 400, "pending quota usage follows the events onto the context")

	# A new session uses a separate pending quota bucket.
	client.new_session()
	var fresh := 0
	for index: int in range(20):
		if tracker.track("session_probe", {"index": index}):
			fresh += 1
	_check(fresh == 20, "a new session starts from a clean pending bucket")
	client.free()


func _test_quota_survives_restart() -> void:
	var storage := MemoryStore.new()
	var first := _make_client({
		"storage": storage, "transport": RecoveryTransport.new(),
		"session_id": "quota-restart", "json_decoder": ImmediateDecoder.new(),
		"logger": null, "platform": "android",
	})
	first.set_process(false)
	for index: int in range(600):
		first.tracker.track("restart_probe", {"index": index})
	first.free()

	var restarted := _make_client({
		"storage": storage, "transport": RecoveryTransport.new(),
		"session_id": "quota-restart", "json_decoder": ImmediateDecoder.new(),
		"logger": null, "platform": "android",
	})
	restarted.set_process(false)
	var accepted := 0
	for index: int in range(500):
		if restarted.tracker.track("restart_probe", {"index": index + 600}):
			accepted += 1
	_check(accepted == 400, "restored custom events retain their pending quota usage")
	restarted.free()


func _test_quota_diagnostic_is_reported_once() -> void:
	var transport := TransportFixture.new()
	var client := _make_client({"transport": transport})
	if client == null:
		_check(false, "quota diagnostic fixture configured")
		return
	await client.refresh(true)
	for index: int in range(1005):
		client.tracker.track("diag_probe", {"index": index})
	for _frame: int in range(4):
		await process_frame
	var diagnostics := transport.bodies_for("/v1/diagnostics/sdk")
	_check(diagnostics.size() == 1, "repeated refusals report one diagnostic per scope")
	if diagnostics.is_empty():
		client.free()
		return
	var report: Dictionary = diagnostics[0]
	_check(String(report.get("stage", "")) == "event_guard", "diagnostic names the guard stage")
	_check(
		String(report.get("reasonCode", "")) == "custom_event_quota_exceeded",
		"diagnostic carries the quota reason code"
	)
	_check(String(report.get("status", "")) == "degraded", "diagnostic reports degraded, not failed")
	_check(
		String(report.get("reasonDetail", "")).contains("scope=context_event_type"),
		"diagnostic names the scope that was exceeded"
	)
	_check(String(report.get("contextId", "")) == "context-1", "diagnostic binds the live context")
	_check(String(report.get("platform", "")) == "ios", "diagnostic reports the platform")
	client.free()


func _test_milestone_deduplication() -> void:
	var transport := TransportFixture.new()
	var client := _make_client({
		"transport": transport,
		"user_created_at": "2026-01-01T00:00:00.000Z",
	})
	if client == null:
		_check(false, "milestone fixture configured")
		return
	await client.refresh(true)
	var tracker: RefCounted = client.tracker

	_check(
		tracker.track_milestone("new_user", "第一关", {
			"milestoneType": "ignored", "milestonePoint": "ignored",
		}),
		"a milestone is reported the first time"
	)
	_check(
		not tracker.track_milestone("new_user", "第一关"),
		"the same milestone is refused the second time"
	)
	_check(
		tracker.track_milestone("new_user", "第二关"),
		"a different milestone point still reports"
	)
	_check(
		tracker.track_milestone("retention", "第一关"),
		"a different milestone type still reports"
	)
	# Without both fields there is nothing to deduplicate on, so it passes through.
	_check(tracker.track("milestone", {"milestoneType": "new_user"}), "an incomplete milestone passes")
	_check(tracker.track("milestone", {"milestoneType": "new_user"}), "and is not deduplicated")

	# The SDK owns the elapsed time; a caller-supplied value is replaced.
	tracker.track("milestone", {
		"milestoneType": "spoof", "milestonePoint": "p", "elapsedSinceRegistrationMs": -5,
	})
	await tracker.flush()
	var milestones: Array = []
	for batch: Dictionary in transport.bodies_for("/v1/events/batch"):
		for event: Dictionary in batch.get("events", []):
			if String(event.get("eventType", "")) == "milestone":
				milestones.append(event)
	# 7 tracked, 1 refused as a duplicate.
	_check(milestones.size() == 6, "only the accepted milestones reach the wire")
	var first_payload: Dictionary = milestones[0].get("payload", {}) if not milestones.is_empty() else {}
	_check(first_payload.get("milestoneType") == "new_user", "track_milestone owns milestoneType")
	_check(first_payload.get("milestonePoint") == "第一关", "track_milestone owns milestonePoint")
	var spoofed: Dictionary = {}
	for event: Dictionary in milestones:
		if String(event.get("payload", {}).get("milestoneType", "")) == "spoof":
			spoofed = event
	_check(not spoofed.is_empty(), "the elapsed-time milestone was uploaded")
	if not spoofed.is_empty():
		var elapsed: Variant = spoofed.get("payload", {}).get("elapsedSinceRegistrationMs", null)
		_check(elapsed is int or elapsed is float, "elapsedSinceRegistrationMs is stamped by the SDK")
		_check(float(elapsed) > 0.0, "a caller-supplied elapsed value is replaced, not trusted")
	client.free()


func _test_milestone_survives_restart() -> void:
	var storage := MemoryStore.new()
	var transport := TransportFixture.new()
	var client := _make_client({"transport": transport, "storage": storage})
	if client == null:
		_check(false, "milestone persistence fixture configured")
		return
	await client.refresh(true)
	_check(
		client.tracker.track("milestone", {"milestoneType": "new_user", "milestonePoint": "第一关"}),
		"milestone reported before the restart"
	)
	client.free()

	# Same storage, new client: the milestone must not be reported again.
	var restarted := _make_client({"transport": TransportFixture.new(), "storage": storage})
	await restarted.refresh(true)
	_check(
		not restarted.tracker.track(
			"milestone", {"milestoneType": "new_user", "milestonePoint": "第一关"}
		),
		"a reached milestone survives a restart"
	)
	_check(
		restarted.tracker.track("milestone", {"milestoneType": "new_user", "milestonePoint": "第三关"}),
		"an unreached milestone is unaffected by the restored cache"
	)
	restarted.free()

	# A milestone reached before the context exists becomes durable once its
	# event binds, so it is not reported again after a restart either.
	var pending_storage := MemoryStore.new()
	var pending := _make_client({"transport": TransportFixture.new(), "storage": pending_storage})
	_check(
		pending.tracker.track("milestone", {"milestoneType": "early", "milestonePoint": "p"}),
		"a milestone before the context is reported"
	)
	_check(
		not pending.tracker.track("milestone", {"milestoneType": "early", "milestonePoint": "p"}),
		"and is deduplicated within the session"
	)
	await pending.refresh(true)
	pending.free()
	var after_bind := _make_client({
		"transport": TransportFixture.new(), "storage": pending_storage,
	})
	await after_bind.refresh(true)
	_check(
		not after_bind.tracker.track("milestone", {"milestoneType": "early", "milestonePoint": "p"}),
		"a milestone bound to a context becomes durable"
	)
	after_bind.free()

	# Retained unbound milestones stay deduplicated across sessions.
	var session_client := _make_client({"transport": TransportFixture.new()})
	_check(
		session_client.tracker.track("milestone", {"milestoneType": "loose", "milestonePoint": "p"}),
		"an unbound milestone is reported"
	)
	await session_client.new_session()
	_check(
		not session_client.tracker.track("milestone", {"milestoneType": "loose", "milestonePoint": "p"}),
		"a new session preserves dedupe for retained unbound milestones"
	)
	session_client.free()


func _test_attribution_upload_and_ack() -> void:
	var transport := TransportFixture.new()
	var storage := MemoryStore.new()
	var client := _make_client({"transport": transport, "storage": storage})
	if client == null:
		_check(false, "attribution fixture configured")
		return
	await client.refresh(true)

	var first: Dictionary = await client.set_attribution("adjust", {
		"network": "Google Ads", "campaign": "launch_cn",
	})
	_check(bool(first.get("ok", false)), "attribution upload succeeds")
	_check(int(first.get("accepted", 0)) == 1, "attribution reports the accepted count")
	var bodies := transport.bodies_for("/v1/attribution")
	_check(bodies.size() == 1, "one attribution request issued")
	if bodies.is_empty():
		client.free()
		return
	var body: Dictionary = bodies[0]
	for field: String in [
		"userId", "userCreatedAt", "sessionId", "contextId", "platform",
		"provider", "status", "attribution", "attributionHash",
	]:
		_check(body.has(field), "/v1/attribution carries %s" % field)
	_check(String(body.get("provider", "")) == "adjust", "provider is reported")
	_check(String(body.get("contextId", "")) == "context-1", "attribution binds the live context")
	_check(
		String(body.get("attributionHash", "")).begins_with("sha256:"),
		"attributionHash uses the protocol form"
	)

	# The same attribution is not uploaded twice.
	var repeat: Dictionary = await client.set_attribution("adjust", {
		"network": "Google Ads", "campaign": "launch_cn",
	})
	_check(bool(repeat.get("ok", false)), "a repeated attribution still reports success")
	_check(int(repeat.get("accepted", 0)) == 0, "a repeated attribution accepts nothing")
	_check(
		transport.bodies_for("/v1/attribution").size() == 1,
		"an unchanged attribution is not re-uploaded"
	)

	# A changed attribution is uploaded again.
	await client.set_attribution("adjust", {"network": "Google Ads", "campaign": "retarget_cn"})
	_check(
		transport.bodies_for("/v1/attribution").size() == 2,
		"a changed attribution is uploaded"
	)

	# A different provider is tracked separately.
	await client.set_attribution("appsflyer", {"network": "Google Ads", "campaign": "launch_cn"})
	_check(
		transport.bodies_for("/v1/attribution").size() == 3,
		"each provider keeps its own acknowledged hash"
	)
	client.free()

	# A failed upload is not acknowledged, so the next call retries it.
	var failing := TransportFixture.new()
	failing.attribution_ok = false
	var retry_client := _make_client({"transport": failing, "storage": MemoryStore.new()})
	await retry_client.refresh(true)
	var failed: Dictionary = await retry_client.set_attribution("adjust", {"network": "Organic"})
	_check(not bool(failed.get("ok", true)), "a failed attribution upload reports failure")
	failing.attribution_ok = true
	await retry_client.set_attribution("adjust", {"network": "Organic"})
	_check(
		failing.bodies_for("/v1/attribution").size() == 2,
		"a failed attribution is retried rather than acknowledged"
	)
	retry_client.free()


func _test_attribution_status_normalization() -> void:
	var transport := TransportFixture.new()
	var client := _make_client({"transport": transport})
	if client == null:
		_check(false, "attribution status fixture configured")
		return
	await client.refresh(true)
	# Adjust spells organic and unknown through several fields; they must not be
	# reported as real networks.
	await client.set_attribution("adjust", {"network": "Organic"})
	await client.set_attribution("adjust", {"network": "unattributed"})
	await client.set_attribution("adjust", {"trackerName": "Unknown"})
	await client.set_attribution("adjust", {"network": "Google Ads"})
	await client.set_attribution("other", {"network": "Organic"})
	var statuses: Array = []
	for body: Dictionary in transport.bodies_for("/v1/attribution"):
		statuses.append(String(body.get("status", "")))
	_check(statuses.size() == 5, "each distinct attribution is uploaded")
	if statuses.size() == 5:
		_check(statuses[0] == "organic", "an organic network reports organic")
		_check(statuses[1] == "unknown", "unattributed reports unknown")
		_check(statuses[2] == "unknown", "an unknown tracker name reports unknown")
		_check(statuses[3] == "attributed", "a real network reports attributed")
		_check(statuses[4] == "attributed", "only adjust gets the field-level folding")
	client.free()


func _recovery_client(storage: MemoryStore, transport: RecoveryTransport, session: String) -> Node:
	var client := _make_client({
		"storage": storage, "transport": transport, "session_id": session,
		"json_decoder": ImmediateDecoder.new(), "logger": null, "platform": "android",
	})
	client.set_process(false)
	return client


func _test_bound_events_bypass_unbound() -> void:
	var transport := RecoveryTransport.new()
	var client := _recovery_client(MemoryStore.new(), transport, "old")
	client.tracker.track_ad_placement("gap_0123456789abcdef0123456789abcdef", 0.1)
	await client.new_session("new")
	client.tracker.track_ad_placement("gap_0123456789abcdef0123456789abcdef", 0.2)
	await client.tracker.flush()
	var batches := transport.bodies_for("/v1/events/batch")
	_check(batches.size() == 1 and batches[0]["events"].size() == 1 \
		and batches[0]["events"][0]["sessionId"] == "new", "unbound older events do not block bound events")
	_check(client.tracker.pending_count() == 1, "bypassed unbound event remains pending")
	client._process(61.0)
	await client.tracker.flush()
	_check(client.tracker.pending_count() == 0, "bypassed event drains when its own context recovers")
	client.free()


func _test_config_recovery_with_unresolved_measurement() -> void:
	var storage := MemoryStore.new()
	var offline := RecoveryTransport.new()
	offline.config_ok = false
	var original := _recovery_client(storage, offline, "authorized")
	await original.start()
	original.tracker.track_ad_placement("gap_0123456789abcdef0123456789abcdef", 0.1)
	original.free()
	var transport := RecoveryTransport.new()
	var client := _make_client({
		"storage": storage, "transport": transport, "session_id": "pending-consent",
		"json_decoder": ImmediateDecoder.new(), "logger": null, "platform": "android",
		"measurement_allowed": false, "measurement_resolved": false,
	})
	client.set_process(false)
	await client.start()
	client._process(61.0)
	client._notification(Node.NOTIFICATION_APPLICATION_PAUSED)
	_check(client.set_measurement_allowed(true), "late measurement grant restores retained queue")
	client._process(61.0)
	await client.tracker.flush()
	var batches := transport.bodies_for("/v1/events/batch")
	_check(batches.size() == 1 and batches[0]["events"][0]["contextId"] == "context-authorized", "unresolved consent must not discard historical config ownership")
	client.free()


func _test_config_binding_storage_failure() -> void:
	var storage := FailingStore.new()
	var transport := RecoveryTransport.new()
	transport.config_ok = false
	var client := _recovery_client(storage, transport, "persist-old")
	await client.start()
	client.tracker.track_ad_placement("gap_0123456789abcdef0123456789abcdef", 0.1)
	storage.refuse_saves = true
	transport.events_ok = false
	transport.config_ok = true
	client._process(61.0)
	client.free()
	storage.refuse_saves = false
	var restarted := _recovery_client(storage, RecoveryTransport.new(), "persist-restart")
	_check(restarted.tracker.pending_count() == 1, "binding persistence failure fixture restores the original unbound event")
	await restarted.start()
	for index: int in range(3):
		restarted._process(61.0)
	await restarted.tracker.flush()
	_check(restarted.tracker.pending_count() == 0, "failed context-binding save retains replayable original config request")
	restarted.free()


func _test_config_backoff_bound() -> void:
	var transport := RecoveryTransport.new()
	transport.config_ok = false
	var client := _recovery_client(MemoryStore.new(), transport, "backoff")
	await client.start()
	for delay: float in [1.0, 2.0, 4.0, 8.0, 16.0, 32.0, 60.0, 60.0]:
		var before := transport.config_calls
		client._process(delay - 0.1)
		_check(transport.config_calls == before, "backoff does not retry before its deadline")
		client._process(0.11)
		_check(transport.config_calls == before + 1, "backoff retries at a bounded deadline")
	transport.config_ok = true
	client._process(60.0)
	_check(client.status == "ready", "backoff eventually recovers after repeated failures")
	_check(await client.start(), "start reports recovered readiness after a prior failed startup")
	client.free()


func _test_config_recovers_without_foreground() -> void:
	var transport := RecoveryTransport.new()
	var client := _recovery_client(MemoryStore.new(), transport, "first")
	await client.start()
	transport.config_ok = false
	_check(not await client.new_session("second"), "offline foreground reports the real config failure")
	client.tracker.track_ad_placement("gap_0123456789abcdef0123456789abcdef", 0.25)
	await client.tracker.track_session_end({}, false)
	var original: Array = client.tracker.pending_events_for_testing()
	client._process(0.1)
	_check(transport.config_calls == 2, "config recovery respects backoff")
	transport.config_ok = true
	client._process(61.0)
	await client.tracker.flush()
	var batches := transport.bodies_for("/v1/events/batch")
	_check(not batches.is_empty(), "network recovery uploads without another foreground")
	if not batches.is_empty():
		var events: Array = batches[0]["events"]
		for index: int in range(events.size()):
			var expected: Dictionary = original[index].duplicate(true)
			expected["contextId"] = "context-second"
			_check(events[index] == JSON.parse_string(Util.canonical_json(expected)), "recovery only binds context, preserving event identity and time")
	client._process(61.0)
	_check(client.tracker.pending_count() == 0 and batches.size() == 1, "successful recovery drains events once")
	client.free()


func _test_unbound_sessions_survive_restart() -> void:
	var storage := MemoryStore.new()
	var transport := RecoveryTransport.new()
	transport.config_ok = false
	var client := _recovery_client(storage, transport, "old")
	await client.start()
	client.tracker.track_ad_placement("gap_0123456789abcdef0123456789abcdef", 0.1)
	await client.tracker.track_session_end({}, false)
	var first: Array = client.tracker.pending_events_for_testing()
	await client.new_session("middle")
	client.tracker.track_ad_placement("gap_0123456789abcdef0123456789abcdef", 0.2)
	_check(client.tracker.pending_count() == 3, "second foreground retains prior unbound events")
	var old_requests := transport.bodies_for("/v1/config")
	client.free()
	var recovered := RecoveryTransport.new()
	var restarted := _recovery_client(storage, recovered, "current")
	_check(restarted.tracker.pending_count() == 3, "unbound revenue and session end survive restart")
	await restarted.start()
	for index: int in range(4):
		restarted._process(61.0)
	await restarted.tracker.flush()
	var sent: Array = []
	for batch: Dictionary in recovered.bodies_for("/v1/events/batch"):
		sent.append_array(batch["events"])
	_check(sent.size() == 3, "all retained sessions upload after restart")
	for original: Dictionary in first:
		var expected := original.duplicate(true)
		expected["contextId"] = "context-old"
		_check(sent.has(JSON.parse_string(Util.canonical_json(expected))), "restart preserves original event id, session and timestamps")
	for original: Dictionary in old_requests:
		_check(recovered.bodies_for("/v1/config").has(original), "original config request is replayed verbatim")
	_check(restarted.snapshot()["config"]["configVersion"] == "current", "past recovery cannot overwrite current assignments")
	restarted.free()


func _test_overlapping_config_sessions() -> void:
	var transport := RecoveryTransport.new()
	transport.hold_config = true
	var client := _recovery_client(MemoryStore.new(), transport, "old")
	client.start()
	client.tracker.track_ad_placement("gap_0123456789abcdef0123456789abcdef", 0.1)
	client.new_session("new")
	_check(client.tracker.current_session_id() == "new", "foreground switches session while old config is in flight")
	client.tracker.track_ad_placement("gap_0123456789abcdef0123456789abcdef", 0.2)
	transport.hold_config = false
	transport.released.emit()
	client._process(61.0)
	await client.tracker.flush()
	var sent: Array = []
	for batch: Dictionary in transport.bodies_for("/v1/events/batch"):
		sent.append_array(batch["events"])
	_check(sent.size() == 2, "overlapping session config responses retain both events")
	for event: Dictionary in sent:
		_check(event["contextId"] == "context-" + event["sessionId"], "overlapping config binds only its originating session")
	_check(client.snapshot().get("config", {}).get("configVersion", "") == "new", "overlapping response publishes only current config")
	client.free()


func _test_attribution_autonomous_retry() -> void:
	var transport := RecoveryTransport.new()
	var client := _recovery_client(MemoryStore.new(), transport, "attribution")
	await client.start()
	transport.attribution_ok = false
	var failed: Dictionary = await client.set_attribution("adjust", {"network": "paid"}, {
		"attributed_at": "2026-10-05T01:02:03.000Z",
	})
	_check(not failed.get("ok", true), "queued attribution returns actual network failure")
	var original: Dictionary = transport.bodies_for("/v1/attribution")[0]
	client._process(0.1)
	_check(transport.bodies_for("/v1/attribution").size() == 1, "attribution recovery respects backoff")
	transport.attribution_ok = true
	client._process(61.0)
	var bodies := transport.bodies_for("/v1/attribution")
	_check(bodies.size() == 2 and bodies.back() == original, "autonomous attribution retry preserves exact occurrence and identity")
	client._process(61.0)
	_check(transport.bodies_for("/v1/attribution").size() == 2, "acknowledged attribution is not retried again")
	client.free()


func _legacy_attribution_hash(payload: Dictionary, at: String = "") -> String:
	return Util.sha256_text(Util.canonical_json({
		"platform": "android", "provider": "adjust", "status": "attributed",
		"attribution": payload, "attributedAt": at,
	}))


func _test_legacy_attribution_ack() -> void:
	var storage := MemoryStore.new()
	var transport := RecoveryTransport.new()
	var client := _recovery_client(storage, transport, "legacy-ack")
	await client.start()
	var payload := {"network": "paid"}
	var legacy_hash := _legacy_attribution_hash(payload)
	var ack_key: String = "attribution_" + client._namespace
	storage.values[ack_key] = {"adjust": legacy_hash}
	var result: Dictionary = await client.set_attribution("adjust", payload)
	_check(result.get("ok", false) and result.get("accepted") == 0 and result.get("attributionHash") == legacy_hash,
			"legacy string ACK skips an unchanged default callback without a new occurrence")
	_check(transport.bodies_for("/v1/attribution").is_empty(), "legacy string ACK does not resend attribution")
	client.free()
	var recovered := RecoveryTransport.new()
	client = _recovery_client(storage, recovered, "legacy-ack-restart")
	await client.start()
	result = await client.set_attribution("adjust", payload)
	_check(result.get("accepted") == 0 and recovered.bodies_for("/v1/attribution").is_empty(),
			"legacy string ACK remains effective across restart")
	var explicit_at := "2026-02-01T00:00:00.000Z"
	result = await client.set_attribution("adjust", payload, {"attributed_at": explicit_at})
	_check(result.get("ok", false) and recovered.bodies_for("/v1/attribution").size() == 1,
			"legacy string ACK does not suppress an explicit new observation time")
	storage.values[ack_key] = {"adjust": legacy_hash}
	explicit_at = "2026-03-01T00:00:00.000Z"
	var explicit_hash := _legacy_attribution_hash(payload, explicit_at)
	result = await client.set_attribution("adjust", payload, {"attributed_at": explicit_at, "attribution_hash": explicit_hash})
	_check(result.get("ok", false) and result.get("attributionHash") == explicit_hash \
			and recovered.bodies_for("/v1/attribution").size() == 2,
			"explicit valid timestamp and hash retain their wire behavior with a legacy ACK")
	storage.values[ack_key] = {"adjust": legacy_hash}
	result = await client.set_attribution("adjust", {"network": "changed"})
	_check(result.get("ok", false) and recovered.bodies_for("/v1/attribution").size() == 3,
			"legacy string ACK does not suppress changed attribution content")
	client.free()


func _test_legacy_attribution_ack_cleanup(callback_first: bool) -> void:
	var storage := RemovalFailureStore.new()
	var offline := RecoveryTransport.new()
	var old := _recovery_client(storage, offline, "legacy-acked-pending")
	await old.start()
	offline.attribution_ok = false
	var payload := {"network": "paid"}
	await old.set_attribution("adjust", payload, {"attributed_at": "2026-01-01T00:00:00.000Z"})
	var pending_key: String = "pending_attribution_" + old._namespace
	var body: Dictionary = storage.values[pending_key]["adjust"]
	body["attributionHash"] = _legacy_attribution_hash(payload)
	var original := body.duplicate(true)
	storage.values["attribution_" + old._namespace] = {"adjust": body.attributionHash}
	old.free()
	storage.failing_prefix = "pending_attribution_"
	storage.failures_remaining = 1
	var recovered := RecoveryTransport.new()
	var client := _recovery_client(storage, recovered, "legacy-acked-pending-restart")
	if callback_first:
		var result: Dictionary = await client.set_attribution("adjust", payload)
		_check(result.get("ok", false) and result.get("accepted") == 0,
				"acknowledged legacy callback reports success even when pending cleanup is deferred")
	await client.start()
	if not callback_first: client._process(61.0)
	_check(recovered.bodies_for("/v1/attribution").is_empty(), "acknowledged legacy pending is never resent")
	_check(storage.values.get(pending_key, {}).get("adjust") == original,
			"failed legacy cleanup preserves the original hash, observation, session and context")
	client.free()
	var restarted_transport := RecoveryTransport.new()
	client = _recovery_client(storage, restarted_transport, "legacy-acked-pending-second-restart")
	await client.start()
	client._process(61.0)
	_check(restarted_transport.bodies_for("/v1/attribution").is_empty() and not storage.values.has(pending_key),
			"restart finishes legacy ACK cleanup without retransmission")
	client.free()


func _test_legacy_default_observation_time(callback_first: bool) -> void:
	var storage := MemoryStore.new()
	var offline := RecoveryTransport.new()
	var old := _recovery_client(storage, offline, "before-upgrade")
	await old.start()
	offline.attribution_ok = false
	var payload := {"network":"paid"}
	await old.set_attribution("adjust", payload, {"attributed_at":"2026-01-01T00:00:00.000Z"})
	var key: String = "pending_attribution_" + old._namespace
	var body: Dictionary = storage.values[key]["adjust"]
	# Simulate the pre-fix queue: observation timestamp in the body, none in its digest.
	body["attributionHash"] = Util.sha256_text(Util.canonical_json({
		"platform":body.platform, "provider":"adjust", "status":body.status, "attribution":payload, "attributedAt":"",
	}))
	old.free()
	var recovered := RecoveryTransport.new()
	var client := _recovery_client(storage, recovered, "after-upgrade")
	if callback_first: await client.set_attribution("adjust", payload)
	await client.start()
	client._process(61.0)
	var bodies := recovered.bodies_for("/v1/attribution")
	_check(bodies.size() == 1 and bodies[0].attributedAt == "2026-01-01T00:00:00.000Z" and bodies[0].sessionId == body.sessionId and bodies[0].contextId == body.contextId,
			"repair legacy digest without retiming original observation")
	var result: Dictionary = await client.set_attribution("adjust", payload)
	_check(result.get("accepted") == 0 and recovered.bodies_for("/v1/attribution").size() == 1,
			"replay of the same content reuses its recovered timestamp and server ACK")
	client.free()


func _test_attribution_ack_cleanup_survives_restart() -> void:
	var storage := RemovalFailureStore.new()
	var transport := RecoveryTransport.new()
	var client := _recovery_client(storage, transport, "ack-cleanup")
	await client.start()
	storage.failing_prefix = "pending_attribution_"
	storage.failures_remaining = 1
	var result: Dictionary = await client.set_attribution("adjust", {"network": "paid"})
	var pending_key: String = "pending_attribution_" + String(client._namespace)
	_check(bool(result.get("ok", false)), "a durable server acknowledgement remains successful when local cleanup is deferred")
	_check(storage.values.has(pending_key), "failed pending cleanup leaves the acknowledged envelope recoverable")
	_check(transport.bodies_for("/v1/attribution").size() == 1, "the acknowledged attribution is sent once before restart")
	client.free()

	var recovered := RecoveryTransport.new()
	var restarted := _recovery_client(storage, recovered, "ack-cleanup-restart")
	await restarted.start()
	restarted._process(61.0)
	_check(recovered.bodies_for("/v1/attribution").is_empty(), "restart reconciles an acknowledged pending envelope without retransmission")
	_check(not storage.values.has(pending_key), "restart removes the stale acknowledged pending envelope")
	restarted.free()


func _test_attribution_consent_and_restart() -> void:
	var storage := MemoryStore.new()
	var transport := RecoveryTransport.new()
	var client := _recovery_client(storage, transport, "original")
	await client.start()
	transport.attribution_ok = false
	await client.set_attribution("adjust", {"network": "paid"})
	var original: Dictionary = transport.bodies_for("/v1/attribution")[0]
	client.free()
	var recovered := RecoveryTransport.new()
	var restarted := _make_client({
		"storage": storage, "transport": recovered, "session_id": "restart",
		"json_decoder": ImmediateDecoder.new(), "logger": null, "platform": "android",
		"attribution_allowed": false,
	})
	restarted.set_process(false)
	await restarted.start()
	restarted._process(61.0)
	_check(recovered.bodies_for("/v1/attribution").is_empty(), "configured attribution pause prevents restored uploads")
	if not restarted.has_method("set_attribution_allowed"):
		_check(false, "attribution pause and revoke API exists")
		restarted.free()
		return
	var blocked: Dictionary = await restarted.set_attribution("adjust", {"network": "unauthorized"})
	_check(not blocked.get("ok", true), "pause refuses new attribution collection")
	restarted.set_attribution_allowed(true)
	restarted._process(61.0)
	_check(recovered.bodies_for("/v1/attribution") == [original], "resume recovers durable authorized attribution with original identity")
	recovered.attribution_ok = false
	await restarted.set_attribution("adjust", {"network": "revoke-me"})
	restarted.set_attribution_allowed(false, true)
	recovered.attribution_ok = true
	restarted.set_attribution_allowed(true)
	restarted._process(61.0)
	_check(recovered.bodies_for("/v1/attribution").size() == 2, "explicit denial discards pending data before regrant")
	_check(restarted.tracker.track("level_start", {}), "advertising consent changes leave basic events enabled")
	restarted.free()


func _test_attribution_newer_value_race() -> void:
	var transport := RecoveryTransport.new()
	var client := _recovery_client(MemoryStore.new(), transport, "race")
	await client.start()
	transport.hold_attribution = true
	client.set_attribution("adjust", {"network": "old"})
	var queued: Dictionary = await client.set_attribution("adjust", {"network": "new"})
	_check(not queued.get("ok", true), "new value queued behind inflight request is not claimed accepted")
	transport.hold_attribution = false
	transport.released.emit()
	client._process(61.0)
	var bodies := transport.bodies_for("/v1/attribution")
	_check(bodies.size() == 2, "stale attribution acknowledgement cannot clear newer pending value")
	if bodies.size() == 2:
		_check(bodies[0]["attribution"]["network"] == "old" and bodies[1]["attribution"]["network"] == "new", "provider values upload in occurrence order")
	client._process(61.0)
	_check(transport.bodies_for("/v1/attribution").size() == 2, "latest value acknowledged exactly once")
	client.free()


func _test_attribution_pause_inflight() -> void:
	var transport := RecoveryTransport.new()
	var client := _recovery_client(MemoryStore.new(), transport, "pause")
	await client.start()
	transport.hold_attribution = true
	client.set_attribution("adjust", {"network": "authorized"})
	client.set_attribution_allowed(false)
	transport.hold_attribution = false
	transport.released.emit()
	client._process(61.0)
	_check(transport.bodies_for("/v1/attribution").size() == 1, "paused in-flight completion cannot trigger a retry")
	client.set_attribution_allowed(true)
	client._process(61.0)
	var bodies := transport.bodies_for("/v1/attribution")
	_check(bodies.size() == 2 and bodies[0] == bodies[1], "pause retains the original authorized body across an in-flight completion")
	client.free()


func _test_attribution_revoke_inflight() -> void:
	var transport := RecoveryTransport.new()
	var client := _recovery_client(MemoryStore.new(), transport, "revoke")
	await client.start()
	if not client.has_method("set_attribution_allowed"):
		client.free()
		return
	transport.hold_attribution = true
	client.set_attribution("adjust", {"network": "old"})
	client.set_attribution_allowed(false, true)
	client.set_attribution_allowed(true)
	var newer: Dictionary = await client.set_attribution("adjust", {"network": "new"})
	_check(not newer.get("ok", true), "regrant waits for prior provider request to settle")
	transport.hold_attribution = false
	transport.released.emit()
	client._process(61.0)
	var bodies := transport.bodies_for("/v1/attribution")
	_check(bodies.size() == 2 and bodies.back()["attribution"]["network"] == "new", "pre-denial response cannot erase regranted attribution")
	client.free()


func _test_malformed_identifier_responses() -> void:
	var transport := TransportFixture.new()
	var client := _make_client({"transport": transport, "platform": "android", "logger": null, "json_decoder": ImmediateDecoder.new()})
	await client.refresh(true)
	for malformed: Dictionary in [
		{"ok": "false", "accepted": 1}, {"ok": true, "accepted": "1"},
		{"ok": true, "accepted": -1}, {"ok": true, "accepted": 1.5},
		{"ok": true, "accepted": 2}, {"ok": false, "accepted": 0}, {},
	]:
		transport.identifier_response = malformed
		var result: Dictionary = await client.set_adjust_adid("adid-1")
		_check(result.get("ok") == false and result.get("accepted") == 0 and result.get("error") == "invalid_context_identifier_response", "malformed identifier response returns a structured failure: " + JSON.stringify(malformed))
		_check(client.last_error == "invalid_context_identifier_response", "malformed identifier failure sets the public error")
	transport.identifier_response = {"ok": true, "accepted": 0}
	var duplicate: Dictionary = await client.set_adjust_adid("adid-1")
	_check(duplicate.get("ok") == true and duplicate.get("accepted") == 0, "valid identifier duplicate acknowledgement succeeds")
	client.free()


func _test_oaid_caid_identifiers() -> void:
	var transport := TransportFixture.new()
	var client := _make_client({"transport": transport})
	await client.refresh(true)
	await client.set_oaid("oaid-device", "2026-10-26T00:00:00.000Z")
	await client.set_oaid("00000000000000000000000000000000")
	var caids := [{"caid": "CAID/Current", "version": "20260002"}, {"caid": "caid-previous", "version": "20260001"}]
	await client.set_caid(caids)
	await client.set_caid(null)
	await client.set_caid([])
	var bodies := transport.bodies_for("/v1/context-identifiers")
	_check(bodies.size() == 5, "OAID and CAID use the existing mapping endpoint")
	if bodies.size() == 5:
		_check(bodies[0]["identifierType"] == "oaid" and bodies[0]["identifierValue"] == "oaid-device", "OAID remains a scalar identifier")
		_check(bodies[0]["identifierHash"] == "sha256:fc3d2407e71b11411eaf40d5af3718fdd28280dc6b399de879311d0688fa0d6c", "OAID hash matches the server")
		_check(bodies[1]["identifierValue"] == null, "zero OAID clears mapping")
		_check(bodies[2]["identifierValue"] is String and JSON.parse_string(bodies[2]["identifierValue"]) == caids, "SDK serializes the complete CAID versions without modifying values")
		_check(bodies[2]["identifierHash"] == "sha256:ab73a93a173fae112de0e0c8efcb61f81e9328a0f55b0627811c9e206c12232b", "CAID serialized-string hash matches the server")
		_check(bodies[3]["identifierValue"] == null and bodies[4]["identifierValue"] == null, "null and empty CAID lists clear mapping")
	for bad: Variant in ["already-stringified", [{"caid": "x"}], [{"caid": "", "version": "v"}], [{"caid": "a", "version": "v"}, {"caid": "b", "version": "v"}], [{"caid": "x".repeat(600), "version": "v"}]]:
		var result: Dictionary = await client.set_caid(bad)
		_check(result.get("error") == "invalid_caid" and client.last_error == "invalid_caid", "invalid CAID input returns a local error")
	_check(transport.bodies_for("/v1/context-identifiers").size() == 5, "invalid CAID input never reaches HTTP")
	client.free()


func _test_context_identifiers() -> void:
	var transport := TransportFixture.new()
	var client := _make_client({"transport": transport})
	if client == null:
		_check(false, "identifier fixture configured")
		return

	# Without a context there is nothing to map the identifier onto.
	var early: Dictionary = await client.set_adjust_adid("adid-1")
	_check(not bool(early.get("ok", true)), "an identifier before the context is refused")
	_check(
		String(early.get("error", "")) == "context_not_ready",
		"the refusal names the missing context"
	)

	await client.refresh(true)
	var result: Dictionary = await client.set_adjust_adid("adid-1")
	_check(bool(result.get("ok", false)), "adjust adid is uploaded")
	await client.set_firebase_app_instance_id("fid-1")
	await client.set_google_advertising_id("11111111-2222-3333-4444-555555555555")
	await client.set_idfa("00000000-0000-0000-0000-000000000000")
	await client.set_google_advertising_id(null)

	var bodies := transport.bodies_for("/v1/context-identifiers")
	_check(bodies.size() == 5, "each identifier is reported separately")
	if bodies.size() < 5:
		client.free()
		return
	for field: String in [
		"userId", "sessionId", "contextId", "platform",
		"identifierType", "identifierValue", "observedAt", "identifierHash",
	]:
		_check(bodies[0].has(field), "/v1/context-identifiers carries %s" % field)
	var types: Array = []
	for body: Dictionary in bodies:
		types.append(String(body.get("identifierType", "")))
	_check(
		types == ["adjust_adid", "firebase_app_instance_id", "gaid", "idfa", "gaid"],
		"identifier types match the protocol enum"
	)
	_check(
		String(bodies[0].get("identifierHash", "")).begins_with("sha256:"),
		"identifierHash uses the protocol form"
	)
	_check(bodies[3].get("identifierValue", "") == null, "a zeroed IDFA is reported as cleared")
	_check(bodies[4].get("identifierValue", "") == null, "a null identifier clears the mapping")
	_check(
		String(bodies[2].get("identifierValue", "")) == "11111111-2222-3333-4444-555555555555",
		"a real advertising id is reported verbatim"
	)
	client.free()


## Matches the iOS SDK, which reports IDFV once after the startup config fetch.
## Godot surfaces the same value through OS.get_unique_id() on iOS.
func _test_automatic_idfv() -> void:
	# The test host is macOS, so start() cannot exercise the real iOS path. Drive
	# the reporter directly with platform=ios to cover the decisions it makes.
	var transport := TransportFixture.new()
	var client := _make_client({"transport": transport, "platform": "ios"})
	if client == null:
		_check(false, "idfv fixture configured")
		return
	await client.refresh(true)
	await client._report_identifier_for_vendor()
	var bodies := transport.bodies_for("/v1/context-identifiers")
	_check(bodies.size() == 1, "idfv is reported once after startup")
	if not bodies.is_empty():
		_check(
			String(bodies[0].get("identifierType", "")) == "idfv",
			"the automatic report uses the idfv identifier type"
		)
		_check(
			String(bodies[0].get("contextId", "")) == "context-1",
			"the automatic report binds the live context"
		)
	# Once per startup, never on every call.
	await client._report_identifier_for_vendor()
	_check(
		transport.bodies_for("/v1/context-identifiers").size() == 1,
		"idfv is not reported again within the same startup"
	)
	client.free()

	# Android and desktop have no vendor identifier to report.
	var android_transport := TransportFixture.new()
	var android := _make_client({"transport": android_transport, "platform": "android"})
	await android.refresh(true)
	await android._report_identifier_for_vendor()
	_check(
		android_transport.bodies_for("/v1/context-identifiers").is_empty(),
		"idfv is never reported off iOS"
	)
	android.free()

	# IDFV needs no ATT authorization, measurement consent governs events here,
	# and the manual identifier setters do not consult it either, so neither does
	# this. The iOS SDK reports it unconditionally as well.
	var denied_transport := TransportFixture.new()
	var denied := _make_client({
		"transport": denied_transport,
		"platform": "ios",
		"measurement_allowed": false,
		"measurement_resolved": true,
	})
	await denied.refresh(true)
	await denied._report_identifier_for_vendor()
	_check(
		denied_transport.bodies_for("/v1/context-identifiers").size() == 1,
		"idfv does not depend on measurement consent"
	)
	denied.free()


func _test_automatic_idfv_after_context_recovery() -> void:
	for has_cache: bool in [false, true]:
		var storage := MemoryStore.new()
		if has_cache:
			var previous := _make_client({
				"transport": RecoveryTransport.new(), "storage": storage, "platform": "ios",
				"session_id": "idfv-previous", "json_decoder": ImmediateDecoder.new(), "logger": null,
			})
			previous.set_process(false)
			await previous.start()
			previous.free()
		var transport := RecoveryTransport.new()
		transport.config_ok = false
		var client := _make_client({
			"transport": transport, "storage": storage, "platform": "ios",
			"session_id": "idfv-offline", "json_decoder": ImmediateDecoder.new(), "logger": null,
			"measurement_allowed": false, "measurement_resolved": true,
		})
		client.set_process(false)
		await client.start()
		_check(transport.bodies_for("/v1/context-identifiers").is_empty() and not client._reported_idfv,
			"offline startup defers IDFV without using cached context: cached=%s" % has_cache)
		await client.new_session("idfv-current")
		transport.config_ok = true
		await client._fetch_pending_config("idfv-offline")
		_check(transport.bodies_for("/v1/context-identifiers").is_empty() and not client._reported_idfv,
			"historical config recovery cannot trigger automatic IDFV")
		client._tick_pending_requests(60.0)
		var bodies: Array = transport.bodies_for("/v1/context-identifiers")
		_check(bodies.size() == 1 and client._reported_idfv,
			"first recovered current context automatically reports the deferred IDFV: cached=%s" % has_cache)
		if bodies.size() == 1:
			_check(bodies[0]["identifierType"] == "idfv" and bodies[0]["sessionId"] == "idfv-current" \
				and bodies[0]["contextId"] == "context-idfv-current", "recovered IDFV has matching current-session ownership")
		await client.refresh(true)
		await client.new_session("idfv-later")
		_check(transport.bodies_for("/v1/context-identifiers").size() == 1,
			"later refreshes and sessions preserve once-per-startup automatic IDFV")
		client.free()


## The automatic report is fire-and-forget from start(). It must not write to
## last_error, which belongs to whatever the caller was doing: a host reads
## status and last_error together right after start() to explain a degraded
## startup, and an IDFV result would replace that reason with its own.
func _test_idfv_does_not_steal_last_error() -> void:
	# A storage that refuses to persist leaves start() degraded with a reason.
	var failing := FailingStore.new()
	var transport := TransportFixture.new()
	transport.identifiers_ok = false
	var client := _make_client({
		"transport": transport, "platform": "ios", "storage": failing,
	})
	if client == null:
		_check(false, "last_error fixture configured")
		return
	failing.refuse_saves = true
	await client.start()
	# The report is detached, so let it finish before reading last_error; the
	# point is that it never writes there, not that it loses a race.
	for _frame: int in range(4):
		await process_frame
	_check(client.status == "degraded", "a snapshot persistence failure is degraded")
	_check(
		String(client.last_error) == "snapshot_persistence_failed",
		"a failed idfv report does not replace the startup failure reason"
	)
	client.free()

	# The success path is the quieter half: it would clear last_error outright.
	var ok_storage := FailingStore.new()
	var ok_transport := TransportFixture.new()
	var succeeding := _make_client({
		"transport": ok_transport, "platform": "ios", "storage": ok_storage,
	})
	ok_storage.refuse_saves = true
	await succeeding.start()
	for _frame: int in range(4):
		await process_frame
	_check(
		String(succeeding.last_error) == "snapshot_persistence_failed",
		"a successful idfv report does not clear the startup failure reason"
	)
	# The manual setters still own last_error.
	var manual: Dictionary = await succeeding.set_adjust_adid("adid-1")
	_check(bool(manual.get("ok", false)), "a manual identifier call still succeeds")
	_check(String(succeeding.last_error) == "", "a manual identifier call still clears last_error")
	succeeding.free()


## Godot redirects stdio on iOS, so print() never reaches the console there. The
## signal and the injectable sink are the only ways an iOS host sees anything,
## and a failed event upload has to be as observable as a failed config fetch.
func _test_observability() -> void:
	var transport := TransportFixture.new()
	transport.experiments = [{
		"key": "level_dda", "experimentId": "dda-1", "variant": "treatment",
		"config": {"enabled": true}, "script": null,
	}]
	var lines: Array[String] = []
	var signalled: Array[String] = []
	var client := _make_client({
		"transport": transport,
		"logger": func(message: String) -> void: lines.append(message),
	})
	if client == null:
		_check(false, "observability fixture configured")
		return
	# configure() already logged, and the signal can only be connected afterwards,
	# so compare from here on.
	var before_connect := lines.size()
	client.sdk_log.connect(func(message: String) -> void: signalled.append(message))
	var failures: Array[String] = []
	client.request_failed.connect(func(code: String) -> void: failures.append(code))

	await client.refresh(true)
	_check(not lines.is_empty(), "the injected logger receives SDK lines")
	_check(
		lines.all(func(line: String) -> bool: return line.begins_with("[GameAlgoSDK] ")),
		"every line carries the SDK prefix"
	)
	_check(
		lines.any(func(line: String) -> bool: return line.contains("config fetched")),
		"a successful config fetch is logged"
	)
	_check(
		lines.any(func(line: String) -> bool: return line.contains("assignment:")),
		"assignments are logged"
	)

	# The signal must carry everything the sink does, because on iOS it is the
	# only one that works.
	_check(
		signalled.size() == lines.size() - before_connect and not signalled.is_empty(),
		"sdk_log mirrors the injected logger"
	)

	# A failed event upload emits request_failed, like a failed config fetch.
	transport.events_ok = false
	client.tracker.track("level_end", {"level": 1})
	await client.tracker.flush()
	_check(
		failures.has("http_503"),
		"a failed event upload emits request_failed"
	)
	_check(
		lines.any(func(line: String) -> bool: return line.contains("event upload failed")),
		"a failed event upload is logged"
	)
	_check(
		lines.any(func(line: String) -> bool: return line.contains("flush failed")),
		"the held queue depth is logged on a failed flush"
	)
	client.free()

	# logger = null silences the sink but never the signal.
	var quiet_transport := TransportFixture.new()
	var quiet_signals: Array[String] = []
	var quiet := _make_client({"transport": quiet_transport, "logger": null})
	quiet.sdk_log.connect(func(message: String) -> void: quiet_signals.append(message))
	await quiet.refresh(true)
	_check(not quiet_signals.is_empty(), "sdk_log still fires with the logger disabled")
	quiet.free()

	_check(
		not _configure_result({"logger": "not a callable"})["ok"],
		"a non-callable logger is rejected"
	)


func _test_session_state_and_exit_page() -> void:
	var transport := TransportFixture.new()
	var client := _make_client({"transport": transport})
	if client == null:
		_check(false, "session state fixture configures")
		return
	await client.refresh(true)
	client.tracker.set_page("home", "lobby")
	client.tracker.set_page("home", "onboarding")
	client.tracker.set_page("battle", "gameplay")
	client.tracker.set_page("ad_revive", "monetization")
	client.tracker.set_session_state({
		"gold": 420,
		"is_vip": true,
		"nested": {"bad": 1},
		"1invalid": "no",
	})
	_check(client.tracker.track_level_start({"level_attempt_id": "a1"}), "session state level_start")
	_check(client.tracker.track_level_end({"level_attempt_id": "a1", "result": "win"}), "session state level_end win")
	_check(client.tracker.track_ad_placement("gap_0123456789abcdef0123456789abcdef", 0.1, "admob"), "session state ad_view")
	_check(client.tracker.track_purchase("sku1", 6.0, "CNY"), "session state purchase")
	await client.tracker.track_session_end({}, true)
	var batches := transport.bodies_for("/v1/events/batch")
	var found_end: Dictionary = {}
	for batch: Dictionary in batches:
		for ev: Dictionary in batch.get("events", []):
			if String(ev.get("eventType", "")) == "session_end":
				found_end = ev
	_check(not found_end.is_empty(), "Godot session_end emitted with session state")
	if not found_end.is_empty():
		var p: Dictionary = found_end.get("payload", {})
		_check(p.get("currentPage", "") == "ad_revive", "Godot session_end carries currentPage")
		_check(p.get("previousPage", "") == "battle", "Godot session_end carries previousPage")
		_check(p.get("playerPhase", "") == "monetization", "Godot session_end carries playerPhase")
		_check(p.get("pageTrail", []) == ["home", "battle", "ad_revive"], "Godot session_end deduplicates pageTrail")
		_check(int(p.get("snapshotSeq", 0)) == 1, "Godot first session_end snapshotSeq is 1")
		_check(int(p.get("sessionSeq", 0)) == 1, "Godot first session_end sessionSeq is 1")
		var custom: Dictionary = p.get("customState", {})
		_check(custom.size() == 2 and int(custom.get("gold", 0)) == 420 and custom.get("is_vip") == true,
			"Godot customState filters invalid keys/values")
		var counters: Dictionary = p.get("sessionCounters", {})
		_check(int(counters.get("levelsStarted", 0)) == 1 and int(counters.get("levelsCompleted", 0)) == 1 \
				and int(counters.get("adsViewed", 0)) == 1 and int(counters.get("purchases", 0)) == 1,
			"Godot sessionCounters auto-aggregate standard events")
	client.tracker.clear_session_state()
	client.tracker.new_session("next-session")
	await client.refresh(true)
	await client.tracker.track_session_end({}, true)
	var latest_batches := transport.bodies_for("/v1/events/batch")
	var latest_end: Dictionary = {}
	for batch: Dictionary in latest_batches:
		for ev: Dictionary in batch.get("events", []):
			if String(ev.get("eventType", "")) == "session_end" and String(ev.get("sessionId", "")) == "next-session":
				latest_end = ev
	var latest_payload: Dictionary = latest_end.get("payload", {})
	_check(not latest_payload.has("currentPage") and not latest_payload.has("sessionCounters") \
			and not latest_payload.has("customState") and not latest_payload.has("previousPage"),
		"Godot new_session resets page, previousPage, counters, and customState")
	_check(int(latest_payload.get("snapshotSeq", 0)) == 1 and int(latest_payload.get("sessionSeq", 0)) == 2,
		"Godot new_session resets snapshotSeq and increments sessionSeq")

	# Background idle rotation: short pause does not rotate; >= 30 min rotates and increments sessionSeq
	var before_idle_session: String = String(client.tracker.current_session_id())
	client._notification(Node.NOTIFICATION_APPLICATION_PAUSED)
	var paused_at: int = int(client._background_paused_ticks_ms)
	_check(not client._check_background_idle_rotation(paused_at + 5 * 60 * 1000),
		"Godot short background pause does not rotate session")
	_check(String(client.tracker.current_session_id()) == before_idle_session,
		"Godot sessionId stays unchanged after short pause")
	client._notification(Node.NOTIFICATION_APPLICATION_PAUSED)
	paused_at = int(client._background_paused_ticks_ms)
	_check(client._check_background_idle_rotation(paused_at + 30 * 60 * 1000),
		"Godot >= 30 min background pause triggers automatic session rotation")
	_check(String(client.tracker.current_session_id()) != before_idle_session,
		"Godot sessionId rotates after 30 min background idle")
	_check(int(client._session_seq) == 3,
		"Godot background idle rotation increments sessionSeq")
	for _i in 50:
		if not client._refreshing:
			break
		await process_frame
	client.free()


func _script_assignment(url: String) -> Dictionary:
	return {
		"key": "level_dda",
		"experimentId": "dda-1",
		"variant": "treatment",
		"config": {"enabled": true},
		"script": {
			"versionId": "v1",
			"name": "dda.js",
			"url": url,
			"hash": "sha256:" + "0".repeat(64),
		},
	}


func _default_options() -> Dictionary:
	return {
		"game_key": GAME_KEY,
		"base_url": BASE_URL,
		"platform": "ios",
		"experiment_integration_version": 7,
		"storage": MemoryStore.new(),
		"measurement_allowed": true,
		"measurement_resolved": true,
		"preload_config_files": [],
	}


func _configure_result(overrides: Dictionary) -> Dictionary:
	var client: Node = Client.new()
	root.add_child(client)
	var options := _default_options()
	options.merge(overrides, true)
	var ok: Variant = client.configure(options)
	var error := String(client.last_error)
	client.free()
	return {"ok": ok is bool and bool(ok), "error": error}


func _make_client(overrides: Dictionary) -> Node:
	var client: Node = Client.new()
	root.add_child(client)
	var options := _default_options()
	options.merge(overrides, true)
	if not client.configure(options):
		push_error("configure failed: " + String(client.last_error))
		client.free()
		return null
	return client


func _check(condition: bool, label: String) -> void:
	if condition:
		_passed += 1
		return
	_failed += 1
	push_error("FAILED: " + label)
	print("FAILED: %s" % label)
