import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, copyFile, writeFile, readFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { homedir } from "node:os";
import { createHash } from "node:crypto";
const root=resolve(import.meta.dirname,".."),out=join(root,".build/performance/delivery"),url=process.argv[2];
if(!/^http:\/\/127\.0\.0\.1:\d+$/.test(url??""))throw Error("Pass the local performance fixture server URL");
const exec=promisify(execFile);
const run=async(tool,args)=>{const r=await exec(tool,args,{cwd:root,timeout:120000,maxBuffer:4*1024*1024});if(/SCRIPT ERROR|Parse Error/.test(r.stderr))throw Error(r.stderr);return r.stdout;};
await mkdir(out,{recursive:true});
const java=process.env.PERFORMANCE_JDK??"/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home";
const unity=process.env.PERFORMANCE_UNITY??join(homedir(),"Applications/Unity/6000.3.28f1/Unity.app/Contents");
const mono=join(unity,"Resources/Scripting/MonoBleedingEdge/bin");
const dotnet=process.env.PERFORMANCE_DOTNET??join(root,".build/tools/dotnet/dotnet");
const engine=join(unity,"PlaybackEngines/MacStandaloneSupport/Variations/mono/Managed");
const godot=process.env.GODOT_BIN??join(root,".build/tools/godot/Godot.app/Contents/MacOS/Godot");
const jar=process.env.PERFORMANCE_JSON_JAR??join(out,"json.jar");
// Test-only JVM substitute for Android's built-in org.json; never shipped in the SDK.
let jsonJar;
try { jsonJar=await readFile(jar); } catch(error) {
 if(error.code!=="ENOENT")throw error;
 const response=await fetch("https://repo.maven.apache.org/maven2/org/json/json/20240303/json-20240303.jar");
 if(!response.ok)throw Error(`Cannot fetch test org.json: ${response.status}`);
 jsonJar=Buffer.from(await response.arrayBuffer());
}
if(createHash("sha256").update(jsonJar).digest("hex")!=="3cf6cd6892e32e2b4c1c39e0f52f5248a2f5b37646fdfbb79a66b46b618414ed")throw Error("Test org.json checksum mismatch");
await writeFile(jar,jsonJar);
const project=join(out,"godot");await mkdir(join(project,"addons/gamealgo"),{recursive:true});
await writeFile(join(project,"project.godot"),'config_version=5\n[application]\nconfig/name="Performance delivery"\n');
for(const name of ["gamealgo_performance.gd","gamealgo_performance_delivery.gd"])await copyFile(join(root,"godot/addons/gamealgo",name),join(project,"addons/gamealgo",name));
await copyFile(join(root,"performance/tests/delivery-harness.gd"),join(project,"test.gd"));
const builds=await Promise.allSettled([
 run(join(java,"bin/javac"),["-source","8","-target","8","-Xlint:-options","-cp",jar,"-d",out,"android/src/main/java/com/gamealgo/sdk/GameAlgoPerformance.java","android/src/main/java/com/gamealgo/sdk/GameAlgoPerformanceDelivery.java","android/src/android/java/com/gamealgo/sdk/GameAlgoPerformanceHttpTransport.java","performance/tests/DeliveryHarness.java"]),
 run("swiftc",["-swift-version","5","ios/Sources/GameAlgoSDK/GameAlgoPerformance.swift","ios/Sources/GameAlgoSDK/GameAlgoPerformanceDelivery.swift","performance/tests/DeliveryHarness.swift","-o",join(out,"swift")]),
 run(dotnet,["build","performance/tests/DeliveryHarness.csproj","-o",join(out,"dotnet"),"--nologo"]),
 run(join(mono,"mcs"),["-langversion:latest","-target:library","-define:UNITY_5_3_OR_NEWER",`-r:${join(unity,"Resources/Scripting/MonoBleedingEdge/lib/mono/4.5/Facades/netstandard.dll")}`,...(["CoreModule","UnityWebRequestModule","JSONSerializeModule"].map(n=>`-r:${join(engine,`UnityEngine.${n}.dll`)}`)),`-out:${join(out,"unity-platform.dll")}`,"unity/Runtime/GamePropelPerformance.cs","unity/Runtime/GamePropelPerformanceDelivery.cs","unity/Runtime/GamePropelPerformanceHttpDelivery.cs"]),
]);
for(const r of builds)if(r.status==="rejected")throw r.reason;
const outcomes=await Promise.allSettled([
 run(join(java,"bin/java"),["-cp",`${out}:${jar}`,"com.gamealgo.sdk.DeliveryHarness",url]),
 run(join(out,"swift"),[url]),run(dotnet,[join(out,"dotnet/DeliveryHarness.dll"),url]),
 run("lua",["performance/tests/delivery-harness.lua",url]),
 run(godot,["--headless","--path",project,"--script","test.gd","--",url]),
]);
let failed=false;for(const r of outcomes){if(r.status==="rejected"){console.error(r.reason);failed=true;}else console.log(r.value.trim());}if(failed)process.exitCode=1;
