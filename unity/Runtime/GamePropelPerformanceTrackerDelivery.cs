#if UNITY_5_3_OR_NEWER
using System;
using System.IO;
using System.Threading.Tasks;
using UnityEngine;
namespace GamePropel {
    /// <summary>Optional bridge component. Configure with the public SDK tracker callback.</summary>
    public sealed class GamePropelPerformanceTrackerDelivery : MonoBehaviour {
        public GamePropelPerformanceDelivery Delivery{get;private set;}
        public void Configure(string scope,string sessionId,Func<GamePropelPerformance.Event,Task<bool>> track,Func<bool> isCurrentIdentity){
            Delivery?.Dispose();Delivery=new GamePropelPerformanceDelivery(Path.Combine(Application.persistentDataPath,"gamepropel-perf-budget"),scope,sessionId,track,isCurrentIdentity);
        }
        private void Update(){Delivery?.Tick();}
        private void OnDestroy(){Delivery?.Dispose();}
    }
}
#endif
