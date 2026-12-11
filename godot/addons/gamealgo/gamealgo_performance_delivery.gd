extends Node
## Explicit HTTP delivery node. Configure once per identity; feed accept() as sink.
var _request: HTTPRequest
var _queue: Array = []
var _batch: Array = []
var _identity: Dictionary = {}
var _session := ""
var _endpoint := ""
var _key := ""
var _busy := false
var _closed := true
var _next := 0.0
var _failures := 0
var delivered := 0
var dropped := 0

func _init() -> void: set_process(false)

func configure(options: Dictionary) -> bool:
	dispose()
	for key in ["userId","contextId","sessionId","platform","gameKey"]:
		if not options.get(key) is String or options[key].is_empty() or options[key].length() > 256:
			push_error("Invalid performance identity"); return false
	var base: String = options.get("baseUrl", "")
	var valid := RegEx.new(); valid.compile("^https://[A-Za-z0-9.-]+(:[0-9]+)?(/[^?#@\\s]*)?$")
	var local := RegEx.new(); local.compile("^http://(127\\.0\\.0\\.1|localhost)(:[0-9]+)?(/[^?#@\\s]*)?$")
	if valid.search(base) == null and not (options.get("allowLocalHttp", false) and local.search(base) != null):
		push_error("Performance endpoint requires HTTPS"); return false
	_identity = {"version":1,"userId":options.userId,"contextId":options.contextId,"platform":options.platform}
	_session = options.sessionId; _key = options.gameKey; _endpoint = base.trim_suffix("/") + "/v1/performance/batch"
	_request = HTTPRequest.new(); _request.timeout = 10; _request.body_size_limit = 16384; _request.max_redirects = 0
	add_child(_request); _request.request_completed.connect(_completed)
	_closed = false; _next = 0; _failures = 0; set_process(true)
	return true

func accept(event: Dictionary) -> String:
	if _closed: return "drop"
	var json := JSON.stringify(event)
	if event.get("sessionId") != _session or json.to_utf8_buffer().size() > 4096: dropped += 1; return "drop"
	for old in _queue:
		if old.id == event.id: return "accepted" if old.json == json else "drop"
	_prune()
	if _queue.size() >= 64: return "retry"
	_queue.append({"id":event.id,"json":json,"time":Time.get_ticks_msec(),"attempts":0})
	return "accepted"

func _prune() -> void:
	if _busy: return
	for i in range(_queue.size()-1,-1,-1):
		if Time.get_ticks_msec()-_queue[i].time >= 86400000 or _queue[i].attempts >= 8: _queue.remove_at(i); dropped += 1

func _process(_delta: float) -> void: flush()
func flush() -> void:
	if _closed or _busy or Time.get_ticks_msec() < _next: return
	_prune()
	if _queue.is_empty(): return
	_batch = _queue.slice(0,16); var events: Array = []
	for item in _batch: item.attempts += 1; events.append(JSON.parse_string(item.json))
	var body := _identity.duplicate(); body.events = events; _busy = true
	var error := _request.request(_endpoint, PackedStringArray(["Content-Type: application/json","X-GameAlgo-Key: " + _key]), HTTPClient.METHOD_POST, JSON.stringify(body))
	if error != OK: _completed(HTTPRequest.RESULT_CANT_CONNECT,0,PackedStringArray(),PackedByteArray())

func _completed(result: int, status: int, headers: PackedStringArray, body: PackedByteArray) -> void:
	if _closed or not _busy: return
	var ack: Variant = JSON.parse_string(body.get_string_from_utf8())
	var valid: bool = result == HTTPRequest.RESULT_SUCCESS and status >= 200 and status < 300 and ack is Dictionary and ack.get("version") == 1 and ack.get("results") is Array and ack.results.size() == _batch.size()
	var ids: Dictionary = {}; var results: Dictionary = {}
	for item in _batch: ids[item.id] = true
	if valid:
		for row in ack.results:
			if not row is Dictionary or not ids.has(row.get("id")) or results.has(row.get("id")) or not row.get("status") in ["stored","duplicate","dropped"]: valid = false; break
			results[row.id] = row.status
	var terminal := status >= 400 and status < 500 and not status in [408,425,429]
	if valid or terminal:
		for i in range(_queue.size()-1,-1,-1):
			if ids.has(_queue[i].id): _queue.remove_at(i)
		for id in ids:
			if valid and results[id] != "dropped": delivered += 1
			else: dropped += 1
		_failures = 0; _next = Time.get_ticks_msec() + 5000
	else:
		var retry := 0.0
		for header in headers:
			if header.to_lower().begins_with("retry-after:"): retry = clampf(float(header.substr(12))*1000,0,300000)
		_failures += 1; _next = Time.get_ticks_msec() + maxf(retry,minf(60000,1000*pow(2,mini(_failures-1,6)))*randf_range(.8,1.2))
	_busy = false; _batch = []

func pending_count() -> int: return _queue.size()
func dispose() -> void:
	_closed = true; set_process(false); dropped += _queue.size(); _queue = []; _batch = []; _busy = false
	if is_instance_valid(_request): _request.cancel_request(); _request.queue_free(); _request = null
func _exit_tree() -> void: dispose()
