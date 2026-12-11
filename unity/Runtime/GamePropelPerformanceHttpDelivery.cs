#if UNITY_5_3_OR_NEWER
using System;
using System.Collections;
using System.Collections.Generic;
using System.Globalization;
using System.Text;
using UnityEngine;
using UnityEngine.Networking;

namespace GamePropel {
    /// <summary>Add explicitly, then Configure. No existing SDK state or lifecycle is modified.</summary>
    public sealed class GamePropelPerformanceHttpDelivery : MonoBehaviour {
        [Serializable] private sealed class Result { public string id = ""; public string status = ""; }
        [Serializable] private sealed class Ack { public int version = 0; public Result[] results = new Result[0]; }
        public GamePropelPerformanceDelivery Delivery {get;private set;}
        private string endpoint,key; private UnityWebRequest request;
        public void Configure(string baseUrl,string gameKey,string userId,string contextId,string sessionId,string platform,bool allowLocalHttp=false) {
            var uri=new Uri(baseUrl);bool local=uri.Host=="localhost"||uri.Host=="127.0.0.1"||uri.Host=="[::1]"||uri.Host=="::1";
            if(!string.IsNullOrEmpty(uri.UserInfo)||!string.IsNullOrEmpty(uri.Query)||!string.IsNullOrEmpty(uri.Fragment)||!(uri.Scheme=="https"||(allowLocalHttp&&local&&uri.Scheme=="http"))||string.IsNullOrEmpty(gameKey))throw new ArgumentException("Invalid performance HTTPS endpoint/key");
            StopAllCoroutines();request?.Abort();request?.Dispose();request=null;Delivery?.Dispose();endpoint=baseUrl.TrimEnd('/')+"/v1/performance/batch";key=gameKey;
            Delivery=new GamePropelPerformanceDelivery(userId,contextId,sessionId,platform,(body,complete)=>StartCoroutine(Send(body,complete)));
        }
        private void Update(){Delivery?.Tick();}
        private IEnumerator Send(string body,Action<GamePropelPerformanceDelivery.Reply> complete) {
            using(var r=new UnityWebRequest(endpoint,"POST")) {
                request=r;r.uploadHandler=new UploadHandlerRaw(Encoding.UTF8.GetBytes(body));r.downloadHandler=new DownloadHandlerBuffer();r.timeout=10;r.redirectLimit=0;
                r.SetRequestHeader("Content-Type","application/json");r.SetRequestHeader("X-GameAlgo-Key",key);
                yield return r.SendWebRequest();
                var reply=new GamePropelPerformanceDelivery.Reply{Status=(int)r.responseCode};
                double retry;if(double.TryParse(r.GetResponseHeader("Retry-After"),NumberStyles.Float,CultureInfo.InvariantCulture,out retry))reply.RetryAfterMs=retry*1000;
                try {
                    if(r.downloadHandler.data.Length<=16384){var ack=JsonUtility.FromJson<Ack>(r.downloadHandler.text);if(ack!=null){reply.Version=ack.version;reply.Results=new Dictionary<string,string>();foreach(var row in ack.results??new Result[0])reply.Results.Add(row.id,row.status);}}
                }catch{reply.Version=0;reply.Results=null;}
                request=null;complete(reply);
            }
        }
        private void OnDisable(){StopAllCoroutines();request?.Abort();request?.Dispose();request=null;Delivery?.CancelInFlight();}
        private void OnDestroy(){Delivery?.Dispose();request?.Abort();request?.Dispose();request=null;}
    }
}
#endif
