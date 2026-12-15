using System;
using System.IO;
using GamePropel;

internal static class NativeHarness
{
    private static double Number(JsonObject value,string key,double fallback) => value[key] == null ? fallback : value[key].Value<double>();
    public static void Main(string[] args)
    {
        var fixture=JsonObject.Parse(File.ReadAllText(args[0]));var hashes=new JsonObject();var cases=new JsonObject();
        foreach(var key in (JsonArray)fixture["hashKeys"])hashes[key.Value<string>()]=(long)GamePropelPerformance.Hash(key.Value<string>());
        foreach(JsonObject item in (JsonArray)fixture["cases"]){
            var input=(JsonObject)item["options"];double now=0;
            var o=new GamePropelPerformance.Options {Enabled=input["enabled"]==null || input["enabled"].Value<bool>(),SampleRate=Number(input,"sampleRate",1),SessionId="session",MonitoringId=item.Value<string>("name"),BuildId="fixture",Now=()=>now,
                WallNow=()=>now,FaultSampleRate=Number(input,"faultSampleRate",1),EmitPartialWindows=input["emitPartialWindows"]!=null && input["emitPartialWindows"].Value<bool>(),FirstWindowMs=Number(input,"firstWindowMs",300000),WindowMs=Number(input,"windowMs",300000),MaxWindows=(int)Number(input,"maxWindows",1),MaxFaults=(int)Number(input,"maxFaults",20),SampleKey=input["sampleKey"]?.Value<string>()};
            Func<string,System.Collections.Generic.IDictionary<string,object>> fields = key => {var d=new System.Collections.Generic.Dictionary<string,object>();if(item[key] is JsonObject obj)foreach(var entry in obj)d[entry.Key]=entry.Value.Type==JsonType.String?(object)entry.Value.Value<string>():entry.Value.Type==JsonType.Boolean?(object)entry.Value.Value<bool>():entry.Value.Type==JsonType.Number?(object)entry.Value.Value<double>():null;return d;};
            o.Context=()=>fields("context");o.Snapshot=()=>fields("snapshot");var p=new GamePropelPerformance(o);
            foreach(JsonArray op in (JsonArray)item["ops"]){
                switch(op[0].Value<string>()){
                    case "frame":now=op[1].Value<double>();p.Frame(now);break;
                    case "frames":for(int i=0;i<=op[1].Value<int>();i++){now=i*op[2].Value<double>();p.Frame(now);}break;
                    case "breadcrumb":p.Breadcrumb(op[1].Value<string>());break;
                    case "render":p.ReportRenderFault(op[1].Value<string>(),op[2].Value<double>());break;
                    case "invalid":p.Frame(double.NaN);break;
                    case "clock":now=op[1].Value<double>();break;
                    case "scene":p.SetScene(op[1].Value<string>());break;
                    case "pause":p.Pause(op[1].Value<string>());break;
                    case "resume":p.Resume(op[1].Value<string>());break;
                    case "loadingStart":p.StartLoading(op[1].Value<string>());break;
                    case "loadingEnd":p.EndLoading(op[1].Value<string>());break;
                    case "ready":p.MarkReady();break;
                    case "error":for(int i=0;i<op[1].Value<int>();i++)p.ReportError(op[2].Value<string>(),op[3].Value<string>(),op[4].Value<string>());break;
                    case "flush":p.Flush();break;
                    default:throw new Exception("unknown operation");
                }
            }
            p.Dispose();var events=new JsonArray();foreach(var e in p.PendingEvents())events.Add(JsonValue.Parse(e.ToJson()));cases[item.Value<string>("name")]=events;
        }
        Console.WriteLine(new JsonObject {["hashes"]=hashes,["cases"]=cases}.ToString());
    }
}
