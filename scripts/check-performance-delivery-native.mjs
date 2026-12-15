import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, copyFile, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { homedir } from "node:os";
const root=resolve(import.meta.dirname,".."),out=join(root,".build/performance/delivery");
const exec=promisify(execFile);
const run=async(tool,args)=>{const task=exec(tool,args,{cwd:root,timeout:120000,maxBuffer:4*1024*1024});task.child.stderr.on("data",chunk=>{if(/SCRIPT ERROR|Parse Error/.test(String(chunk)))task.child.kill();});const r=await task;if(/SCRIPT ERROR|Parse Error/.test(r.stderr))throw Error(r.stderr);return r.stdout;};
await mkdir(out,{recursive:true});
const java=process.env.PERFORMANCE_JDK??"/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home";
const unity=process.env.PERFORMANCE_UNITY??join(homedir(),"Applications/Unity/6000.3.28f1/Unity.app/Contents");
const mono=join(unity,"Resources/Scripting/MonoBleedingEdge/bin");
const dotnet=process.env.PERFORMANCE_DOTNET??join(root,".build/tools/dotnet/dotnet");
const engine=join(unity,"PlaybackEngines/MacStandaloneSupport/Variations/mono/Managed");
const godot=process.env.GODOT_BIN??join(root,".build/tools/godot/Godot.app/Contents/MacOS/Godot");
const project=join(out,"godot");await mkdir(join(project,"addons/gamealgo"),{recursive:true});
await writeFile(join(project,"project.godot"),'config_version=5\n[application]\nconfig/name="Performance delivery"\n');
for(const name of ["gamealgo_performance.gd","gamealgo_performance_delivery.gd"])await copyFile(join(root,"godot/addons/gamealgo",name),join(project,"addons/gamealgo",name));
await copyFile(join(root,"performance/tests/delivery-harness.gd"),join(project,"test.gd"));
const builds=await Promise.allSettled([
 run(join(java,"bin/javac"),["-source","8","-target","8","-Xlint:-options","-d",out,"android/src/main/java/com/gamealgo/sdk/GameAlgoPerformance.java","android/src/main/java/com/gamealgo/sdk/GameAlgoPerformanceDelivery.java","performance/tests/DeliveryHarness.java"]),
 run("swiftc",["-swift-version","5","ios/Sources/GameAlgoSDK/GameAlgoPerformance.swift","ios/Sources/GameAlgoSDK/GameAlgoPerformanceDelivery.swift","performance/tests/DeliveryHarness.swift","-o",join(out,"swift")]),
 run(dotnet,["build","performance/tests/DeliveryHarness.csproj","-o",join(out,"dotnet"),"--nologo"]),
 run(join(mono,"mcs"),["-langversion:latest","-target:library","-define:UNITY_5_3_OR_NEWER",`-r:${join(unity,"Resources/Scripting/MonoBleedingEdge/lib/mono/4.5/Facades/netstandard.dll")}`,...(["CoreModule","UnityWebRequestModule","JSONSerializeModule"].map(n=>`-r:${join(engine,`UnityEngine.${n}.dll`)}`)),`-out:${join(out,"unity-platform.dll")}`,"unity/Runtime/GamePropelPerformance.cs","unity/Runtime/GamePropelPerformanceDelivery.cs","unity/Runtime/GamePropelPerformanceTrackerDelivery.cs"]),
]);
for(const r of builds)if(r.status==="rejected")throw r.reason;
const outcomes=await Promise.allSettled([
 run(join(java,"bin/java"),["-cp",out,"com.gamealgo.sdk.DeliveryHarness"]),
 run(join(out,"swift"),[]),run(dotnet,[join(out,"dotnet/DeliveryHarness.dll")]),
 run("lua",["performance/tests/delivery-harness.lua"]),
 run(godot,["--headless","--path",project,"--script","test.gd","--"]),
]);
let failed=false;for(const r of outcomes){if(r.status==="rejected"){console.error(r.reason);failed=true;}else console.log(r.value.trim());}if(failed)process.exitCode=1;
