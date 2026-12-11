extends SceneTree
const Delivery = preload("res://addons/gamealgo/gamealgo_performance_delivery.gd")
var now := 1800000000000.0
var seen := 0
var seq := 0
func event(type: String, session: String, build: String, kind := "") -> Dictionary:
 seq += 1
 return {"id":"e:%d"%seq,"type":type,"sessionId":session,"occurredAt":"2026-12-11T00:00:00Z","payload":{"build_id":build,"loading_name":build,"fault_kind":kind,"fingerprint":build}}
func _initialize() -> void:
 var directory := OS.get_cache_dir().path_join("perf-admission-%d"%Time.get_ticks_usec())
 for i in 40:
  now = 1800000000000.0+floori(i/3.0)*60000
  var session := "s%d"%i;var build := "b%d"%i
  var q := Delivery.new()
  assert(q.configure({"directory":directory,"scope":"g/u","sessionId":session,"now":func():return now,"isCurrentIdentity":func():return true,"track":func(_t,_p):seen+=1;return true}))
  for e in [event("_sdk_perf_environment",session,build),event("_sdk_perf_window",session,build),event("_sdk_perf_loading",session,build),event("_sdk_perf_fault",session,build,"webgl_context_lost"),event("_sdk_perf_fault",session,build,"error")]:q.accept(e)
  q.flush();assert(q.pending_count()==0);q.free()
 assert(seen==33,"daily cap %d"%seen)
 now += 86400000
 var q := Delivery.new()
 assert(q.configure({"directory":directory,"scope":"g/u","sessionId":"new","now":func():return now,"isCurrentIdentity":func():return true,"track":func(_t,_p):seen+=1;return true}))
 q.accept(event("_sdk_perf_window","new","b"));q.flush();assert(seen==34);q.free()
 for name in DirAccess.get_files_at(directory):DirAccess.remove_absolute(directory.path_join(name))
 DirAccess.remove_absolute(directory)
 print("GODOT_ADMISSION_PASS: 33/day across 40 sessions, persistence, next day")
 quit()
