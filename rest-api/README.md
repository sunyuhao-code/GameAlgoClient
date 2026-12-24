# GameGrowth TypeScript HTTP Helper

GameGrowth 原名 GamePropel / GameAlgo，现有 `GameAlgo*` API、模块名和安装路径继续兼容。

这是供官方 SDK 复用及自定义受控运行时使用的底层 HTTP helper。TapTap H5 游戏应直接使用 [`@gamepropel/sdk-taptap-h5`](../taptap-h5/README.md)，不要把 HTTP 传输方式当作平台类型。

REST 请求和 SDK 使用同一套 Protocol v1 接口。

新客户端必须显式使用 `ios`、`android`、`maker` 或 `web`；`rest` 只由服务端用于兼容旧 Maker 数据，不是可选平台值。此 helper 的默认平台是 `maker`。

## 已有进度玩家

可选初始化参数 `isOldUser` 用于区分 SDK 接入前已有游戏进度的玩家：true 为已有进度，false 为确认的新玩家，未知则省略。由游戏在初始化前读取必要存档并判断，不能只看文件是否存在。SDK 持久化该用户首次明确值，后续启动或重新开档不覆盖。仅 `new_user` 标准漏斗的分母与节点人数排除老玩家；其他类型里程碑、SDK 注册时间、留存与 LTV 沿用原规则。跨启动持久化需沿用现有 `storage`。

## TypeScript Helper

仓库内提供了一个无第三方依赖的 REST helper：

```ts
import { GameAlgoRestClient } from "./src/index.ts";

const client = new GameAlgoRestClient({
  baseUrl: "https://gamegrowth.dirichlet.cn", // 海外使用 https://gamegrowth.dirichlet.ai
  gameKey: "ga_live_xxx",
  sdkVersion: "1.0.0",
  appVersion: "1.2.3",
  experimentIntegrationVersion: 3,
  platform: "maker",
});

const levelGenerator = client.executor("level_generator");

const variant = levelGenerator.variant("control");
const difficulty = levelGenerator.string("difficulty", "normal");
const result = await levelGenerator.execute({ turn: 7 });
const adsEnabled = client.config.bool("ads.rewarded.enabled", true, "gameplay.json");

client.tracker.trackLevelEnd({ level: 3, result: "win" });
client.tracker.trackMilestone("new_user", "进入第一关");
client.tracker.trackSessionEnd();
await client.tracker.flush();
```

Helper 从 `rest-api/src/index.ts` 导出：

- `GameAlgoRestClient`
- `GameAlgoApiError`
- `GameAlgoEventTracker`
- `GameAlgoExperimentExecutor`
- `GameAlgoConfigReader`
- `createEvent`
- Protocol v1 TypeScript 类型

`ga_live_xxx` 只是示例占位。实际接入必须使用真实 `ga_live_*`；如果当前没有真实 key，AI Agent 应使用 `ga_admin_*` 通过 GameAlgo CLI 创建或读取，不要提交占位 key 后声称接入完成。

`experimentIntegrationVersion` 为**必填正整数（`>= 1`）**，来自 `gamegrowth experiment integration-version create`，表示当前构建已经实现的实验与优化集成能力。它必须固定在构建配置中，不能在运行时查询 latest；未传或非正整数时初始化会直接抛错。

`new GameAlgoRestClient(...)` 会在后台刷新 `/v1/config` 并预加载配置文件。它也会创建或复用 SDK 匿名 `userId`；如果希望 helper 跨启动持久化这个 ID，初始化时需要传入 `storage`。`executor` 和 `config` 读取的是最新本地快照，所以玩法逻辑读取实验分组或调参值时不需要直接调用远端 API。

`client.tracker.newSession()` 自动为尚未结束的旧会话入队 `reason=new_session` 的 `session_end`，保留旧用户、session 和 context，时长截止本次切换；配置了 storage 时主动安排队列持久化，并立即触发 flush。切换同步返回，不等待网络或异步存储完成；上传失败保留原事件重试。已经结束的旧会话不再补报或延长时长，相同 session ID 为无操作。未绑定旧事件继续保留，只能由原会话的 context 补绑定；迟到的旧配置响应不覆盖当前快照。自定义配置接入可调用 `bindSessionContext(sessionId, contextId)`。此行为由 H5 SDK 共同复用，不新增宿主生命周期监听。

`web` 平台的 tracker 每秒在内存采样运行时长，每次最多累计 1000 毫秒，不补算停顿间隔。H5 包装层提供实时页面可见性，每次采样重新判断，不依赖前台通知解除暂停；手动结束、生命周期快照和显式切换都读取同一累计值。其他 REST 平台的计时保持原有行为。采样不触发额外持久化或网络请求。

国内推荐使用 `https://gamegrowth.dirichlet.cn`，海外推荐使用 `https://gamegrowth.dirichlet.ai`。`baseUrl` 仍支持包含服务路径前缀（例如自定义代理或兼容旧海外地址 `https://dirichlet.ai/algo_sdk`），Helper 会在该前缀后追加 `/v1/*`，不会把请求发送到域名根路径。

GameAlgo 控制台 Configs 页面创建的文件也可以在需要时直接拉取：

```ts
const gameplay = await client.fetchConfigFile("gameplay.json");
```

helper 默认会把 user id、配置拉取、实验分组、配置文件和脚本预加载状态输出到 `console.log`。传入 `logger: false` 可以关闭日志，也可以传入自定义 logger 函数。

异步取得设备标识后可以分别上报，不需要等待三个值同时返回：

```ts
await client.setAdjustAdid(adjustAdid);
await client.setFirebaseAppInstanceId(appInstanceId);
await client.setGoogleAdvertisingId(gaid);
await client.setIdfa(idfa);
await client.setIdfv(idfv);
```

Helper 会自动关联当前 `contextId` 和 GameAlgo `userId`。每次 setter 调用都会追加一条带时间的设备映射记录；`userId` 本身就是 GameAlgo 设备标识，不需要再传一个 `gamealgoDeviceId`。用户撤回授权或标识不可用时传 `null`，用于记录映射清除。

如果实验分组包含 `script`，`executor.execute(state)` 会通过统一的 GameAlgo 沙箱脚本运行时执行配置里精确引用的不可变脚本版本。Helper 使用 `script.url` 下载、按 `versionId` 隔离缓存，并在执行前校验 SHA-256；脚本下载后会先预解析，runtime worker 会复用已准备好的脚本上下文，并只保留有限数量的最近脚本。默认从 `GAMEALGO_SCRIPT_RUNTIME_BIN` 或已知构建路径定位 `gamealgo-script-runtime`，也可通过 `scriptRuntimeBinaryPath` 显式指定。脚本源码上限为 10 MiB，输入和输出仍分别受 256 KiB 限制。脚本只能读取传入的 JSON，不能访问网络、文件、系统环境、时钟或随机数，并受执行时间、内存、栈及输入输出大小限制。单次脚本执行默认最多 1 秒，超时会被 runtime 中断，游戏不能关闭这个安全限制。只有 config 的实验会直接把 config 作为 execution payload 返回。

策略脚本请按无状态函数编写：顶层数据使用 `const` 定义，不要使用顶层 `let`/`var`、计数器或修改顶层数组和对象；`execute(input)` 内部可以使用局部 `let`/`const`。由于脚本会预解析并复用执行上下文，必须遵守该约束；SDK 不会通过 AST 校验强制检查。

## DDA 行为窗口

关卡类游戏可以使用 SDK 的本地 DDA controller。行为类型由游戏定义，数据默认只保存在本地：

```ts
const dda = client.dda("level_dda", { recentWindowSize: 10 });

await dda.recordBehavior("item_used");
await dda.recordBehavior("level_failed");
await dda.completeStep("level-42");

const decision = await dda.decide({ mode: "normal", progressionNo: 43 });
// decision.adjustment: increase | keep | decrease
```

脚本没有准备好或返回非法动作时，`decide` 会返回 `keep` 且 `isFallback=true`。

`fetchConfig` 仍可用于底层调用，并会在内存里缓存上一次成功配置直到 `ttlSeconds` 过期。传入 `forceRefresh: true` 可以绕过缓存。

helper 会在 `/v1/config` 请求里自动带上 `userCreatedAt` 和基础 `device` context。接入方可以在 `new GameAlgoRestClient(...)` 或 `fetchConfig` 中传入 `device` / `deviceId`，用于追加 App 自定义字段或覆盖默认值。

`tracker` 会把事件排入内存队列，每批最多上传 100 条，每 30 秒 flush 一次，并保留失败批次等待下次重试。连续 3 次上传失败后，Helper 会把完整未发送队列按 JSON Lines 写入传入的 `storage`，并按完整 Game Key 的 SHA-256 和匿名用户隔离；下次启动自动恢复，服务端 ACK 后删除持久化副本。未传 `storage` 时只能提供进程内 best-effort 队列。正常运行不会每条事件落盘，强制终止前的未失败内存事件仍可能丢失。事件入队时即固定 `sessionId` 和已有的 `contextId`；同一 session 刷新 context 不会重绑旧事件，切换 session 只会丢弃上一 session 尚未绑定 context 的事件。事件业务字段通过 `payload` 发送。后续由游戏自己的 report pack 声明哪些字段会成为报表维度或指标。实验分组存储在 `/v1/config` 创建的 SDK context 中，不会复制到每条事件。

`userId` 始终是 GameAlgo 生成并持久化的匿名设备标识，用于现有实验分流和报表。游戏已经登录的业务用户可以在 client options 或 `fetchConfig` 中额外传入 `accountUserId`，已知注册时间时再传 `accountUserCreatedAt`；两者不会覆盖匿名 `userId`。context 保存完整账号身份，后续事件自动携带 `accountUserId`。

## 1. 鉴权

每个请求都必须带上：

```http
X-GameAlgo-Key: ga_live_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
```

服务端会通过这个 key 解析 `gameId`。不要把客户端传入的 `gameId` 当作可信身份字段。

## 2. 拉取配置

```bash
curl -s -X POST "https://gamealgo.example.com/v1/config" \
  -H "X-GameAlgo-Key: ga_live_xxx" \
  -H "Content-Type: application/json" \
  -d '{
    "userId": "user-001",
    "sessionId": "session-001",
    "platform": "maker",
    "sdkVersion": "1.0.0",
    "appVersion": "1.2.3",
    "timezone": "Asia/Shanghai",
    "isDebug": false,
    "device": {
      "runtime": "custom",
      "locale": "zh-CN",
      "deviceId": "debug-device-id"
    }
  }'
```

响应：

```json
{
  "contextId": "ctx-001",
  "gameId": "Mahjong",
  "environment": "live",
  "configVersion": "2026-05-28-001",
  "ttlSeconds": 300,
  "serverTime": "2026-05-28T10:00:00Z",
  "experiments": [
    {
      "key": "level_generator",
      "experimentId": "exp-level-generator-001",
      "variant": "variant-a",
      "config": {}
    }
  ],
  "configFiles": [
    {
      "name": "gameplay.json",
      "url": "https://gamealgo.example.com/v1/config-files/gameplay.json",
      "hash": "sha256:..."
    }
  ]
}
```

客户端要求：

- 按 `ttlSeconds` 缓存响应
- 保留上一次成功配置
- 服务不可用时使用本地默认值

## 3. 拉取配置文件

```bash
curl -s "https://gamealgo.example.com/v1/config-files/gameplay.json" \
  -H "X-GameAlgo-Key: ga_live_xxx"
```

配置文件通常是 JSON。服务端返回 `ETag` 或 hash 时，客户端应该按它们缓存。

## 4. 上传事件

```bash
curl -s -X POST "https://gamealgo.example.com/v1/events/batch" \
  -H "X-GameAlgo-Key: ga_live_xxx" \
  -H "Content-Type: application/json" \
  -d '{
    "events": [
      {
        "eventId": "00000000-0000-0000-0000-000000000001",
        "contextId": "ctx-001",
        "userId": "user-001",
        "sessionId": "session-001",
        "eventType": "level_end",
        "isDebug": false,
        "timestamp": "2026-05-28T10:00:00Z",
        "payload": {
          "level_id": "level_1",
          "result": "win",
          "duration_ms": 12500
        }
      }
    ]
  }'
```

响应：

```json
{
  "ok": true,
  "accepted": 1
}
```

批量上传要求：

- 每个请求最多发送 100 条事件
- 网络失败时使用退避重试
- 上传不能阻塞游戏主流程
- 测试设备或 QA 包设置 `isDebug=true`
- 业务字段放在扁平的 `payload` object 中

## 5. 上报异步设备标识

无法使用 helper 时，可在 `/v1/config` 已返回 `contextId` 后直接调用：

```bash
curl -s -X POST "https://gamealgo.example.com/v1/context-identifiers" \
  -H "X-GameAlgo-Key: ga_live_xxx" \
  -H "Content-Type: application/json" \
  -d '{
    "userId": "user-001",
    "sessionId": "session-001",
    "contextId": "ctx-001",
    "platform": "android",
    "identifierType": "firebase_app_instance_id",
    "identifierValue": "firebase-instance-id",
    "observedAt": "2026-08-13T10:00:00Z"
  }'
```

`identifierType` 只允许 `adjust_adid`、`firebase_app_instance_id`、`gaid`、`idfa`、`idfv`。每次请求都会追加一条映射日志；传 `identifierValue: null` 表示记录该类型的映射清除。不要把这些标识放入普通事件 payload；只在用户授权且符合应用隐私政策时采集。

## 6. 标准事件

推荐事件类型：

```text
session_end
level_start
level_end
ad_view
purchase
milestone
```

里程碑使用 `trackMilestone` 上报。不要使用 `trackEvent("milestone", ...)`，因为
`trackEvent` 是自定义事件入口，会把事件名改成 `_milestone`，标准里程碑漏斗不会读取它：

```ts
client.tracker.trackMilestone("new_user", "进入第一关");
```

### 广告：先登记点位，再引用 ID

REST 直连和其他 SDK 使用同一套广告位登记流程。接入阶段先用已绑定目标游戏的管理端 CLI 读取广告位目录，按实际游戏编辑[定义模板](./examples/ad-placements.json)，保留已有点位的业务 key、名称和状态，再校验并提交。以下命令从本仓库根目录执行：

```bash
gamegrowth whoami --json
gamegrowth ad-placements list --json
gamegrowth ad-placements validate rest-api/examples/ad-placements.json --json
gamegrowth ad-placements apply rest-api/examples/ad-placements.json --out ad-placement-ids.json --json
```

CLI 返回并保存 `{gameId, ids: {rewarded_level_end: "gap_…"}}`。确认 `gameId` 是当前游戏，把本批 ID 按 key 合入游戏常量，不覆盖其他已登记点位。映射可以随游戏发布；运行时只引用登记返回的 ID，不自行拼造 ID，也不在每次曝光时登记。业务 key、名称和广告宿主的 `adUnitId` 都不能代替 `adPlacementId`。登记使用管理凭据，游戏运行时继续只使用 `ga_live_*`。

广告变现使用标准 `ad_view`。Maker 激励视频使用 `GameAlgo.ShowRewardVideoAd`，TapTap H5 使用 `client.createAdSpace({ adUnitId }).show(...)`，由播放封装自动上报，游戏回调不重复统计。其他广告提供商在有效曝光/收入回调中调用 helper 的 `trackAdPlacement`：

```ts
// adPlacementIds 来自当前游戏登记返回的 ids 映射。
// 仅用于广告提供商已经确认的有效曝光/收入回调。
client.tracker.trackAdPlacement(
  adPlacementIds.rewarded_level_end,
  paidEvent.revenue,
  paidEvent.network,
  { trackId: paidEvent.trackId },
);
```

helper 校验 ID 格式和有限数值收入，静态字段 `placement/adType/currency` 由登记定义统一提供，并保护本次调用的 ID 和收入。ID 是否已登记且属于本游戏由服务端核对。返回 `true` 表示入队成功，仍需正常 flush 和服务端 ACK。

直接调用 `POST /v1/events/batch` 时同样使用登记后的 ID。以下 `gap_*` 仅示意结构，实际值必须取自当前游戏的 CLI 返回；事件外层沿用第 4 节的身份、context 和时间字段：

```json
{
  "eventType": "ad_view",
  "payload": {
    "adPlacementId": "gap_0123456789abcdef0123456789abcdef",
    "revenue": 0.018,
    "network": "admob",
    "trackId": "广告提供商本次曝光的原始标识"
  }
}
```

名称、广告类型和币种在登记时提交；携带有效 ID 时，服务端在写入前按定义补齐 `placement/adType/currency`。每次曝光仅传 ID、真实收入和其他动态事实，不重复维护静态字段。原始 HTTP 传输不自动执行登记。

查库失败返回 HTTP 503 `ad_placement_unavailable`，此时该批未被确认接收，沿用原 eventId 重试。ID 未登记或属于其他游戏（且 legacy 字段不完整）时，服务端按单条事件过滤（返回 HTTP 200，并在 `filtered` 中汇总 `code: "ad_placement_unresolved"`），不会阻断同批内其他合法事件。

`ad_view` 只表示有效曝光；用户看了一部分后跳过但广告 SDK 已确认曝光有效，也应该上报。广告加载失败、未填充或展示前失败不报。币种在注册定义中指定，必须与回调金额一致；Maker / TapTap 的 trackId 回补链路注册 CNY。

### 内购和自定义事件

内购或付费订单使用 `trackPurchase`。有条件时它会上报带 `productId`、`revenue` 和 `currency` 的 `purchase`。国内游戏同样使用 `CNY`：

```ts
client.tracker.trackPurchase("starter_pack", 4.99, "CNY");
```

自定义事件名必须以 `_` 开头，例如：

```text
_button_click
_tutorial_skip
```

自定义事件有固定的本地安全配额：单 `context × eventType` 最多 1,000 条、单 context 合计最多 5,000 条、单 context 最多 100 种。达到阈值后 `track` 返回 `false`、事件不入队，并向独立诊断接口采样报告；标准语义事件不占用这组配额。业务代码不得重试或改名绕过拒绝。

SDK 初始化从 `/v1/config` 获取当前普通事件额度，并把它作为单 Context 的本地安全上限；达到上限后新的普通事件会返回 `false` 且不入队，`purchase`、`ad_view` 不受该上限影响。该保护用于阻止错误埋点循环持续请求，服务端的每用户每日额度仍是最终判定。

## 7. 错误响应

```json
{
  "error": "invalid_game_key",
  "message": "Unknown or revoked game key"
}
```

常见错误：

| HTTP | error |
|------|-------|
| 400 | `invalid_request` |
| 401 | `missing_game_key` |
| 403 | `invalid_game_key` |
| 404 | `not_found` |
| 429 | `rate_limited` |
| 500 | `server_error` |
| 503 | `ad_placement_unavailable` |

## 8. 接入检查清单

- 已配置有效 `gameKey`。
- `/v1/config` 能返回实验和配置文件。
- 配置响应会缓存在本地。
- 配置文件可以拉取并缓存。
- 会话结束时会上报带时长的 `session_end`。
- 有关卡的游戏会上报 `level_start` 和 `level_end`。
- 有广告的游戏已先登记本游戏广告位并保存返回的 `gap_*` ID；曝光通过 `trackAdPlacement` 或等价 REST payload 引用 `adPlacementId`，携带真实 `revenue` 和可选 `network/trackId`，静态名称、类型、币种由服务端补齐。
- QA 包设置 `isDebug=true`。
- 客户端运行时只使用 `ga_live_*`。QA/测试环境如需区分，可以创建单独命名的 Client Game Key，并设置 `isDebug=true`。

## 9. Node 示例

```bash
GAMEALGO_BASE_URL=https://gamealgo.example.com \
GAMEALGO_KEY=ga_live_xxx \
node rest-api/examples/node/basic.ts
```

H5 所复用的 `GameAlgoEventTracker.getForegroundTimeMs()` 只读取其累计前台采样值，跨 session 不归零；该采样器仅适用于 `platform: "web"`，其他 REST 平台辅助代码没有宿主前后台信息，不能用它替代原生 SDK 的同名接口。

## 10. 云后端（Pro / Enterprise）

托管云后端（L1 云存档 / 短码分享 / 共享 KV 与 L2 权威云动作）**仅对 Pro / Enterprise 组织开放**，且 **`prod` 与 `test`（含 `isDebug: true`）环境统一校验**（Free 组织将返回 HTTP `403 forbidden`，`details.feature = "cloud_backend"`）。

云后端网关挂载在 `https://gamegrowth.dirichlet.cn`（国内）与 `https://gamegrowth.dirichlet.ai`（海外）；若主 `baseUrl` 仍保留旧域名，可在初始化时通过 `cloudBaseUrl` 单独指定：

```ts
const client = new GameAlgoRestClient({
  baseUrl: "https://gamegrowth.dirichlet.cn",
  // cloudBaseUrl: "https://gamegrowth.dirichlet.cn", // 可选覆盖
  gameKey: "ga_live_xxx",
  experimentIntegrationVersion: 1,
});

// L1 云存档（自动弱 ETag / 304 缓存 + CAS 乐观锁重试）
const save = await client.getCloudSave<{ coins: number }>("main");
await client.updateCloudSave<{ coins: number }>("main", (cur) => ({ coins: (cur?.coins ?? 0) + 100 }));

// L1 共享 KV 与短码分享
const items = await client.queryCloudKvByScore("market", { minScore: 100, order: "desc", limit: 20 });
const share = await client.createCloudShare({ deck: [1, 2, 3] }, { category: "deck" });
const loaded = await client.getCloudShare<{ deck: number[] }>(share.code);

// L2 权威云动作（Rust QuickJS 沙箱 + requestId 幂等）
const res = await client.invokeCloudAction<{ prize: string }>("gachaDraw", { cost: 100 }, { requestId: "req_001" });
```

## Optional performance monitoring

The independent performance module is disabled by default and starts only when
explicitly created. See [integration and lifecycle instructions](../performance/INTEGRATION.md).
