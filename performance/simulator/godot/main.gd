extends Control
const Driver = preload("res://addons/gamealgo/gamealgo_performance_node.gd")
var driver: Node
var events: Array = []
var history: Array = []
var checks: Array = []
var phase := "Ready"
var run_id := 0
var label: Label
var motion := 0.0
var lifecycle_events: Array = []
var witness: Node

# Record OS notifications independently of the timer, which stops on suspension.
# Notification traversal order varies; assertions use settled capture states.
class LifecycleWitness extends Node:
	var capture: Callable
	func _notification(what: int) -> void:
		if what in [NOTIFICATION_APPLICATION_PAUSED, NOTIFICATION_APPLICATION_RESUMED, NOTIFICATION_APPLICATION_FOCUS_IN, NOTIFICATION_APPLICATION_FOCUS_OUT] and capture.is_valid(): capture.call(what)

func _ready() -> void:
	var box := VBoxContainer.new()
	box.position = Vector2(40, 100); box.size = Vector2(640, 1000)
	box.add_theme_constant_override("separation", 16); add_child(box)
	var title := Label.new(); title.text = "Godot Performance"; title.add_theme_font_size_override("font_size", 36); box.add_child(title)
	label = Label.new(); label.add_theme_font_size_override("font_size", 25); box.add_child(label)
	for item in [["Run suite", suite], ["Start lifecycle", lifecycle], ["Pause ad", pause_ad], ["Resume ad", resume_ad], ["Flush", flush], ["Dispose", dispose]]:
		var button := Button.new(); button.text = item[0]; button.custom_minimum_size.y = 75
		button.add_theme_font_size_override("font_size", 30); button.pressed.connect(item[1]); box.add_child(button)
	var timer := Timer.new(); timer.wait_time = 0.5; timer.timeout.connect(save); add_child(timer); timer.start()
	save()

func _process(delta: float) -> void:
	motion += delta
	queue_redraw()
func _draw() -> void: draw_circle(Vector2(360 + sin(motion * 2) * 260, 1160), 20, Color.SKY_BLUE)

func start(first := 1000.0, maximum := 20) -> void:
	if is_instance_valid(driver): driver.monitor.dispose(); driver.free()
	if not events.is_empty(): history.append(events.duplicate(true))
	if history.size() > 10: history.pop_front()
	events = []
	driver = Driver.new(); add_child(driver)
	driver.configure({"enabled":true, "sampleRate":1, "sessionId":"simulator-session", "monitoringId":str(Time.get_ticks_usec()), "buildId":"performance-probe", "firstWindowMs":first, "windowMs":10000, "maxWindows":maximum,
		"sink":func(event): events.append(event); return "accepted"})
	driver.monitor.mark_ready()
	if not is_instance_valid(witness):
		witness = LifecycleWitness.new(); witness.capture = observe_lifecycle; add_child(witness)
	move_child(witness, -1)

func observe_lifecycle(what: int) -> void:
	lifecycle_events.append({"notification":what,"time":Time.get_unix_time_from_system(),"collecting":is_instance_valid(driver) and driver.monitor.is_collecting()})
	if lifecycle_events.size() > 40: lifecycle_events.pop_front()
	save()

func check_result(name: String, passed: bool) -> void:
	checks.append({"name":name, "passed":passed}); save()
func total(key: String) -> float:
	var n := 0.0
	for event in events: n += float(event.payload.get(key, 0))
	return n

func suite() -> void:
	run_id += 1; var current := run_id; checks = []; phase = "Suite: real _process"; start()
	await get_tree().create_timer(2).timeout
	if current != run_id: return
	driver.monitor.flush(); check_result("real_engine_frames", total("interval_count") > 20)
	OS.delay_msec(250)
	await get_tree().create_timer(0.3).timeout
	if current != run_id: return
	driver.monitor.flush(); check_result("real_stall_recorded", total("over_100ms_count") > 0)
	driver.monitor.set_scene("battle"); driver.monitor.pause("game:ad"); var before := events.size()
	await get_tree().create_timer(0.7).timeout
	if current != run_id: return
	check_result("ad_pause_stops_collection", not driver.monitor.is_collecting() and events.size() == before)
	driver.monitor.resume("game:ad"); var count := total("interval_count")
	await get_tree().create_timer(1).timeout
	if current != run_id: return
	driver.monitor.flush(); check_result("ad_resume_restarts_frames", total("interval_count") > count)
	var ref: WeakRef = weakref(driver); var monitor: RefCounted = driver.monitor
	driver.free(); driver = null
	check_result("node_exit_disposes_monitor", ref.get_ref() == null and not monitor.is_active())
	var closed := events.size()
	await get_tree().create_timer(0.7).timeout
	if current != run_id: return
	check_result("disposed_no_more_records", closed == events.size())
	start(250, 1)
	await get_tree().create_timer(0.8).timeout
	if current != run_id: return
	check_result("window_budget_stops_capture", driver.monitor.budget_exhausted() and not driver.is_processing())
	driver.free(); driver = null
	var retained := 0
	for i in 200:
		var d := Driver.new(); add_child(d)
		d.configure({"enabled":true,"sampleRate":1,"sessionId":"churn","monitoringId":str(i),"buildId":"probe"})
		var weak: WeakRef = weakref(d); d.free()
		if weak.get_ref() != null: retained += 1
	check_result("200_nodes_released", retained == 0)
	phase = "SUITE PASS" if checks.all(func(c): return c.passed) else "SUITE FAIL"
	save()

func lifecycle() -> void: run_id += 1; phase = "Lifecycle running"; start(5000); save()
func pause_ad() -> void:
	if is_instance_valid(driver): driver.monitor.pause("game:ad"); phase = "Ad paused"; save()
func resume_ad() -> void:
	if is_instance_valid(driver): driver.monitor.resume("game:ad"); phase = "Ad resumed"; save()
func flush() -> void:
	if is_instance_valid(driver): driver.monitor.flush(); save()
func dispose() -> void:
	run_id += 1
	if is_instance_valid(driver): driver.free(); driver = null
	phase = "Disposed"; save()
func save() -> void:
	var active: bool = is_instance_valid(driver) and driver.monitor.is_active()
	var collecting: bool = is_instance_valid(driver) and driver.monitor.is_collecting()
	var state := {"phase":phase,"checks":checks,"events":events,"history":history,"lifecycle":lifecycle_events,"active":active,"collecting":collecting,"time":Time.get_unix_time_from_system()}
	if label: label.text = "%s\nchecks: %d | events: %d\nactive: %s | collecting: %s" % [phase,checks.size(),events.size(),active,collecting]
	var file := FileAccess.open("user://performance.json",FileAccess.WRITE)
	if file: file.store_string(JSON.stringify(state,"  "))
