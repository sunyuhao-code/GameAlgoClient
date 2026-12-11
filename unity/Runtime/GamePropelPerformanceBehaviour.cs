using System;
using UnityEngine;

namespace GamePropel
{
    /// <summary>Explicitly add/configure this component. The normal SDK never creates it.</summary>
    public sealed class GamePropelPerformanceBehaviour : MonoBehaviour
    {
        public GamePropelPerformance Monitor { get; private set; }
        private bool subscribed;
        public void Configure(GamePropelPerformance.Options options)
        {
            if (options.FrameSource != "engine") throw new ArgumentException("Unity Update uses frameSource=engine");
            Unsubscribe(); Monitor?.Dispose(); Monitor = new GamePropelPerformance(options);
            enabled = Monitor.IsActive; Subscribe();
        }
        private void Update()
        {
            Monitor?.Frame();
            if (Monitor != null && !Monitor.IsActive) { Unsubscribe(); enabled = false; }
        }
        private void OnApplicationPause(bool paused) { if (paused) Monitor?.Pause("host:application"); else Monitor?.Resume("host:application"); }
        private void OnApplicationFocus(bool focused) { if (!focused) Monitor?.Pause("host:focus"); else Monitor?.Resume("host:focus"); }
        private void OnDisable() { Monitor?.Pause("host:component"); Unsubscribe(); }
        private void OnEnable() { Monitor?.Resume("host:component"); Subscribe(); }
        private void OnDestroy() { Unsubscribe(); Monitor?.Dispose(); }
        private void Subscribe() { if (!subscribed && Monitor != null && Monitor.IsActive && isActiveAndEnabled) { Application.logMessageReceived += OnLog; subscribed = true; Monitor.SetErrorObservation(true); } }
        private void Unsubscribe() { if (subscribed) Application.logMessageReceived -= OnLog; subscribed = false; }
        private void OnLog(string message, string stack, LogType type) { if (type == LogType.Error || type == LogType.Exception || type == LogType.Assert) Monitor?.ReportError(type.ToString(), message, stack); }
    }
}
