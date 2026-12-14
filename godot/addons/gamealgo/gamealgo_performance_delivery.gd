extends Node
## Optional bridge into a public tracker Callable. No HTTPRequest or separate network sender.

static var _budget_mutex := Mutex.new()

var _options: Dictionary = {}
var _queue: Array[Dictionary] = []
var _closed := true
var _busy := false
var accepted_by_tracker := 0
var dropped := 0
var _file := ""


func _init() -> void:
	set_process(false)


func configure(options: Dictionary) -> bool:
	dispose()
	for key in ["scope", "sessionId"]:
		if not options.get(key) is String or options[key].is_empty() or options[key].length() > 256:
			return false
	var has_track := options.get("track") is Callable or options.get("trackEvent") is Callable
	if not has_track or not options.get("isCurrentIdentity") is Callable:
		return false
	var directory := str(options.get("directory", "user://gamepropel-perf-budget"))
	if DirAccess.make_dir_recursive_absolute(directory) != OK:
		return false
	_file = directory.path_join(options.scope.sha256_text() + ".json")
	_options = options.duplicate()
	_closed = false
	set_process(true)
	return true


func accept(event: Dictionary) -> String:
	if _closed or event.get("sessionId") != _options.sessionId:
		return "drop"
	for existing in _queue:
		if existing.id == event.id:
			return "accepted"
	if _queue.size() >= 64:
		return "retry"
	_queue.append(event.duplicate(true))
	return "accepted"


func _process(_delta: float) -> void:
	flush()


func flush() -> void:
	if _closed or _busy:
		return
	_busy = true
	for _i in 16:
		if _closed or _queue.is_empty():
			break
		var event: Dictionary = _queue.pop_front()
		var ok := false
		if _options.isCurrentIdentity.call():
			_budget_mutex.lock()
			var reserved := _reserve(event)
			_budget_mutex.unlock()
			if reserved and not _closed and _options.isCurrentIdentity.call():
				if _options.get("trackEvent") is Callable:
					ok = _options.trackEvent.call(event) == true
				else:
					ok = _options.track.call(event.type, event.payload) == true
		if ok:
			accepted_by_tracker += 1
		else:
			dropped += 1
	_busy = false


func _reserve(event: Dictionary) -> bool:
	var clock: Variant = _options.get("now")
	var now_ms := float(clock.call()) if clock is Callable else Time.get_unix_time_from_system() * 1000.0
	var day := Time.get_datetime_string_from_unix_time(int(now_ms / 1000.0)).substr(0, 10)
	var state: Dictionary = {
		"day": day,
		"diagnostics": 0,
		"errors": 0,
		"minute": 0,
		"minuteErrors": 0,
		"types": {},
		"keys": [],
	}
	if FileAccess.file_exists(_file):
		var input := FileAccess.open(_file, FileAccess.READ)
		if input == null or input.get_length() > 16384:
			return false
		var value: Variant = JSON.parse_string(input.get_as_text())
		input.close()
		if not value is Dictionary or not value.get("day") is String:
			return false
		if value.day > day:
			return false
		if value.day == day:
			state = value

	if not state.get("keys") is Array or state["keys"].size() > 64 or not state.get("types") is Dictionary:
		return false
	for key in ["diagnostics", "errors", "minuteErrors", "minute"]:
		if not (state.get(key) is float or state.get(key) is int) or state[key] < 0:
			return false

	var payload: Dictionary = event.payload
	var kind := str(payload.get("fault_kind", ""))
	var is_error: bool = event.type == "_sdk_perf_fault" and kind in ["error", "unhandledrejection"]
	var type: String = "error" if is_error else ("render" if event.type == "_sdk_perf_fault" else event.type)

	var signature := ""
	if is_error:
		signature = "error:" + kind + ":" + str(payload.get("fingerprint", ""))
	elif type == "_sdk_perf_window":
		signature = "window"
	elif type == "_sdk_perf_loading":
		signature = "loading:" + str(payload.get("build_id", "")) + ":" + str(payload.get("loading_name", ""))
	elif type == "render":
		signature = "render:" + str(payload.get("build_id", "")) + ":" + kind
	else:
		signature = "env:" + JSON.stringify([
			payload.get("build_id"),
			payload.get("render_backend"),
			payload.get("gl_version"),
			payload.get("gpu_renderer"),
			payload.get("antialias"),
			payload.get("render_resolution"),
		])

	var key := signature.sha256_text()
	if key in state["keys"]:
		return false

	var minute := int(now_ms / 60000.0)
	if minute > state.minute:
		state.minute = minute
		state.minuteErrors = 0

	if is_error:
		if state.errors >= 20 or state.minuteErrors >= 3:
			return false
		state.errors += 1
		state.minuteErrors += 1
	else:
		if not (type in ["_sdk_perf_environment", "_sdk_perf_window", "_sdk_perf_loading", "render"]):
			return false
		var used := int(state.types.get(type, 0))
		var cap := 1 if type == "_sdk_perf_window" else 4
		if used < 0 or state.diagnostics >= 24 or used >= cap:
			return false
		state.diagnostics += 1
		state.types[type] = used + 1

	state["keys"].append(key)
	var output := FileAccess.open(_file + ".tmp", FileAccess.WRITE)
	if output == null:
		return false
	output.store_string(JSON.stringify(state))
	output.flush()
	var status := output.get_error()
	output.close()
	if status != OK:
		return false
	return DirAccess.rename_absolute(_file + ".tmp", _file) == OK


func pending_count() -> int:
	return _queue.size()


func dispose() -> void:
	_closed = true
	set_process(false)
	dropped += _queue.size()
	_queue.clear()


func _exit_tree() -> void:
	dispose()
