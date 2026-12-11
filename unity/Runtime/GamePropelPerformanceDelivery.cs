using System;
using System.Collections.Generic;
using System.IO;
using System.Security.Cryptography;
using System.Text;
using System.Threading.Tasks;

namespace GamePropel {
    /// <summary>Call Accept/Tick/Dispose on the owning thread. The original SDK owns event delivery.</summary>
    public sealed class GamePropelPerformanceDelivery : IDisposable {
        private static readonly object BudgetLock=new object();
        private readonly List<GamePropelPerformance.Event> queue=new List<GamePropelPerformance.Event>();
        private readonly Func<GamePropelPerformance.Event,Task<bool>> track;
        private readonly Func<bool> current;private readonly Func<double> now;private readonly string session,file;
        private bool busy,closed;public int AcceptedByTracker{get;private set;}public int Dropped{get;private set;}public int Pending=>queue.Count;
        private sealed class Budget{public string Day;public int Diagnostics,Errors,MinuteErrors;public long Minute;public Dictionary<string,int> Types=new Dictionary<string,int>();public HashSet<string> Keys=new HashSet<string>();}
        public GamePropelPerformanceDelivery(string directory,string scope,string sessionId,Func<GamePropelPerformance.Event,Task<bool>> track,Func<bool> isCurrentIdentity,Func<double> now=null){
            if(string.IsNullOrWhiteSpace(scope)||scope.Length>256||string.IsNullOrWhiteSpace(sessionId))throw new ArgumentException("Invalid performance identity");
            Directory.CreateDirectory(directory);file=Path.Combine(directory,Sha(scope)+".budget");session=sessionId;this.track=track??throw new ArgumentNullException(nameof(track));current=isCurrentIdentity??throw new ArgumentNullException(nameof(isCurrentIdentity));this.now=now??(()=>DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
        }
        public GamePropelPerformance.Admission Accept(GamePropelPerformance.Event e){
            if(closed||e.SessionId!=session)return GamePropelPerformance.Admission.Drop;
            if(queue.Exists(x=>x.Id==e.Id))return GamePropelPerformance.Admission.Accepted;
            if(queue.Count>=64)return GamePropelPerformance.Admission.Retry;queue.Add(e);return GamePropelPerformance.Admission.Accepted;
        }
        public void Tick(){_ = FlushAsync();}
        public async Task FlushAsync(){
            if(closed||busy)return;busy=true;
            try{for(int i=0;i<16&&!closed&&queue.Count>0;i++){
                var e=queue[0];bool ok=false;
                try{if(current()&&await Task.Run(()=>Reserve(e))&&!closed&&current())ok=await track(e);}catch{}
                if(closed)return;queue.Remove(e);if(ok)AcceptedByTracker++;else Dropped++;
            }}finally{busy=false;}
        }
        private bool Reserve(GamePropelPerformance.Event e){
            lock(BudgetLock){using(var guard=new FileStream(file+".lock",FileMode.OpenOrCreate,FileAccess.ReadWrite,FileShare.None)){
                string day=DateTimeOffset.FromUnixTimeMilliseconds((long)now()).UtcDateTime.ToString("yyyy-MM-dd");var s=new Budget{Day=day};
                if(File.Exists(file)){if(new FileInfo(file).Length>16384)return false;using(var r=new BinaryReader(File.OpenRead(file))){
                    if(r.ReadInt32()!=1)return false;s.Day=r.ReadString();s.Diagnostics=r.ReadInt32();s.Errors=r.ReadInt32();s.Minute=r.ReadInt64();s.MinuteErrors=r.ReadInt32();int n=r.ReadInt32();if(n<0||n>8)return false;for(int i=0;i<n;i++)s.Types.Add(r.ReadString(),r.ReadInt32());n=r.ReadInt32();if(n<0||n>64)return false;for(int i=0;i<n;i++)s.Keys.Add(r.ReadString());
                }}
                if(string.CompareOrdinal(s.Day,day)>0)return false;if(string.CompareOrdinal(s.Day,day)<0)s=new Budget{Day=day};
                if(s.Diagnostics<0||s.Errors<0||s.MinuteErrors<0)return false;
                Func<string,string> value=k=>e.Payload.TryGetValue(k,out var v)?Convert.ToString(v,System.Globalization.CultureInfo.InvariantCulture):"";
                string kind=value("fault_kind");bool error=e.Type=="_sdk_perf_fault"&&(kind=="error"||kind=="unhandledrejection");string type=error?"error":e.Type=="_sdk_perf_fault"?"render":e.Type;
                string signature=error?"error:"+kind+":"+value("fingerprint"):type=="_sdk_perf_window"?"window":type=="_sdk_perf_loading"?"loading:"+value("build_id")+":"+value("loading_name"):type=="render"?"render:"+value("build_id")+":"+kind:"env:"+value("build_id")+"|"+value("render_backend")+"|"+value("gl_version")+"|"+value("gpu_renderer")+"|"+value("antialias")+"|"+value("render_resolution");
                string key=Sha(signature);if(s.Keys.Contains(key))return false;long minute=(long)(now()/60000);if(minute>s.Minute){s.Minute=minute;s.MinuteErrors=0;}
                if(error){if(s.Errors>=20||s.MinuteErrors>=3)return false;s.Errors++;s.MinuteErrors++;}
                else{if(Array.IndexOf(new[]{"_sdk_perf_environment","_sdk_perf_window","_sdk_perf_loading","render"},type)<0)return false;int used=s.Types.TryGetValue(type,out var u)?u:0;if(used<0||s.Diagnostics>=24||used>=(type=="_sdk_perf_window"?1:4))return false;s.Diagnostics++;s.Types[type]=used+1;}
                s.Keys.Add(key);string tmp=file+".tmp";using(var f=new FileStream(tmp,FileMode.Create,FileAccess.Write,FileShare.None)){using(var w=new BinaryWriter(f,Encoding.UTF8,true)){w.Write(1);w.Write(s.Day);w.Write(s.Diagnostics);w.Write(s.Errors);w.Write(s.Minute);w.Write(s.MinuteErrors);w.Write(s.Types.Count);foreach(var p in s.Types){w.Write(p.Key);w.Write(p.Value);}w.Write(s.Keys.Count);foreach(var k in s.Keys)w.Write(k);}f.Flush(true);}
                if(File.Exists(file))File.Replace(tmp,file,null);else File.Move(tmp,file);return true;
            }}
        }
        private static string Sha(string s){using(var h=SHA256.Create()){var b=new StringBuilder();foreach(byte v in h.ComputeHash(Encoding.UTF8.GetBytes(s)))b.Append(v.ToString("x2"));return b.ToString();}}
        public void Dispose(){closed=true;Dropped+=queue.Count;queue.Clear();}
    }
}
