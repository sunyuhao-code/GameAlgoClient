// Build only; UI is driven through the Device panel. Embeds only the disposable SDK key.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync, readdirSync, existsSync } from "node:fs";
import { resolve, join } from "node:path";
import { homedir } from "node:os";
const root=resolve(import.meta.dirname,".."),kind=process.argv[2];
if(!["ios","android"].includes(kind))throw Error("Pass ios|android");
const c=JSON.parse(readFileSync(process.env.PERFORMANCE_DELIVERY_CONFIG??join(root,".build/performance/full/connection.json"),"utf8"));
if(!/^http:\/\/127\.0\.0\.1:\d+$/.test(c.baseUrl))throw Error("Only the local test server is allowed");
const config=JSON.stringify({baseUrl:c.baseUrl,gameKey:c.gameKey,runId:c.runId,gameId:c.gameId});
const output=join(root,".build/performance/full",kind);mkdirSync(output,{recursive:true});
const java=process.env.PERFORMANCE_JDK??"/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home";
const run=(tool,args)=>execFileSync(tool,args,{cwd:root,stdio:"inherit",env:{...process.env,JAVA_HOME:java}});
if(kind==="ios"){
 const app=join(output,"PerformanceDelivery.app");mkdirSync(app,{recursive:true});writeFileSync(join(app,"connection.json"),config);
 writeFileSync(join(app,"Info.plist"),`<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.gamepropel.performance.trackerios</string><key>CFBundleExecutable</key><string>PerformanceDelivery</string><key>CFBundleName</key><string>Perf Tracker</string><key>CFBundleVersion</key><string>1</string><key>CFBundleShortVersionString</key><string>1.0</string><key>CFBundlePackageType</key><string>APPL</string><key>MinimumOSVersion</key><string>15.0</string><key>UILaunchScreen</key><dict/><key>UIDeviceFamily</key><array><integer>1</integer><integer>2</integer></array><key>UIApplicationSceneManifest</key><dict><key>UIApplicationSupportsMultipleScenes</key><false/><key>UISceneConfigurations</key><dict/></dict><key>NSAppTransportSecurity</key><dict><key>NSAllowsArbitraryLoads</key><true/></dict></dict></plist>`);
 const sdk=execFileSync("xcrun",["--sdk","iphonesimulator","--show-sdk-path"],{encoding:"utf8"}).trim();
 run("xcrun",["swiftc","-emit-executable","-parse-as-library","-swift-version","5","-O","-sdk",sdk,"-target",`${process.arch}-apple-ios15.0-simulator`,...readdirSync(join(root,"ios/Sources/GameAlgoSDK")).filter(n=>n.endsWith(".swift")).map(n=>join(root,"ios/Sources/GameAlgoSDK",n)),"-F",join(root,"ios/GameAlgoScriptRuntime.xcframework/ios-arm64_x86_64-simulator"),"-framework","GameAlgoScriptRuntime","-Xlinker","-rpath","-Xlinker","@executable_path/Frameworks","performance/full/ios/App.swift","-o",join(app,"PerformanceDelivery")]);mkdirSync(join(app,"Frameworks"),{recursive:true});run("ditto",[join(root,"ios/GameAlgoScriptRuntime.xcframework/ios-arm64_x86_64-simulator/GameAlgoScriptRuntime.framework"),join(app,"Frameworks/GameAlgoScriptRuntime.framework")]);run("codesign",["--force","--sign","-",join(app,"Frameworks/GameAlgoScriptRuntime.framework")]);run("codesign",["--force","--sign","-",app]);console.log(app);
}else{
 const sdk=process.env.ANDROID_HOME??join(homedir(),"Library/Android/sdk"),build=join(sdk,"build-tools/35.0.0"),jar=join(sdk,"platforms/android-35/android.jar");
 for(const d of ["assets","classes","dex"])mkdirSync(join(output,d),{recursive:true});writeFileSync(join(output,"assets/connection.json"),config);
 const manifest=join(output,"AndroidManifest.xml"),apk=join(output,"performance-delivery.apk"),key=join(output,"debug.keystore");
 writeFileSync(manifest,`<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="com.gamepropel.performance.trackerandroid" android:versionCode="1" android:versionName="1.0"><uses-sdk android:minSdkVersion="24" android:targetSdkVersion="35"/><uses-permission android:name="android.permission.INTERNET"/><application android:label="Perf Tracker" android:debuggable="true" android:usesCleartextTraffic="true" android:theme="@android:style/Theme.Material.Light.NoActionBar"><activity android:name=".MainActivity" android:exported="true"><intent-filter><action android:name="android.intent.action.MAIN"/><category android:name="android.intent.category.LAUNCHER"/></intent-filter></activity></application></manifest>`);
 run(join(java,"bin/javac"),["-source","8","-target","8","-Xlint:-options","-cp",jar,"-d",join(output,"classes"),...readdirSync(join(root,"android/src/main/java/com/gamealgo/sdk")).filter(n=>n.endsWith(".java")).map(n=>join(root,"android/src/main/java/com/gamealgo/sdk",n)),"android/src/android/java/com/gamealgo/sdk/GameAlgoPerformanceFrameDriver.java","performance/full/android/MainActivity.java"]);
 const files=[];function walk(d){for(const f of readdirSync(d,{withFileTypes:true})){const p=join(d,f.name);if(f.isDirectory())walk(p);else if(p.endsWith(".class"))files.push(p);}}walk(join(output,"classes"));
 run(join(build,"d8"),["--lib",jar,"--min-api","24","--output",join(output,"dex"),...files]);run(join(build,"aapt2"),["link","--manifest",manifest,"-I",jar,"-A",join(output,"assets"),"-o",apk]);run("zip",["-j",apk,join(output,"dex/classes.dex")]);
 if(!existsSync(key))run(join(java,"bin/keytool"),["-genkeypair","-keystore",key,"-storepass","android","-keypass","android","-alias","androiddebugkey","-dname","CN=Disposable Performance Upload","-keyalg","RSA","-validity","30"]);
 run(join(build,"apksigner"),["sign","--ks",key,"--ks-pass","pass:android",apk]);console.log(apk);
}
