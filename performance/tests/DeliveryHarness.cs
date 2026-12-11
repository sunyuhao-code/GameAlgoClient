using System;
using System.Collections.Generic;
using System.Net;
using System.Text;
using System.Threading;
using GamePropel;
internal static class DeliveryHarness {
 public static void Main(string[] args) {
  // Managed contract host: Unity's real adapter uses UnityWebRequest on its main thread.
  using(var q=new GamePropelPerformanceDelivery("user","context","unity","android",(body,complete)=>{
   var reply=new GamePropelPerformanceDelivery.Reply();
   try{using(var http=new WebClient()){http.Encoding=Encoding.UTF8;http.Headers["Content-Type"]="application/json";http.Headers["X-GameAlgo-Key"]="ga_live_performance_e2e";
    var ack=JsonValue.Parse(http.UploadString(args[0]+"/v1/performance/batch",body));reply.Status=200;reply.Version=ack.Value<int>("version");reply.Results=new Dictionary<string,string>();foreach(var r in (JsonArray)ack["results"]){reply.Results.Add(r.Value<string>("id"),r.Value<string>("status"));if(r.Value<string>("status")=="dropped")Console.Error.WriteLine(r.ToString());}}}
   catch(WebException e){reply.Status=(int)((e.Response as HttpWebResponse)?.StatusCode??0);if(reply.Status!=503)Console.Error.WriteLine(e.ToString());e.Response?.Close();}
   complete(reply);
  })) {
   var o=new GamePropelPerformance.Options{Enabled=true,SampleRate=1,SessionId="unity",MonitoringId="unity",BuildId="perf-e2e-unity",Sink=q.Accept};
   var p=new GamePropelPerformance(o);p.MarkReady();p.Frame(0);p.Frame(16);p.Flush();
   for(int i=0;i<150&&q.Pending>0;i++){q.Tick();Thread.Sleep(100);}
   if(q.Pending!=0||q.Delivered!=3||q.Dropped!=0)throw new Exception("Unity managed delivery failed: pending="+q.Pending+", delivered="+q.Delivered+", dropped="+q.Dropped);
   Console.WriteLine("UNITY_DELIVERY_PASS");
  }
 }
}
