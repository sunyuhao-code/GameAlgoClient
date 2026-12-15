package com.gamepropel.performance.nativeprobe;

import android.app.Activity;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.widget.*;
import com.gamealgo.sdk.GameAlgoPerformance;
import com.gamealgo.sdk.GameAlgoPerformanceFrameDriver;
import org.json.*;
import java.io.File;
import java.io.FileOutputStream;
import java.lang.ref.WeakReference;
import java.nio.charset.StandardCharsets;
import java.util.*;

public final class MainActivity extends Activity {
    GameAlgoPerformance monitor;
    GameAlgoPerformanceFrameDriver driver;
    final Handler handler = new Handler(Looper.getMainLooper());
    JSONArray records = new JSONArray(), history = new JSONArray(), checks = new JSONArray();
    String phase = "Ready";
    int run;
    TextView label;
    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        LinearLayout box = new LinearLayout(this); box.setOrientation(LinearLayout.VERTICAL); box.setPadding(32, 60, 32, 32);
        TextView title = new TextView(this); title.setText("Native Android Performance"); title.setTextSize(24); box.addView(title);
        label = new TextView(this); label.setTextSize(17); box.addView(label);
        add(box,"Run suite",this::suite); add(box,"Start lifecycle",() -> {run++; phase="Lifecycle running"; start(5000,20); save();});
        add(box,"Pause ad",() -> {monitor.pause("game:ad"); phase="Ad paused";save();});
        add(box,"Resume ad",() -> {monitor.resume("game:ad");phase="Ad resumed";save();});
        add(box,"Flush",() -> {monitor.flush();save();});
        add(box,"Dispose",() -> {run++;if(driver!=null)driver.close();phase="Disposed";save();});
        setContentView(box);
        handler.post(new Runnable() { public void run() { save(); handler.postDelayed(this,500); } });
    }
    void add(LinearLayout box,String text,Runnable action) { Button b=new Button(this);b.setText(text);b.setContentDescription(text);b.setOnClickListener(v->action.run());box.addView(b,new LinearLayout.LayoutParams(-1,140)); }
    void start(double first,int max) {
        if(driver!=null)driver.close(); if(records.length()>0)history.put(records); records=new JSONArray();
        GameAlgoPerformance.Options o=new GameAlgoPerformance.Options();o.enabled=true;o.sampleRate=1;o.sessionId="simulator-session";o.buildId="performance-probe";
        o.frameSource="display";o.firstWindowMs=first;o.windowMs=10000;o.maxWindows=max;
        o.sink=e->{try{records.put(new JSONObject(e.toJson()));}catch(JSONException ex){throw new RuntimeException(ex);}return GameAlgoPerformance.Admission.ACCEPTED;};
        monitor=new GameAlgoPerformance(o);driver=new GameAlgoPerformanceFrameDriver(monitor);driver.resume();monitor.markReady();
    }
    double total(String key) { double n=0;for(int i=0;i<records.length();i++)n+=records.optJSONObject(i).optJSONObject("payload").optDouble(key,0);return n; }
    void check(String name,boolean passed) { try{checks.put(new JSONObject().put("name",name).put("passed",passed));save();}catch(JSONException e){throw new RuntimeException(e);} }
    void after(long ms,Runnable action) {int expected=run;handler.postDelayed(()->{if(run==expected)action.run();},ms);}
    void suite() {
        run++;checks=new JSONArray();phase="Suite: real Choreographer";start(1000,20);
        after(2000,()->{
            monitor.flush();check("real_display_frames",total("interval_count")>20);
            try{Thread.sleep(250);}catch(InterruptedException ignored){}
            after(300,()->{
                monitor.flush();check("real_stall_recorded",total("over_100ms_count")>=1);monitor.setScene("battle");monitor.pause("game:ad");int before=records.length();
                after(700,()->{
                    check("ad_pause_stops_collection",!monitor.isCollecting()&&records.length()==before);monitor.resume("game:ad");double count=total("interval_count");
                    after(1000,()->{
                        monitor.flush();check("ad_resume_restarts_frames",total("interval_count")>count);driver.close();int closed=records.length();
                        after(700,()->{
                            check("disposed_no_more_records",records.length()==closed&&!monitor.isActive());start(250,1);
                            after(800,()->{
                                check("window_budget_stops_capture",monitor.isBudgetExhausted()&&!monitor.isActive());driver.close();
                                ArrayList<WeakReference<GameAlgoPerformanceFrameDriver>> refs=new ArrayList<>();
                                for(int i=0;i<200;i++){
                                    GameAlgoPerformance.Options o=new GameAlgoPerformance.Options();o.enabled=true;o.sampleRate=1;o.sessionId="churn";o.buildId="probe";o.frameSource="display";
                                    GameAlgoPerformanceFrameDriver d=new GameAlgoPerformanceFrameDriver(new GameAlgoPerformance(o));d.resume();d.close();refs.add(new WeakReference<>(d));
                                }
                                System.gc();after(500,()->{int retained=0;for(WeakReference<?> ref:refs)if(ref.get()!=null)retained++;check("200_drivers_released",retained==0);
                                    boolean pass=true;for(int i=0;i<checks.length();i++)pass&=checks.optJSONObject(i).optBoolean("passed");phase=pass?"SUITE PASS":"SUITE FAIL";save();});
                            });
                        });
                    });
                });
            });
        });
    }
    @Override public void onPause(){if(driver!=null)driver.pause();save();super.onPause();}
    @Override public void onResume(){super.onResume();if(driver!=null)driver.resume();save();}
    @Override public void onDestroy(){handler.removeCallbacksAndMessages(null);if(driver!=null)driver.close();super.onDestroy();}
    void save() {
        try{
            boolean active=monitor!=null&&monitor.isActive(),collecting=monitor!=null&&monitor.isCollecting();
            JSONObject state=new JSONObject().put("phase",phase).put("checks",checks).put("events",records).put("history",history).put("active",active).put("collecting",collecting).put("time",System.currentTimeMillis()/1000.0);
            if(label!=null)label.setText(phase+"\nchecks: "+checks.length()+" | events: "+records.length()+"\nactive: "+active+" | collecting: "+collecting);
            try(FileOutputStream out=new FileOutputStream(new File(getFilesDir(),"performance.json"))){out.write(state.toString(2).getBytes(StandardCharsets.UTF_8));}
        }catch(Exception e){android.util.Log.e("PerformanceProbe","save failed",e);}
    }
}
