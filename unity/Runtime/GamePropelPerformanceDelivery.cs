using System;
using System.Collections.Generic;
using System.Globalization;
using System.Text;

namespace GamePropel {
    /// <summary>Independent queue; call Tick on the owning thread. Send must complete asynchronously.</summary>
    public sealed class GamePropelPerformanceDelivery : IDisposable {
        public sealed class Reply { public int Status, Version; public Dictionary<string,string> Results; public double RetryAfterMs; }
        private sealed class Item { public string Id, Json; public double Time; public int Attempts; }
        private readonly List<Item> queue=new List<Item>();
        private readonly string session,prefix;
        private readonly Action<string,Action<Reply>> send;
        private readonly Func<double> now;
        private readonly Random random=new Random();
        private bool busy,closed; private int failures,requestId; private double next;
        public int Delivered {get;private set;} public int Dropped {get;private set;} public int Pending => queue.Count;
        public GamePropelPerformanceDelivery(string userId,string contextId,string sessionId,string platform,Action<string,Action<Reply>> send,Func<double> now=null) {
            foreach(var value in new[]{userId,contextId,sessionId,platform})if(string.IsNullOrEmpty(value)||value.Length>256)throw new ArgumentException("Invalid performance identity");
            session=sessionId;this.send=send??throw new ArgumentNullException(nameof(send));this.now=now??(()=>DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
            prefix="{\"version\":1,\"userId\":"+Quote(userId)+",\"contextId\":"+Quote(contextId)+",\"platform\":"+Quote(platform)+",\"events\":[";
        }
        public GamePropelPerformance.Admission Accept(GamePropelPerformance.Event e) {
            if(closed)return GamePropelPerformance.Admission.Drop;
            var json=e.ToJson();DateTimeOffset time;
            if(e.SessionId!=session||Encoding.UTF8.GetByteCount(json)>4096||!DateTimeOffset.TryParse(e.OccurredAt,CultureInfo.InvariantCulture,DateTimeStyles.AssumeUniversal,out time)||now()-time.ToUnixTimeMilliseconds()>=86400000){Dropped++;return GamePropelPerformance.Admission.Drop;}
            var old=queue.Find(i=>i.Id==e.Id);if(old!=null)return old.Json==json?GamePropelPerformance.Admission.Accepted:GamePropelPerformance.Admission.Drop;
            Prune();if(queue.Count>=64)return GamePropelPerformance.Admission.Retry;
            queue.Add(new Item{Id=e.Id,Json=json,Time=time.ToUnixTimeMilliseconds()});return GamePropelPerformance.Admission.Accepted;
        }
        private void Prune(){if(busy)return;Dropped+=queue.RemoveAll(i=>now()-i.Time>=86400000||i.Attempts>=8);}
        public void Tick() {
            if(closed||busy||now()<next)return;Prune();if(queue.Count==0)return;
            var batch=queue.GetRange(0,Math.Min(16,queue.Count));foreach(var i in batch)i.Attempts++;
            var parts=new List<string>();foreach(var i in batch)parts.Add(i.Json);
            busy=true;int current=++requestId;
            Action<Reply> complete=reply=>{
                if(closed||!busy||current!=requestId)return;
                bool valid=reply!=null&&reply.Status>=200&&reply.Status<300&&reply.Version==1&&reply.Results!=null&&reply.Results.Count==batch.Count;
                if(valid)foreach(var i in batch){string status;if(!reply.Results.TryGetValue(i.Id,out status)||(status!="stored"&&status!="duplicate"&&status!="dropped")){valid=false;break;}}
                bool terminal=reply!=null&&reply.Status>=400&&reply.Status<500&&reply.Status!=408&&reply.Status!=425&&reply.Status!=429;
                if(valid||terminal){foreach(var i in batch){queue.Remove(i);if(valid&&reply.Results[i.Id]!="dropped")Delivered++;else Dropped++;}failures=0;next=now()+5000;}
                else{failures++;next=now()+Math.Max(Math.Min(300000,Math.Max(0,reply?.RetryAfterMs??0)),Math.Min(60000,1000*Math.Pow(2,Math.Min(failures-1,6)))*(.8+random.NextDouble()*.4));}
                busy=false;
            };
            try{send(prefix+string.Join(",",parts)+"]}",complete);}catch{complete(null);}
        }
        public void CancelInFlight(){if(busy){requestId++;busy=false;next=now()+1000;}}
        public void Dispose(){closed=true;requestId++;Dropped+=queue.Count;queue.Clear();}
        public static string Quote(string s){var b=new StringBuilder("\"");foreach(char c in s){if(c=='"'||c=='\\')b.Append('\\').Append(c);else if(c<32)b.Append("\\u").Append(((int)c).ToString("x4"));else b.Append(c);}return b.Append('"').ToString();}
    }
}
