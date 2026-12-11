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
                FirstWindowMs=Number(input,"firstWindowMs",30000),WindowMs=Number(input,"windowMs",60000),MaxWindows=(int)Number(input,"maxWindows",20),MaxFaults=(int)Number(input,"maxFaults",4),SampleKey=input["sampleKey"]?.Value<string>()};
            var p=new GamePropelPerformance(o);
            foreach(JsonArray op in (JsonArray)item["ops"]){
                switch(op[0].Value<string>()){
                    case "frame":now=op[1].Value<double>();p.Frame(now);break;
                    case "frames":for(int i=0;i<=op[1].Value<int>();i++){now=i*op[2].Value<double>();p.Frame(now);}break;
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
