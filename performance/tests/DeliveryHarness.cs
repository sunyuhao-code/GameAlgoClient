using System;
using System.IO;
using System.Collections.Generic;
using System.Threading.Tasks;
using GamePropel;
internal static class DeliveryHarness {
 static int seq;
 static GamePropelPerformance.Event Event(string type,string s,string b,string kind=""){return new GamePropelPerformance.Event("e:"+(++seq),type,s,new Dictionary<string,object>{{"build_id",b},{"loading_name",b},{"fault_kind",kind},{"fingerprint",b}});}
 static void Check(bool value){if(!value)throw new Exception("Admission contract failed");}
 static async Task Main(){string dir=Path.Combine(Path.GetTempPath(),Guid.NewGuid().ToString());int seen=0;double now=1800000000000;
 try{for(int i=0;i<40;i++){now=1800000000000+(i/3)*60000;string s="s"+i,b="b"+i;
  using(var q=new GamePropelPerformanceDelivery(dir,"g/u",s,e=>{seen++;return Task.FromResult(true);},()=>true,()=>now)){
   foreach(var e in new[]{Event("_sdk_perf_environment",s,b),Event("_sdk_perf_window",s,b),Event("_sdk_perf_loading",s,b),Event("_sdk_perf_fault",s,b,"webgl_context_lost"),Event("_sdk_perf_fault",s,b,"error")})q.Accept(e);await q.FlushAsync();Check(q.Pending==0);
  }}Check(seen==33);now+=86400000;
  using(var q=new GamePropelPerformanceDelivery(dir,"g/u","new",e=>{seen++;return Task.FromResult(true);},()=>true,()=>now)){q.Accept(Event("_sdk_perf_window","new","b"));await q.FlushAsync();}Check(seen==34);
  using(var q=new GamePropelPerformanceDelivery(dir,"g/u","new",e=>throw new Exception("stale identity"),()=>false,()=>now)){q.Accept(Event("_sdk_perf_environment","new","b"));await q.FlushAsync();Check(q.Dropped==1);}
  Console.WriteLine("UNITY_ADMISSION_PASS: 33/day across 40 sessions, persistence, next day, identity");
 }finally{if(Directory.Exists(dir))Directory.Delete(dir,true);}}
}
