extends RefCounted
## Optional main-thread collector. No dependency on the GameAlgo client, storage or transport.

const BOUNDS := [1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,25,34,50,75,100,150,250,500,1000,2000,5000,INF]
var _o: Dictionary
var _sampled := false
var _faults_sampled := false
var _mixed_scenes := false
var _breadcrumbs: Array[String] = []
var _fault_minute := -1
var _minute_faults := 0
var _render_faults := 0
var _losses := 0
var _restores := 0
var _disposed := false
var _exhausted := false
var _ready_marked := false
var _draining := false
var _pause_limit_reached := false
var _scene := "unknown"
var _started_at := 0.0
var _previous: Variant = null
var _bins := PackedInt64Array()
var _queue: Array[Dictionary] = []
var _pauses: Dictionary = {}
var _faults: Dictionary = {}
var _fault_order: Array[String] = []
var _loadings: Dictionary = {}
var _sequence := 0
var _windows := 0
var _fault_events := 0
var _loading_events := 0
var _pause_epoch := 0
var _count := 0
var _total_ms := 0.0
var _max_ms := 0.0
var _over50 := 0
var _over100 := 0
var _over250 := 0
var _gaps := 0
var _invalid := 0
var _errors := 0
var _suppressed := 0
static var _redactors: Array[RegEx] = []

func _init(options: Dictionary = {}) -> void:
	_o = options.duplicate()
	_bins.resize(32)
	_bins.fill(0)
	if options.is_empty(): return
	for key in ["sessionId", "monitoringId", "buildId"]:
		if not _o.get(key) is String or String(_o[key]).strip_edges().is_empty() or String(_o[key]).length() > 128:
			push_error("Performance IDs must contain 1–128 characters")
			return
	_o.sampleRate = _bound(float(_o.get("sampleRate", 0.1)), 0, 0, 1)
	_o.faultSampleRate = _bound(float(_o.get("faultSampleRate",1)),0,0,1)
	_o.targetFps = _bound(float(_o.get("targetFps", 0)), 0, 0, 1000)
	_o.firstWindowMs = _bound(float(_o.get("firstWindowMs", 300000)), 300000, 1, 300000)
	_o.windowMs = _bound(float(_o.get("windowMs", 300000)), 300000, 1, 300000)
	_o.maxWindows = int(_bound(float(_o.get("maxWindows", 1)), 1, 1, 20))
	_o.maxFaults = int(_bound(float(_o.get("maxFaults", 20)), 20, 0, 20))
	_o.maxLoadings = int(_bound(float(_o.get("maxLoadings", 4)), 4, 0, 4))
	_scene = String(_o.get("scene", "unknown")).left(64)
	_started_at = _now()
	_sampled = _o.get("enabled", false) == true and float(fnv_hash(str(_o.get("sampleKey", _o.sessionId)))) / 4294967296.0 < _o.sampleRate
	_faults_sampled = _o.get("enabled",false) == true and float(fnv_hash(str(_o.get("sampleKey",_o.sessionId)))) / 4294967296.0 < _o.faultSampleRate
	if _sampled:
		_emit("_sdk_perf_environment", {"platform":"godot", "long_tasks_supported":false})

func _now() -> float:
	var clock: Variant = _o.get("now")
	return float(clock.call()) if clock is Callable else Time.get_ticks_usec() / 1000.0

func is_active() -> bool: return not _disposed and (is_measuring() or _faults_sampled)
func is_measuring() -> bool: return _sampled and not _disposed and not _exhausted
func faults_active() -> bool: return _faults_sampled and not _disposed
func is_collecting() -> bool: return is_measuring() and _pauses.is_empty() and not _pause_limit_reached
func pause_limit_reached() -> bool: return _pause_limit_reached
func pending_events() -> Array[Dictionary]: return _queue.duplicate(true)
func budget_exhausted() -> bool: return _exhausted
func settle(id: String, _accepted: bool) -> void:
	for i in _queue.size():
		if _queue[i].id == id:
			_queue.remove_at(i)
			return

func frame(timestamp_ms: Variant = null) -> void:
	if not is_collecting(): return
	var timestamp := _now() if timestamp_ms == null else float(timestamp_ms)
	if not _finite(timestamp) or timestamp < 0:
		_invalid += 1; _previous = null; return
	var old: Variant = _previous
	_previous = timestamp
	if old == null: return
	var dt := timestamp - float(old)
	if dt <= 0:
		_invalid += 1; return
	_count += 1; _total_ms += dt; _max_ms = maxf(_max_ms, dt)
	if dt > 50: _over50 += 1
	if dt > 100: _over100 += 1
	if dt > 250: _over250 += 1
	if dt > 1000: _gaps += 1
	var low := 0
	var high := 31
	while low < high:
		var mid := (low + high) >> 1
		if dt <= BOUNDS[mid]: high = mid
		else: low = mid + 1
	_bins[low] += 1
	if _total_ms >= (_o.firstWindowMs if _windows == 0 else _o.windowMs):
		_close_window("interval"); _transfer()

func set_scene(value: String) -> void:
	var next := value.left(64)
	if is_active() and next != _scene:
		_close_window("scene"); _mixed_scenes = _mixed_scenes or _count > 0; _previous = null; _scene = next; breadcrumb("scene:"+next)

func pause(reason: String) -> void:
	var key := reason.left(64)
	if not is_active() or _pauses.has(key): return
	if _pauses.size() >= 16:
		_pause_limit_reached = true; return
	if _pauses.is_empty(): _close_window("pause")
	_pauses[key] = true; _pause_epoch += 1; _previous = null; _transfer()

func resume(reason: String) -> void:
	if _pauses.erase(reason.left(64)) and _pauses.is_empty(): _previous = null

func mark_ready() -> void:
	if not _sampled or _disposed or _ready_marked: return
	_ready_marked = true
	var boot: Variant = _o.get("bootStartMs")
	var valid: bool = boot != null and _finite(float(boot)) and float(boot) >= 0 and float(boot) <= _started_at
	_loading("startup", float(boot) if valid else _started_at, 0, "boot_to_ready" if valid else "monitor_to_ready")

func start_loading(name: String) -> void:
	var key := name.left(64)
	if _sampled and not _disposed and _loadings.size() < 4 and not _loadings.has(key): _loadings[key] = [_now(), _pause_epoch]

func end_loading(name: String) -> void:
	var key := name.left(64)
	if not _loadings.has(key): return
	var start: Array = _loadings[key]
	_loadings.erase(key)
	if _sampled and not _disposed: _loading(key, start[0], start[1], "explicit_span")

func _loading(name: String, start: float, epoch: int, scope: String) -> void:
	var elapsed := _now() - start
	if _loading_events >= _o.maxLoadings or not _finite(elapsed) or elapsed < 0: return
	_loading_events += 1
	_emit("_sdk_perf_loading", {"loading_name":name, "duration_ms":elapsed, "measurement_scope":scope, "crossed_pause":_pause_epoch != epoch})

func report_error(name: String, message: String, stack: String = "") -> void:
	if not faults_active(): return
	if is_collecting(): _errors += 1
	var n := _scrub(name, 80)
	var m := _scrub(message, 300)
	var s := _scrub(stack, 1200)
	var key := "%x" % fnv_hash("error|" + n + "|" + m + "|" + s)
	if not _faults.has(key):
		if _faults.size() >= 20:
			_suppressed += 1; return
		_faults[key] = {"key":key, "name":n, "message":m, "stack":s, "count":0, "pending":0}
		_fault_order.append(key)
	var fault: Dictionary = _faults[key]
	fault.count += 1; fault.pending += 1
	if fault.count == 1: _emit_fault(fault)
	_transfer()

func _emit_fault(f: Dictionary) -> void:
	if f.pending == 0: return
	var clock: Variant = _o.get("wallNow")
	var minute := int((float(clock.call()) if clock is Callable else Time.get_unix_time_from_system()*1000)/60000)
	if minute != _fault_minute: _fault_minute = minute; _minute_faults = 0
	if _minute_faults >= 3: return
	if _fault_events >= _o.maxFaults:
		_suppressed += f.pending; f.pending = 0; return
	_fault_events += 1; _minute_faults += 1
	_emit("_sdk_perf_fault", {"breadcrumbs":" | ".join(_breadcrumbs),"fault_kind":"error", "fingerprint":f.key, "error_name":f.name, "error_message":f.message, "error_stack":f.stack, "count_delta":f.pending})
	f.pending = 0

func flush() -> void: _close_window("manual"); _transfer()
func dispose() -> void:
	if _disposed: return
	_close_window("dispose"); _disposed = true
	_pauses.clear(); _faults.clear(); _fault_order.clear(); _loadings.clear(); _transfer()

func _close_window(reason: String) -> void:
	if not is_active(): return
	for key in _fault_order: _emit_fault(_faults[key])
	if not is_measuring(): return
	if reason != "interval" and not _o.get("emitPartialWindows",false):
		if reason != "manual": _previous = null
		return
	if _count > 0 or _errors > 0 or _suppressed > 0:
		_windows += 1; _exhausted = _windows >= _o.maxWindows
		var p := {"window_seq":_windows, "observed_ms":_total_ms, "interval_count":_count, "interval_sum_ms":_total_ms, "interval_max_ms":_max_ms,
			"fps_mean":1000.0 * _count / _total_ms if _total_ms > 0 and _finite(1000.0*_count/_total_ms) else null, "over_50ms_count":_over50, "over_100ms_count":_over100, "over_250ms_count":_over250,
			"unclassified_large_gap_count":_gaps, "invalid_interval_count":_invalid, "histogram_version":1, "close_reason":"budget_exhausted" if _exhausted else reason,
			"partial":reason != "interval", "mixed_scenes":_mixed_scenes, "runtime_error_count":_errors, "suppressed_fault_count":_suppressed, "runtime_errors_available":false,
			"long_tasks_available":false, "long_task_count":0, "long_task_sum_ms":0, "long_task_max_ms":0, "unattributed_long_task_count":0}
		for i in 32: p["hist_%02d" % i] = _bins[i]
		_emit("_sdk_perf_window", p)
	if _exhausted or (reason != "interval" and reason != "manual"): _previous = null
	_mixed_scenes = false; _bins.fill(0); _count = 0; _total_ms = 0; _max_ms = 0; _over50 = 0; _over100 = 0; _over250 = 0; _gaps = 0; _invalid = 0; _errors = 0; _suppressed = 0

func _transfer() -> void:
	var sink: Variant = _o.get("sink")
	if not sink is Callable or _draining: return
	_draining = true
	for _i in 32:
		if _queue.is_empty(): break
		var event := _queue[0]
		var result: Variant = sink.call(event.duplicate(true))
		if result != "accepted" and result != "drop": break
		settle(event.id, result == "accepted")
	_draining = false

func _emit(kind: String, p: Dictionary) -> void:
	_sequence += 1
	var extra: Dictionary = {}
	for source in [["snapshot",""],["context","ctx_"]]:
		var provider: Variant = _o.get(source[0])
		if provider is Callable:
			var values: Variant = provider.call()
			if values is Dictionary:
				var n := 0
				for key in values:
					n += 1
					if n > 16: break
					if not key is String or key.length() > 40 or not key.is_valid_identifier(): continue
					var value: Variant = values[key]
					if value is String: extra[source[1]+key] = _scrub(value,160)
					elif value == null or value is bool or (value is float or value is int) and _finite(float(value)): extra[source[1]+key] = value
	extra.merge(p,true); p = extra
	p.merge({"schema_version":1, "policy_version":str(_o.get("policyVersion", "local-v2")).left(64), "monitoring_id":_o.monitoringId, "sequence":_sequence,
		"build_id":_o.buildId, "sample_rate":_o.faultSampleRate if kind == "_sdk_perf_fault" else _o.sampleRate,"fault_sample_rate":_o.faultSampleRate,"uptime_seconds":maxf(0,floor((_now()-_started_at)/1000)), "frame_source":"engine", "scene":_scene, "target_fps":_o.targetFps if _o.targetFps > 0 else null}, true)
	var wall_clock: Variant = _o.get("wallNow")
	var wall_ms := float(wall_clock.call()) if wall_clock is Callable else Time.get_unix_time_from_system() * 1000.0
	var whole_sec := int(floor(wall_ms / 1000.0))
	var millis := int(floor(wall_ms - float(whole_sec) * 1000.0))
	var occurred_at := "%s.%03dZ" % [Time.get_datetime_string_from_unix_time(whole_sec, false), clampi(millis, 0, 999)]
	var event := {"id": _o.monitoringId + ":" + str(_sequence), "type": kind, "sessionId": _o.sessionId, "occurredAt": occurred_at, "payload": p}
	var protected := [
		"schema_version", "policy_version", "monitoring_id", "sequence", "build_id",
		"sample_rate", "fault_sample_rate", "uptime_seconds", "frame_source", "scene",
		"target_fps", "fault_kind", "fingerprint", "loading_name", "measurement_scope",
		"close_reason", "platform",
	]
	var truncatable: Array[String] = ["error_stack", "breadcrumbs", "error_message"]
	for key in p.keys():
		if not (key in protected) and not (key in truncatable):
			truncatable.append(str(key))
	for key in truncatable:
		while JSON.stringify(event).to_utf8_buffer().size() > 4096 and p.get(key) is String and not String(p[key]).is_empty():
			p[key] = String(p[key]).left(String(p[key]).length() >> 1)
	if JSON.stringify(event).to_utf8_buffer().size() > 4096: return
	if _queue.size() == 32: _queue.pop_front()
	_queue.append(event)

func breadcrumb(label: String) -> void:
	if not is_active(): return
	_breadcrumbs.append(_scrub(label,64))
	if _breadcrumbs.size() > 8: _breadcrumbs.pop_front()

func report_render_fault(kind: String, elapsed_ms: float = NAN) -> void:
	if not faults_active() or not kind in ["webgl_context_lost","webgl_context_restored","renderer_ready","restore_timeout","restore_failed"]: return
	if kind == "webgl_context_lost": _losses += 1
	if kind == "webgl_context_restored": _restores += 1
	if _render_faults >= 4: _suppressed += 1; return
	_render_faults += 1
	_emit("_sdk_perf_fault", {"fault_kind":kind,"duration_ms":elapsed_ms if _finite(elapsed_ms) and elapsed_ms >= 0 else null,"count_delta":1,"context_loss_count":_losses,"context_restore_count":_restores})
	_transfer()

static func fnv_hash(value: String) -> int:
	var h: int = 2166136261
	for i in value.length():
		var c := value.unicode_at(i)
		if c > 65535:
			c -= 65536
			h = ((h ^ (55296 + (c >> 10))) * 16777619) & 0xffffffff
			c = 56320 + (c & 1023)
		h = ((h ^ c) * 16777619) & 0xffffffff
	return h

static func _finite(n: float) -> bool: return not is_nan(n) and not is_inf(n)
static func _bound(n: float, fallback: float, low: float, high: float) -> float: return clampf(n, low, high) if _finite(n) else fallback
static func _scrub(value: String, size: int) -> String:
	if _redactors.is_empty():
		for pattern in ["(?i)(https?://[^\\s?#)]+)[?#][^\\s)]*", "(?i)\\bga_(live|test|admin|org|setup|game)_[a-z0-9_-]+", "(?i)\\bBearer\\s+[^\\s,;]+"]:
			var regex := RegEx.new(); regex.compile(pattern); _redactors.append(regex)
	var clean := _redactors[0].sub(value.left(4096), "$1", true)
	clean = _redactors[1].sub(clean, "[redacted]", true)
	return _redactors[2].sub(clean, "Bearer [redacted]", true).left(size)
