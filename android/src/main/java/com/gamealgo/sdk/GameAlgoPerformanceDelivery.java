package com.gamealgo.sdk;

import java.io.*;
import java.nio.channels.*;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.text.SimpleDateFormat;
import java.util.*;
import java.util.concurrent.*;
import java.util.function.BooleanSupplier;
import java.util.function.LongSupplier;

/** Optional bounded admission bridge. The existing tracker owns HTTP, persistence and ACKs. */
public final class GameAlgoPerformanceDelivery implements AutoCloseable {
    public interface Tracker { boolean track(String type,Map<String,Object> payload) throws Exception; }
    private static final Object BUDGET_LOCK=new Object();
    private final ArrayDeque<GameAlgoPerformance.Event> queue=new ArrayDeque<>();
    private final ExecutorService worker=Executors.newSingleThreadExecutor(r->{Thread t=new Thread(r,"GameAlgoPerformanceAdmission");t.setDaemon(true);return t;});
    private final File file,lockFile;
    private final Tracker tracker;private final BooleanSupplier current;private final LongSupplier now;
    private final String session;
    private boolean closed,draining;private long accepted,dropped;
    public GameAlgoPerformanceDelivery(File directory,String scope,String session,Tracker tracker,BooleanSupplier isCurrentIdentity){this(directory,scope,session,tracker,isCurrentIdentity,System::currentTimeMillis);}
    public GameAlgoPerformanceDelivery(File directory,String scope,String session,Tracker tracker,BooleanSupplier isCurrentIdentity,LongSupplier clock){
        if(scope==null||scope.trim().isEmpty()||scope.length()>256||session==null||session.trim().isEmpty())throw new IllegalArgumentException("Invalid performance scope/session");
        this.session=session;this.tracker=Objects.requireNonNull(tracker);this.current=Objects.requireNonNull(isCurrentIdentity);this.now=clock;
        if(!directory.isDirectory()&&!directory.mkdirs())throw new IllegalArgumentException("Cannot create performance budget directory");
        String name=sha(scope);file=new File(directory,name+".budget");lockFile=new File(directory,name+".lock");
    }
    public synchronized GameAlgoPerformance.Admission accept(GameAlgoPerformance.Event e){
        if(closed||!session.equals(e.sessionId))return GameAlgoPerformance.Admission.DROP;
        if(queue.size()>=64)return GameAlgoPerformance.Admission.RETRY;
        for(GameAlgoPerformance.Event old:queue)if(old.id.equals(e.id))return GameAlgoPerformance.Admission.ACCEPTED;
        queue.add(e);if(!draining){draining=true;worker.execute(this::drain);}return GameAlgoPerformance.Admission.ACCEPTED;
    }
    private void drain(){
        for(;;){GameAlgoPerformance.Event e;synchronized(this){if(closed||queue.isEmpty()){draining=false;return;}e=queue.peek();}
            boolean ok=false;try{ok=current.getAsBoolean()&&reserve(e)&&!isClosed()&&current.getAsBoolean()&&tracker.track(e.type,e.payload);}catch(Exception ignored){}
            synchronized(this){if(closed){draining=false;return;}queue.remove(e);if(ok)accepted++;else dropped++;}
        }
    }
    private boolean reserve(GameAlgoPerformance.Event e)throws Exception{
        synchronized(BUDGET_LOCK){try(RandomAccessFile lock=new RandomAccessFile(lockFile,"rw");FileLock held=lock.getChannel().lock()){
            Properties s=new Properties();if(file.exists()){if(file.length()>16384)return false;try(InputStream in=new FileInputStream(file)){s.load(in);}if(!s.containsKey("day"))return false;}
            SimpleDateFormat format=new SimpleDateFormat("yyyy-MM-dd",Locale.ROOT);format.setTimeZone(TimeZone.getTimeZone("UTC"));String day=format.format(new Date(now.getAsLong())),old=s.getProperty("day",day);
            if(old.compareTo(day)>0)return false;if(old.compareTo(day)<0)s.clear();s.setProperty("day",day);
            String kind=String.valueOf(e.payload.get("fault_kind"));boolean error=e.type.equals("_sdk_perf_fault")&&(kind.equals("error")||kind.equals("unhandledrejection"));
            String type=error?"error":e.type.equals("_sdk_perf_fault")?"render":e.type;
            String signature=error?"error:"+kind+":"+e.payload.get("fingerprint"):
                type.equals("_sdk_perf_window")?"window":type.equals("_sdk_perf_loading")?"loading:"+e.payload.get("build_id")+":"+e.payload.get("loading_name"):
                type.equals("render")?"render:"+e.payload.get("build_id")+":"+kind:"env:"+Arrays.asList(e.payload.get("build_id"),e.payload.get("render_backend"),e.payload.get("gl_version"),e.payload.get("gpu_renderer"),e.payload.get("antialias"),e.payload.get("render_resolution"));
            String key="key."+sha(signature);if(s.containsKey(key))return false;
            long minute=now.getAsLong()/60000,oldMinute=number(s,"minute");if(minute>oldMinute){s.setProperty("minute",Long.toString(minute));s.setProperty("minuteErrors","0");}
            if(error){if(number(s,"errors")>=20||number(s,"minuteErrors")>=3)return false;increment(s,"errors");increment(s,"minuteErrors");}
            else{if(!Arrays.asList("_sdk_perf_environment","_sdk_perf_window","_sdk_perf_loading","render").contains(type))return false;
                if(number(s,"diagnostics")>=24||number(s,type)>=(type.equals("_sdk_perf_window")?1:4))return false;increment(s,"diagnostics");increment(s,type);}
            s.setProperty(key,"1");File tmp=new File(file.getPath()+".tmp");try(FileOutputStream out=new FileOutputStream(tmp)){s.store(out,"Performance daily admission");out.getFD().sync();}
            if(!tmp.renameTo(file)){tmp.delete();throw new IOException("Cannot commit performance budget");}return true;
        }}
    }
    private static long number(Properties s,String key){long n=Long.parseLong(s.getProperty(key,"0"));if(n<0)throw new IllegalArgumentException("Corrupt performance budget");return n;}
    private static void increment(Properties s,String k){s.setProperty(k,Long.toString(number(s,k)+1));}
    private static String sha(String s){try{StringBuilder b=new StringBuilder();for(byte v:MessageDigest.getInstance("SHA-256").digest(s.getBytes(StandardCharsets.UTF_8)))b.append(String.format(Locale.ROOT,"%02x",v&255));return b.toString();}catch(Exception e){throw new IllegalStateException(e);}}
    private synchronized boolean isClosed(){return closed;}
    public synchronized int pending(){return queue.size();}
    public synchronized long acceptedByTracker(){return accepted;}
    public synchronized long dropped(){return dropped;}
    @Override public synchronized void close(){closed=true;dropped+=queue.size();queue.clear();worker.shutdownNow();}
}
