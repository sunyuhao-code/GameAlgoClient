package com.gamealgo.sdk;
import java.io.*;
import java.nio.file.*;
import java.util.*;
import java.util.concurrent.atomic.*;
public final class DeliveryHarness {
 static int sequence;static long now=1800000000000L;
 static GameAlgoPerformance.Event event(String type,String session,String build,String kind,String fingerprint){Map<String,Object> p=new HashMap<>();p.put("build_id",build);p.put("fault_kind",kind);p.put("fingerprint",fingerprint);p.put("loading_name",build);return new GameAlgoPerformance.Event("e:"+(++sequence),type,session,p);}
 static void drain(GameAlgoPerformanceDelivery q)throws Exception{long end=System.nanoTime()+5_000_000_000L;while(q.pending()>0 && System.nanoTime()<end)Thread.sleep(1);if(q.pending()!=0)throw new AssertionError("drain deadline");}
 public static void main(String[] args)throws Exception{
  File dir=Files.createTempDirectory("perf-admission-").toFile();AtomicInteger seen=new AtomicInteger();
  for(int i=0;i<40;i++){now=1800000000000L+(i/3)*60000;String session="s"+i,b="b"+i;
   try(GameAlgoPerformanceDelivery q=new GameAlgoPerformanceDelivery(dir,"g/u",session,(t,p)->{seen.incrementAndGet();return true;},()->true,()->now)){
    q.accept(event("_sdk_perf_environment",session,b,"",""));q.accept(event("_sdk_perf_window",session,b,"",""));q.accept(event("_sdk_perf_loading",session,b,"",""));q.accept(event("_sdk_perf_fault",session,b,"webgl_context_lost",""));q.accept(event("_sdk_perf_fault",session,b,"error",b));drain(q);
   }
  }if(seen.get()!=33)throw new AssertionError("daily cap: "+seen);
  now+=86400000;
  try(GameAlgoPerformanceDelivery q=new GameAlgoPerformanceDelivery(dir,"g/u","new",(t,p)->{seen.incrementAndGet();return true;},()->true,()->now)){q.accept(event("_sdk_perf_window","new","b","",""));drain(q);}
  if(seen.get()!=34)throw new AssertionError("day reset");
  try(GameAlgoPerformanceDelivery q=new GameAlgoPerformanceDelivery(dir,"g/u","new",(t,p)->{throw new AssertionError("stale identity");},()->false,()->now)){q.accept(event("_sdk_perf_environment","new","b","",""));drain(q);if(q.dropped()!=1)throw new AssertionError("identity");}
  for(File f:dir.listFiles())f.delete();dir.delete();System.out.println("JAVA_ADMISSION_PASS: 33/day across 40 sessions, persistence, next day, identity");
 }
}
