package com.gamealgo.sdk;

import org.json.*;
import java.net.*;
import java.io.*;
import java.nio.charset.StandardCharsets;
import java.util.*;

/** Android platform JSON/HTTP adapter; no legacy SDK client or queue. */
public final class GameAlgoPerformanceHttpTransport implements GameAlgoPerformanceDelivery.Transport {
    private final URL endpoint; private final String key;
    public GameAlgoPerformanceHttpTransport(String baseUrl,String gameKey,boolean allowLocalHttp) throws MalformedURLException {
        URL base=new URL(baseUrl);
        boolean local=Arrays.asList("localhost","127.0.0.1","[::1]").contains(base.getHost());
        if(base.getUserInfo()!=null||base.getQuery()!=null||base.getRef()!=null||!("https".equals(base.getProtocol())||(allowLocalHttp&&local&&"http".equals(base.getProtocol()))))throw new IllegalArgumentException("Performance endpoint must use HTTPS");
        if(gameKey==null||gameKey.isEmpty())throw new IllegalArgumentException("Missing performance game key");
        endpoint=new URL(baseUrl.replaceAll("/$","")+"/v1/performance/batch");key=gameKey;
    }
    public GameAlgoPerformanceDelivery.Reply send(String body) throws Exception {
        HttpURLConnection c=(HttpURLConnection)endpoint.openConnection();
        try {
            c.setRequestMethod("POST");c.setInstanceFollowRedirects(false);c.setConnectTimeout(10000);c.setReadTimeout(10000);c.setDoOutput(true);
            c.setRequestProperty("Content-Type","application/json");c.setRequestProperty("X-GameAlgo-Key",key);
            byte[] bytes=body.getBytes(StandardCharsets.UTF_8);c.setFixedLengthStreamingMode(bytes.length);
            try(OutputStream out=c.getOutputStream()){out.write(bytes);}
            int status=c.getResponseCode();long retry=0;try{retry=Long.parseLong(c.getHeaderField("Retry-After"))*1000;}catch(Exception ignored){}
            if(status<200||status>=300)return new GameAlgoPerformanceDelivery.Reply(status,0,null,retry);
            ByteArrayOutputStream out=new ByteArrayOutputStream();
            try(InputStream in=c.getInputStream()){byte[] buf=new byte[2048];int n;while((n=in.read(buf))!=-1){if(out.size()+n>16384)throw new IOException("Oversize performance ACK");out.write(buf,0,n);}}
            JSONObject ack=new JSONObject(out.toString("UTF-8"));JSONArray results=ack.getJSONArray("results");Map<String,String> parsed=new HashMap<>();
            for(int i=0;i<results.length();i++){JSONObject r=results.getJSONObject(i);String id=r.getString("id");if(parsed.containsKey(id))throw new IOException("Duplicate performance ACK");parsed.put(id,r.getString("status"));}
            return new GameAlgoPerformanceDelivery.Reply(status,ack.getInt("version"),parsed,retry);
        }finally{c.disconnect();}
    }
}
