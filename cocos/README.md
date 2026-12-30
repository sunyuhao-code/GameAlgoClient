# GameGrowth Cocos Creator 3.x SDK (`@gamepropel/sdk-cocos`)

`@gamepropel/sdk-cocos` 为 **Cocos Creator 3.x（3.6+ / 3.8.x）** 提供一套统一的 TypeScript / ESM 接入入口，自动按导出目标路由到对应平台实现：

| Cocos 导出目标 | `target` | 底层实现 | 远程配置 & 实验 | 埋点 & 激励视频 | L1 云存档 & 排行榜 | 联机对战 | 远程策略脚本 |
| --- | --- | --- | :---: | :---: | :---: | :---: | :---: |
| **TapTap H5 / Web** | `taptap-h5` / `web` | `@gamepropel/sdk-taptap-h5` | ✅ | ✅ | ✅ | ✅ | 按需注入 |
| **微信小游戏** | `wechat` | `@gamepropel/sdk-wechat` | ✅ | ✅ | ✅ | ✅（自动适配 `wx.connectSocket`） | ❌ |
| **抖音小游戏** | `douyin` | `@gamepropel/sdk-douyin` | ✅ | ✅ | ✅ | ✅（自动适配 `tt.connectSocket`） | ❌ |
| **原生 Android (JSB)** | `android` | 原生 Android SDK + JSB 桥 | ✅ | ✅（广告需接聚合适配器） | ✅（同步原生身份） | ✅（同步原生身份） | ✅（Rust） |
| **原生 iOS (JSB)** | `ios` | 原生 iOS SDK + JSB 桥 | ✅ | ✅（广告需接聚合适配器） | ✅（同步原生身份） | ✅（同步原生身份） | ✅（Rust） |

所有平台均保留真实操作系统/宿主 `platform`（`web` / `wechat` / `douyin` / `android` / `ios`），并通过 `device.runtime = "cocos"` 与 `device.cocosVersion` 标识引擎信息。

---

## 1. 安装

在 Cocos Creator 3.x 项目根目录安装：

```bash
npm install @gamepropel/sdk-cocos
```

---

## 2. 快速接入（全平台统一 TypeScript 代码）

> 国内 TapTap H5 暂保留 `https://game-algo-sdk.dictapis.cn`；其他国内目标使用 `https://gamegrowth.dirichlet.cn`，海外使用 `https://gamegrowth.dirichlet.ai`。

```ts
import { _decorator, Component, game, native, sys, VERSION } from "cc";
import { GamePropelCocosClient, connectRoom, defineJsonRoomProtocol } from "@gamepropel/sdk-cocos";

const sdk = GamePropelCocosClient.init({
  baseUrl: "https://gamegrowth.dirichlet.cn",
  gameKey: "ga_live_your_key",
  experimentIntegrationVersion: 1,
  // 推荐传入 'cc' 的 sys/game/native/VERSION，避免依赖全局 cc 挂载
  cocos: { sys, game, native, version: VERSION },
});

await sdk.waitForReady(5_000);

// 1. 远程配置 & 参数实验
const speed = sdk.executor("difficulty").number("enemySpeed", 1.0);
const enableBoss = sdk.config.bool("features.bossMode", false);

// 2. 埋点 & 经济体系
sdk.tracker.setPage("battle", { phase: "mid" });
sdk.tracker.trackLevelStart({ level_id: "lv_1", speed });
sdk.trackCurrencyGain("gold", 100, "gameplay", 250);
sdk.tracker.trackLevelEnd({ level_id: "lv_1", result: "win" });

// 3. 激励视频广告
// - TapTap H5 / Web（v2.0.0+）：直接调用原生 tap.createRewardedVideoAd()，在回调里调用纯埋点接口：
//   - 入口露出：sdk.trackAdOffer(adPlacementId, { scene: "revive" })
//   - 广告关闭：sdk.trackRewardAdClose(adPlacementId, res, { scene: "revive" })
//   - 播放失败：sdk.trackAdFail(adPlacementId, err, { scene: "revive" })
// - 微信 / 抖音小游戏（或原生传 nativeAdAdapter）：可继续使用 sdk.createAdSpace({ adUnitId }).show(...)
sdk.trackAdOffer("gap_0123456789abcdef0123456789abcdef", { scene: "revive" });
// 原生 onClose(res) 中无论 res?.isEnded 真假都上报 ad_view；仅 res?.isEnded === true 时发奖：
// sdk.trackRewardAdClose("gap_0123456789abcdef0123456789abcdef", res, { scene: "revive" });
// 原生 onError(err) / show().catch(err) 中上报一次 ad_fail：
// sdk.trackAdFail("gap_0123456789abcdef0123456789abcdef", err, { scene: "revive" });

// 4. L1 云存档（支持托管自动合并与直接读写）
const save = await sdk.getCloudSave("main");
await sdk.putCloudSave("main", { level: 2, gold: 250 });

// 5. 排行榜
await sdk.submitScore("daily_high", 1500);
const top = await sdk.getLeaderboard("daily_high", { limit: 20 });

// 6. 联机对战（Matchmaking + Room）
const protocol = defineJsonRoomProtocol({ id: "v1", version: 1 });
const match = await sdk.multiplayer.join({ queueId: "casual_1v1", protocolHash: protocol.hash, region: "cn" }).waitForMatched();
const room = await connectRoom(match.relayUrl, match.ticket, protocol);
```

完整组件示例见 [examples/GamePropelBootstrap.ts](./examples/GamePropelBootstrap.ts)。

---

## 3. 原生导出配置（Android / iOS JSB 桥接）

原生导出时，埋点持久化、设备指纹、应用前后台生命周期、配置缓存与 Rust 策略脚本由原生 Android/iOS SDK 负责；云存档、排行榜与联机对战自动复用原生 SDK 的 `userId` / `sessionId` 通过 JSB 网络栈直连服务端。

### Android（Cocos Creator 3.6+ / 3.8.x）
1. 在 `native/engine/android` 的 Gradle 依赖中接入仓库中的 Android SDK（`android/`）。
2. 将 `node_modules/@gamepropel/sdk-cocos/native/android/com/gamepropel/cocos/GamePropelCocosBridge.java` 复制到 Android 工程源码目录。
3. （推荐）在 `AppActivity.onCreate()` 中调用一次：
   ```java
   com.gamepropel.cocos.GamePropelCocosBridge.attachContext(this);
   ```
   （未调用时桥接层也会自动通过反射回退 `com.cocos.lib.CocosHelper.getActivity()`。）
4. 混淆规则（ProGuard / R8）保留桥接类：
   ```proguard
   -keep class com.gamepropel.cocos.GamePropelCocosBridge { *; }
   ```

### iOS（Cocos Creator 3.6+ / 3.8.x）
1. 在 Xcode 工程中通过 Swift Package Manager 引入 `GameAlgoSDK`（本仓库根目录 `Package.swift`）。
2. 将以下两个文件加入 iOS App Target：
   - `node_modules/@gamepropel/sdk-cocos/native/ios/GamePropelCocosBridge.swift`
   - `node_modules/@gamepropel/sdk-cocos/native/ios/GamePropelCocosBridgeObjC.mm`
3. 无需手工配置 Cocos C++ 头文件路径：`GamePropelCocosBridgeObjC.mm` 通过 `NSClassFromString(@"JsbBridge")` 动态派发回调到 JS 线程。

### 原生激励视频广告
原生 Android / iOS 通常接入第三方聚合（TopOn / MAX / TapADN 等），可通过两种方式接入：
- 在初始化时传入 `nativeAdAdapter`（实现 `createRewardedVideoAd`），即可统一调用 `sdk.createAdSpace(...)`；
- 或在聚合回调中直接调用 `sdk.tracker.trackAdOffer(...)` / `sdk.tracker.trackAdPlacement(...)` / `sdk.tracker.trackAdFail(...)`。

---

## 4. 本地构建与验证

在仓库根目录执行：

```bash
npm run check:cocos
npm run check:cocos:pack
npm run check:cocos:minigame
```
