extends SceneTree
const Delivery = preload("res://addons/gamealgo/gamealgo_performance_delivery.gd")
const Collector = preload("res://addons/gamealgo/gamealgo_performance.gd")
func _initialize() -> void: call_deferred("run")
func run() -> void:
	var q := Delivery.new(); root.add_child(q)
	if not q.configure({"baseUrl":OS.get_cmdline_user_args()[0],"gameKey":"ga_live_performance_e2e","userId":"user","contextId":"context","sessionId":"godot","platform":"android","allowLocalHttp":true}):
		quit(1);return
	var p := Collector.new({"enabled":true,"sampleRate":1,"sessionId":"godot","monitoringId":"godot","buildId":"perf-e2e-godot","sink":q.accept})
	p.mark_ready();p.frame(0);p.frame(16);p.flush()
	for i in 150:
		if q.pending_count() == 0: break
		await create_timer(.1).timeout
	if q.pending_count() != 0 or q.delivered != 3 or q.dropped != 0:
		push_error("Godot delivery failed: %d / %d / %d" % [q.pending_count(),q.delivered,q.dropped]);quit(1);return
	q.dispose();q.free();print("GODOT_DELIVERY_PASS");quit()
