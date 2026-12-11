using System;
using System.Linq;
using System.Reflection;
using GamePropel;
using UnityEngine;

internal static class PerformanceTests
{
    private static void Check(bool value, string message) { if (!value) throw new Exception("Performance: " + message); }
    private static void Invoke(object target, string method, params object[] args) =>
        target.GetType().GetMethod(method, BindingFlags.NonPublic | BindingFlags.Instance).Invoke(target, args);
    internal static void Run()
    {
        double now = 0;
        var options = new GamePropelPerformance.Options { SessionId = "test", BuildId = "fixture", MonitoringId = "test", SampleRate = 1, Now = () => now };
        var driver = new GamePropelPerformanceBehaviour();
        driver.Configure(options);
        Check(!driver.Monitor.IsActive && Application.LogListenerCount == 0, "default-off driver has no hooks");
        options.Enabled = true; driver.Configure(options);
        // Inspect short lifecycle windows explicitly; production defaults omit them.
        options.EmitPartialWindows = true; options.MaxWindows = 8; driver.Configure(options);
        Check(driver.enabled && Application.LogListenerCount == 1, "explicit configuration attaches one hook");
        Invoke(driver, "Update"); now = 16; Invoke(driver, "Update");
        Application.EmitLog("ignored", LogType.Log);
        Application.EmitLog("failure", LogType.Error);
        driver.Monitor.Pause("game:ad"); Invoke(driver, "OnApplicationPause", true);
        Invoke(driver, "OnApplicationPause", false);
        Check(!driver.Monitor.IsCollecting, "app resume cannot override game pause");
        driver.Monitor.Resume("game:ad");
        driver.enabled = false; Invoke(driver, "OnDisable");
        Check(Application.LogListenerCount == 0 && !driver.Monitor.IsCollecting, "disabled component detaches and pauses");
        driver.enabled = true; Invoke(driver, "OnEnable"); Invoke(driver, "OnEnable");
        Check(Application.LogListenerCount == 1 && driver.Monitor.IsCollecting, "enable is idempotent");
        now = 1000; Invoke(driver, "Update"); now = 1016; Invoke(driver, "Update");
        Invoke(driver, "OnDestroy");
        Check(Application.LogListenerCount == 0 && !driver.Monitor.IsActive, "destroy disposes all hooks");
        var windows = driver.Monitor.PendingEvents().Where(e => e.Type == "_sdk_perf_window").ToArray();
        Check(windows.Sum(e => Convert.ToInt64(e.Payload["runtime_error_count"])) == 1, "only error logs are counted");
        Check(windows.All(e => (bool)e.Payload["runtime_errors_available"]), "observer capability is recorded");
        Check(windows.Sum(e => Convert.ToDouble(e.Payload["interval_sum_ms"])) == 32, "background gap is excluded");

        options.EmitPartialWindows = false; options.MaxWindows = 1; options.FirstWindowMs = 1; driver.Configure(options);
        now = 2000; Invoke(driver, "Update"); now = 2016; Invoke(driver, "Update");
        Check(driver.enabled && Application.LogListenerCount == 1 && !driver.Monitor.IsCollecting, "window exhaustion retains fault observation");
        Application.EmitLog("post-window failure", LogType.Error);
        Check(driver.Monitor.PendingEvents().Any(e => e.Type == "_sdk_perf_fault"), "post-window errors remain observable");
        driver.Configure(options);
        Check(driver.enabled && Application.LogListenerCount == 1, "new session can restart an exhausted driver");
        Invoke(driver, "OnDestroy");
        Console.WriteLine("Performance component lifecycle checks passed");
    }
}
