extends Control
const Driver = preload("res://addons/gamealgo/gamealgo_performance_node.gd")
const Delivery = preload("res://addons/gamealgo/gamealgo_performance_delivery.gd")
const Tracker = preload("res://addons/gamealgo/gamealgo_tracker.gd")
class Store:
 extends RefCounted
 func path(key: String) -> String:return "user://tracker-cache/"+key.sha256_text()+".json"
 func load_json_result(key: String) -> Dictionary:
  if not FileAccess.file_exists(path(key)):return {"status":"missing","value":null}
  var v: Variant=JSON.parse_string(FileAccess.get_file_as_string(path(key)))
  return {"status":"loaded" if v!=null else "error","value":v}
 func save_json(key: String,value: Variant) -> bool:
  DirAccess.make_dir_recursive_absolute("user://tracker-cache")
  var f=FileAccess.open(path(key)+".tmp",FileAccess.WRITE)
  if f==null:return false
  f.store_string(JSON.stringify(value));f.flush();f.close()
  return DirAccess.rename_absolute(path(key)+".tmp",path(key))==OK
 func remove(key: String) -> bool:return not FileAccess.file_exists(path(key)) or DirAccess.remove_absolute(path(key))==OK
var driver: Node
var delivery: Node
var tracker: RefCounted
var events: Array=[]
var history: Array=[]
var phase: String="Ready"
var session: String=""
var context: String=""
var active: bool=false
var label: Label
var config: Dictionary
var platform: String="ios" if OS.get_name()=="iOS" else "android"
var user: String=""
var ticks: int=0
func _ready() -> void:
 config=JSON.parse_string(FileAccess.get_file_as_string("res://connection.json"));user="godot-"+platform+"-v2"
 var box=VBoxContainer.new();box.position=Vector2(40,90);box.size=Vector2(640,1000);box.add_theme_constant_override("separation",14);add_child(box)
 label=Label.new();label.add_theme_font_size_override("font_size",25);box.add_child(label)
 for item in [["Start / New session",start],["Error storm",storm],["Render recovery",render],["Flush",flush],["Pause ad",pause_ad],["Resume ad",resume_ad],["Dispose",dispose]]:
  var b=Button.new();b.text=item[0];b.custom_minimum_size.y=78;b.add_theme_font_size_override("font_size",30);b.pressed.connect(item[1]);box.add_child(b)
 var timer=Timer.new();timer.wait_time=1;timer.timeout.connect(timer_tick);add_child(timer);timer.start();save()
func timer_tick() -> void:
 ticks+=1
 if ticks%5==0:flush()
 save()
func request(path: String,body: Dictionary) -> Dictionary:
 var r=HTTPRequest.new();r.timeout=10;add_child(r)
 var err=r.request(config.baseUrl+path,PackedStringArray(["Content-Type: application/json","X-GameAlgo-Key: "+config.gameKey]),HTTPClient.METHOD_POST,JSON.stringify(body))
 if err!=OK:r.queue_free();return {"ok":false,"error":"request_failed"}
 var response: Array=await r.request_completed;r.queue_free()
 if response[1]!=200:return {"ok":false,"error":"http_%d"%response[1]}
 var parsed: Variant=JSON.parse_string(response[3].get_string_from_utf8())
 return parsed if parsed is Dictionary else {"ok":false,"error":"invalid_json"}
# Actual SDK tracker calls this public host transport; it creates/persists/retries its own envelope.
func upload_events(batch: Array) -> Dictionary:return await request("/v1/events/batch",{"events":batch})
func start() -> void:
 dispose()
 if not events.is_empty():history.append(events.duplicate(true))
 events=[];session="godot-%s-%d"%[platform,Time.get_ticks_usec()];var s=session;phase="Fetching config";save()
 var cfg: Dictionary=await request("/v1/config",{"userId":user,"sessionId":s,"platform":platform,"sdkVersion":"perf-tracker-probe","experimentIntegrationVersion":1,"isDebug":true})
 if not cfg.get("contextId") is String:phase="CONFIG FAILED";save();return
 context=cfg.contextId;active=true;tracker=Tracker.new()
 if not tracker.configure(self,Store.new(),{"user_id":user,"session_id":s,"platform":platform,"storage_key":"probe-"+config.runId+"-"+platform,"measurement_allowed":true,"is_debug":true,"flush_interval":5}):phase="TRACKER FAILED";save();return
 tracker.set_context_id(context)
 delivery=Delivery.new();add_child(delivery)
 if not delivery.configure({"scope":config.gameId+"/"+user,"sessionId":s,"isCurrentIdentity":func():return active and session==s,"track":func(type,payload):return tracker.track(type,payload)}):phase="DELIVERY FAILED";save();return
 driver=Driver.new();add_child(driver)
 driver.configure({"enabled":true,"sampleRate":1,"sessionId":s,"monitoringId":s,"buildId":"tracker-v2-godot-"+platform,"firstWindowMs":5000,"context":func():return {"phase":phase},"sink":admit})
 driver.monitor.mark_ready();driver.monitor.breadcrumb("probe:ready")
 for i in 10000:driver.monitor.report_error("Error","repeated fixture error","fixture")
 phase="Running / test window 5s (default 300s)";flush()
func admit(event: Dictionary) -> String:
 events.append(event);return delivery.accept(event)
func storm() -> void:
 if not is_instance_valid(driver):return
 var n=Time.get_ticks_usec()
 for i in 1000:driver.monitor.report_error("Error","storm-%d-%d"%[n,i],"fixture")
 phase="Error storm complete";flush()
func render() -> void:
 if not is_instance_valid(driver):return
 driver.monitor.report_render_fault("webgl_context_lost",0);driver.monitor.report_render_fault("webgl_context_restored",100);driver.monitor.report_render_fault("renderer_ready",150);flush()
func pause_ad() -> void:
 if is_instance_valid(driver):driver.monitor.pause("game:ad");phase="Paused ad";save()
func resume_ad() -> void:
 if is_instance_valid(driver):driver.monitor.resume("game:ad");phase="Resumed";save()
func flush() -> void:
 if is_instance_valid(driver):driver.monitor.flush()
 if is_instance_valid(delivery):delivery.flush()
 if tracker!=null:await tracker.flush()
 save()
func dispose() -> void:
 active=false
 if is_instance_valid(driver):driver.free();driver=null
 if is_instance_valid(delivery):delivery.dispose();delivery.free();delivery=null
 phase="Disposed";save()
func save() -> void:
 var count=0
 for e in events:if e.type=="_sdk_perf_window":count+=1
 var state={"phase":phase,"events":events,"history":history,"session":session,"context":context,"collecting":is_instance_valid(driver) and driver.monitor.is_collecting(),"acceptedByTracker":delivery.accepted_by_tracker if is_instance_valid(delivery) else 0,"pending":delivery.pending_count() if is_instance_valid(delivery) else 0,"dropped":delivery.dropped if is_instance_valid(delivery) else 0}
 if label:label.text="Godot %s / Existing Tracker\n%s\nwindows: %d captured: %d\naccepted: %d dropped: %d\ncollecting: %s"%[platform,phase,count,events.size(),state.acceptedByTracker,state.dropped,state.collecting]
 var f=FileAccess.open("user://performance.json",FileAccess.WRITE)
 if f:f.store_string(JSON.stringify(state,"  "));f.close()
