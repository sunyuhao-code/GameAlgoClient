package com.gamealgo.sdk;
import java.util.concurrent.*;
public final class DeliveryHarness {
 public static void main(String[] args)throws Exception{
  GameAlgoPerformanceHttpTransport http=new GameAlgoPerformanceHttpTransport(args[0],"ga_live_performance_e2e",true);
  try(GameAlgoPerformanceDelivery delivery=new GameAlgoPerformanceDelivery("user","context","java","android",http,System::currentTimeMillis,false)){
   GameAlgoPerformance.Options o=new GameAlgoPerformance.Options();o.enabled=true;o.sampleRate=1;o.sessionId="java";o.monitoringId="java";o.buildId="perf-e2e-java";o.sink=delivery::accept;
   GameAlgoPerformance p=new GameAlgoPerformance(o);p.markReady();p.frame(0);p.frame(16);p.flush();
   for(int i=0;i<150&&delivery.pending()>0;i++){delivery.flush().get(12,TimeUnit.SECONDS);Thread.sleep(100);}
   if(delivery.pending()!=0||delivery.delivered()!=3||delivery.dropped()!=0)throw new AssertionError("Java delivery failed: "+delivery.pending()+" / "+delivery.delivered()+" / "+delivery.dropped());
   System.out.println("JAVA_DELIVERY_PASS");
  }
 }
}
