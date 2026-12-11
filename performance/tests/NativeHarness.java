package com.gamealgo.sdk;
import java.nio.file.*;
import java.nio.charset.StandardCharsets;
import java.util.*;

/** Fixture parser is test-only; the performance implementation compiles without it. */
public final class NativeHarness {
    @SuppressWarnings("unchecked") public static void main(String[] args) throws Exception {
        Map<String,Object> fixture=(Map<String,Object>)GameAlgoJson.parse(new String(Files.readAllBytes(Paths.get(args[0])),StandardCharsets.UTF_8));
        Map<String,Object> output=new LinkedHashMap<>(), hashes=new LinkedHashMap<>(), cases=new LinkedHashMap<>();
        for(Object key:(List<Object>)fixture.get("hashKeys")) hashes.put((String)key,GameAlgoPerformance.hash((String)key));
        for(Object raw:(List<Object>)fixture.get("cases")) {
            Map<String,Object> item=(Map<String,Object>)raw, input=(Map<String,Object>)item.get("options");
            final double[] now={0}; GameAlgoPerformance.Options o=new GameAlgoPerformance.Options();
            o.enabled=!Boolean.FALSE.equals(input.get("enabled"));o.sampleRate=num(input,"sampleRate",1);o.sessionId="session";o.monitoringId=(String)item.get("name");o.buildId="fixture";o.now=()->now[0];
            o.wallNow=()->(long)now[0];o.faultSampleRate=num(input,"faultSampleRate",1);o.emitPartialWindows=Boolean.TRUE.equals(input.get("emitPartialWindows"));
            o.firstWindowMs=num(input,"firstWindowMs",300000);o.windowMs=num(input,"windowMs",300000);o.maxWindows=(int)num(input,"maxWindows",1);o.maxFaults=(int)num(input,"maxFaults",20);o.sampleKey=(String)input.get("sampleKey");
            o.context=()->(Map<String,Object>)item.get("context");o.snapshot=()->(Map<String,Object>)item.get("snapshot");
            GameAlgoPerformance p=new GameAlgoPerformance(o);
            for(Object operation:(List<Object>)item.get("ops")) {
                List<Object> op=(List<Object>)operation;String kind=(String)op.get(0);
                switch(kind) {
                    case "frame":now[0]=((Number)op.get(1)).doubleValue();p.frame(now[0]);break;
                    case "frames":for(int i=0;i<=((Number)op.get(1)).intValue();i++){now[0]=i*((Number)op.get(2)).doubleValue();p.frame(now[0]);}break;
                    case "breadcrumb":p.breadcrumb((String)op.get(1));break;
                    case "render":p.reportRenderFault((String)op.get(1),((Number)op.get(2)).doubleValue());break;
                    case "invalid":p.frame(Double.NaN);break;
                    case "clock":now[0]=((Number)op.get(1)).doubleValue();break;
                    case "scene":p.setScene((String)op.get(1));break;
                    case "pause":p.pause((String)op.get(1));break;
                    case "resume":p.resume((String)op.get(1));break;
                    case "loadingStart":p.startLoading((String)op.get(1));break;
                    case "loadingEnd":p.endLoading((String)op.get(1));break;
                    case "ready":p.markReady();break;
                    case "error":for(int i=0;i<((Number)op.get(1)).intValue();i++)p.reportError((String)op.get(2),(String)op.get(3),(String)op.get(4));break;
                    case "flush":p.flush();break;
                    default:throw new AssertionError(kind);
                }
            }
            p.close();List<Object> events=new ArrayList<>();for(GameAlgoPerformance.Event e:p.pendingEvents())events.add(GameAlgoJson.parse(e.toJson()));cases.put((String)item.get("name"),events);
        }
        output.put("hashes",hashes);output.put("cases",cases);System.out.println(GameAlgoJson.stringify(output));
    }
    private static double num(Map<String,Object> m,String k,double fallback){return m.containsKey(k)?((Number)m.get(k)).doubleValue():fallback;}
}
