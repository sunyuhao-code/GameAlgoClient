extends SceneTree
var now := 0.0
func _initialize() -> void:
	var args := OS.get_cmdline_user_args()
	var fixture: Dictionary = JSON.parse_string(FileAccess.get_file_as_string(args[0]))
	var module = load("res://addons/gamealgo/gamealgo_performance.gd")
	assert(module.can_instantiate())
	assert(load("res://addons/gamealgo/gamealgo_performance_node.gd").can_instantiate())
	var result := {"hashes":{}, "cases":{}}
	for key in fixture.hashKeys: result.hashes[key] = module.fnv_hash(key)
	for case in fixture.cases:
		now = 0
		var options: Dictionary = case.options.duplicate()
		options.enabled = options.get("enabled", true); options.sampleRate = options.get("sampleRate", 1)
		options.sessionId = "session"; options.monitoringId = case.name; options.buildId = "fixture"; options.now = func(): return now
		options.wallNow = func(): return now
		options.context = func(): return case.get("context",{})
		options.snapshot = func(): return case.get("snapshot",{})
		var p = module.new(options)
		for op in case.ops:
			match op[0]:
				"frame": now = op[1]; p.frame(now)
				"frames":
					for i in int(op[1]) + 1: now = i * float(op[2]); p.frame(now)
				"breadcrumb": p.breadcrumb(op[1])
				"render": p.report_render_fault(op[1],op[2])
				"invalid": p.frame(NAN)
				"clock": now = op[1]
				"scene": p.set_scene(op[1])
				"pause": p.pause(op[1])
				"resume": p.resume(op[1])
				"loadingStart": p.start_loading(op[1])
				"loadingEnd": p.end_loading(op[1])
				"ready": p.mark_ready()
				"error":
					for i in int(op[1]): p.report_error(op[2], op[3], op[4])
				"flush": p.flush()
				_: assert(false, "Unknown operation")
		p.dispose(); result.cases[case.name] = p.pending_events()
	print("PERFORMANCE_RESULT:" + JSON.stringify(result))
	quit()
