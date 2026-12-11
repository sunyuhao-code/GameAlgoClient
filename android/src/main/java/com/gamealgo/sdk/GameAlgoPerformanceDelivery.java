package com.gamealgo.sdk;

import java.util.*;
import java.util.concurrent.*;
import java.util.function.LongSupplier;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;

/** Independent bounded delivery queue. HTTP runs on its own worker, never a frame callback. */
public final class GameAlgoPerformanceDelivery implements AutoCloseable {
    public interface Transport { Reply send(String body) throws Exception; }
    public static final class Reply {
        public final int status, version;
        public final Map<String,String> results;
        public final long retryAfterMs;
        public Reply(int status,int version,Map<String,String> results,long retryAfterMs) { this.status=status;this.version=version;this.results=results;this.retryAfterMs=retryAfterMs; }
    }
    private static final class Item { final String id,json; final long time; int attempts; Item(GameAlgoPerformance.Event e,long time){id=e.id;json=e.toJson();this.time=time;} }
    private final String session, prefix;
    private final Transport transport;
    private final LongSupplier clock;
    private final ArrayList<Item> queue=new ArrayList<>();
    private final ScheduledExecutorService worker=Executors.newSingleThreadScheduledExecutor(r->{Thread t=new Thread(r,"GameAlgoPerformanceDelivery");t.setDaemon(true);return t;});
    private boolean closed,busy;
    private long next,delivered,dropped;
    private int failures;
    public GameAlgoPerformanceDelivery(String user,String context,String session,String platform,Transport transport) { this(user,context,session,platform,transport,System::currentTimeMillis,true); }
    public GameAlgoPerformanceDelivery(String user,String context,String session,String platform,Transport transport,LongSupplier clock,boolean autoStart) {
        for(String s:new String[]{user,context,session,platform})if(s==null||s.isEmpty()||s.length()>256)throw new IllegalArgumentException("Invalid performance identity");
        this.session=session;this.transport=Objects.requireNonNull(transport);this.clock=clock;
        prefix="{\"version\":1,\"userId\":"+quote(user)+",\"contextId\":"+quote(context)+",\"platform\":"+quote(platform)+",\"events\":[";
        if(autoStart)worker.scheduleWithFixedDelay(this::flush,5,5,TimeUnit.SECONDS);
    }
    public synchronized GameAlgoPerformance.Admission accept(GameAlgoPerformance.Event event) {
        if(closed)return GameAlgoPerformance.Admission.DROP;
        long time;
        try { SimpleDateFormat f=new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'",Locale.ROOT);f.setTimeZone(TimeZone.getTimeZone("UTC"));time=f.parse(event.occurredAt).getTime(); }
        catch(Exception e){dropped++;return GameAlgoPerformance.Admission.DROP;}
        Item item=new Item(event,time);
        if(!session.equals(event.sessionId)||item.json.getBytes(StandardCharsets.UTF_8).length>4096||clock.getAsLong()-time>=86400000){dropped++;return GameAlgoPerformance.Admission.DROP;}
        for(Item old:queue)if(old.id.equals(item.id))return old.json.equals(item.json)?GameAlgoPerformance.Admission.ACCEPTED:GameAlgoPerformance.Admission.DROP;
        prune();if(queue.size()>=64)return GameAlgoPerformance.Admission.RETRY;queue.add(item);return GameAlgoPerformance.Admission.ACCEPTED;
    }
    private void prune(){if(busy)return;for(Iterator<Item> i=queue.iterator();i.hasNext();){Item e=i.next();if(clock.getAsLong()-e.time>=86400000||e.attempts>=8){i.remove();dropped++;}}}
    public synchronized CompletableFuture<Void> flush() {
        if(closed||busy||clock.getAsLong()<next)return CompletableFuture.completedFuture(null);
        prune();if(queue.isEmpty())return CompletableFuture.completedFuture(null);
        busy=true;List<Item> batch=new ArrayList<>(queue.subList(0,Math.min(16,queue.size())));
        for(Item i:batch)i.attempts++;
        return CompletableFuture.runAsync(()->{
            Reply reply=null;try{StringJoiner json=new StringJoiner(",",prefix,"]}");for(Item i:batch)json.add(i.json);reply=transport.send(json.toString());}catch(Exception ignored){}
            synchronized(this){
                if(closed){busy=false;return;}
                boolean success=reply!=null&&reply.status>=200&&reply.status<300&&reply.version==1&&reply.results!=null&&reply.results.size()==batch.size();
                if(success)for(Item i:batch)if(!Arrays.asList("stored","duplicate","dropped").contains(reply.results.get(i.id))){success=false;break;}
                boolean terminal=reply!=null&&reply.status>=400&&reply.status<500&&reply.status!=408&&reply.status!=425&&reply.status!=429;
                if(success||terminal){for(Item i:batch){queue.remove(i);if(success&&!"dropped".equals(reply.results.get(i.id)))delivered++;else dropped++;}failures=0;next=0;}
                else{failures++;long delay=(long)(Math.min(60000,1000L<<Math.min(failures-1,6))*(.8+Math.random()*.4));next=clock.getAsLong()+Math.max(delay,reply==null?0:Math.min(300000,Math.max(0,reply.retryAfterMs)));}
                busy=false;
            }
        },worker);
    }
    public synchronized int pending(){return queue.size();}
    public synchronized long delivered(){return delivered;}
    public synchronized long dropped(){return dropped;}
    @Override public synchronized void close(){closed=true;dropped+=queue.size();queue.clear();worker.shutdownNow();}
    public static String quote(String s){StringBuilder b=new StringBuilder("\"");for(char c:s.toCharArray()){if(c=='"'||c=='\\')b.append('\\').append(c);else if(c<32)b.append(String.format(Locale.ROOT,"\\u%04x",(int)c));else b.append(c);}return b.append('"').toString();}
}
