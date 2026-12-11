extends Node
## Add explicitly to your scene. No autoload or changes to the existing SDK.
const PerformanceModule := preload("res://addons/gamealgo/gamealgo_performance.gd")
var monitor: RefCounted

func _init() -> void: set_process(false)
func configure(options: Dictionary) -> void:
	if monitor != null: monitor.dispose()
	monitor = PerformanceModule.new(options)
	set_process(monitor.is_measuring())
func _process(_delta: float) -> void:
	monitor.frame()
	if not monitor.is_measuring(): set_process(false)
func _notification(what: int) -> void:
	if monitor == null: return
	if what == NOTIFICATION_APPLICATION_PAUSED: monitor.pause("host:application")
	elif what == NOTIFICATION_APPLICATION_RESUMED: monitor.resume("host:application")
	elif what == NOTIFICATION_APPLICATION_FOCUS_OUT: monitor.pause("host:focus")
	elif what == NOTIFICATION_APPLICATION_FOCUS_IN: monitor.resume("host:focus")
func _exit_tree() -> void:
	if monitor != null: monitor.dispose()
