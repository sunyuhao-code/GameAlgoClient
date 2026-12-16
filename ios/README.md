# GameGrowth iOS SDK

GameGrowth 原名 GamePropel / GameAlgo，现有 `GameAlgo*` API、模块名和安装路径继续兼容。

这是符合 Protocol v1 的 Swift Package SDK。

## 安装

通过 SwiftPM remote package 接入时，添加客户端仓库并选择 `GameAlgoSDK` product：

```text
https://github.com/sunyuhao-code/GameAlgoClient.git
```

预发布阶段可以使用 `main` branch；后续发布 tag 后再切到 `Up to Next Major Version` 规则。

如果要本地开发这个 package，也可以直接把 `ios/` 目录作为 Swift package 打开。

接入后导入库：

```swift
import GameAlgoSDK
```

## 读取前台耗时

```swift
let start = sdk.getForegroundTimeMs()
// 业务结束；期间允许 newSession
let elapsedMs = sdk.getForegroundTimeMs() - start
```

返回 `Int64` 毫秒数；`sdk.tracker.getForegroundTimeMs()` 返回同一读数。这是同步的线程安全内存读取，无需 `await`，不推进采样、写盘或发送事件。累计值属于本次 SDK 实例，配置刷新、会话切换和 `session_end` 不清零；重新初始化或重启从零开始，不能跨初始化保存后相减。沿用当前 1 秒采样口径，后台不累计，广告挂起可能少计。SDK 自动 session 时长使用同一累计时钟减去该 session 起始读数。

## 已有进度玩家

可选初始化参数 `isOldUser` 用于区分 SDK 接入前已有游戏进度的玩家：true 为已有进度，false 为确认的新玩家，未知则省略。由游戏在初始化前读取必要存档并判断，不能只看文件是否存在。SDK 持久化该用户首次明确值，后续启动或重新开档不覆盖。仅 `new_user` 标准漏斗的分母与节点人数排除老玩家；其他类型里程碑、SDK 注册时间、留存与 LTV 沿用原规则。传入 `GameAlgoSDK(..., isOldUser: hasExistingProgress)`。

## 最小 API

```swift
let country = Locale.current.region?.identifier

let sdk = GameAlgoSDK(
    gameKey: "ga_live_xxx",
    baseURL: URL(string: "https://gamegrowth.dirichlet.cn")!, // 海外使用 https://gamegrowth.dirichlet.ai
    experimentIntegrationVersion: 3,
    device: country.map { ["country": .string($0)] } ?? [:]
)
```

`ga_live_xxx` 只是示例占位。实际接入必须使用真实 `ga_live_*`；如果当前没有真实 key，AI Agent 应使用 `ga_admin_*` 通过 GameAlgo CLI 创建或读取，不要提交占位 key 后声称接入完成。

`experimentIntegrationVersion` 为**必填正整数（`>= 1`）**，来自 `gamegrowth experiment integration-version create`。它表示这个 App 构建已经实现的实验与优化集成能力，必须固定在构建中，不要在运行时查询 latest；传入 `<= 0` 会触发 `precondition` 失败。

关于何时创建新版本、Strategy 最低版本和托管实验覆盖率门槛，运行 `gamegrowth docs experiments --host <admin-host>` 查看当前平台规则。

如果需要使用按国家拆分的标准留存看板，iOS 推荐用 `Locale.current.region` 取得 ISO 国家码并写入 `device.country`。

## 使用方式

```swift
let levelGenerator = sdk.executor("level_generator")

let variant = levelGenerator.variant(default: "control")
let difficulty = levelGenerator.string("difficulty", default: "normal")
let result = levelGenerator.execute(.object(["turn": .number(7)]))
let adsEnabled = sdk.config.bool("ads.rewarded.enabled", default: true, fileName: "gameplay.json")

await sdk.tracker.trackLevelEnd(payload: .object(["level": .number(3), "result": .string("win")]))
await sdk.tracker.trackMilestone(milestoneType: "new_user", milestonePoint: "进入第一关")
// 仅在广告 SDK 确认的有效曝光/收入回调中上报；ID 来自本游戏 CLI 登记。
await sdk.tracker.track("ad_view", payload: .object([
    "adPlacementId": .string(adPlacementId),
    "revenue": .number(0.018),
    "network": .string("admob"),
    "trackId": .string(trackId),
]))
await sdk.tracker.trackPurchase(productId: "starter_pack", revenue: 4.99, currency: "CNY")
await sdk.tracker.trackSessionEnd()
await sdk.tracker.flush()

try await sdk.setAttribution(GameAlgoUserAttribution(
    provider: "adjust",
    attribution: [
        "network": .string("facebook"),
        "campaign": .string("launch_us"),
        "adgroup": .string("creative_a")
    ]
))
```

里程碑必须使用 `trackMilestone`。`trackEvent("milestone", ...)` 是自定义事件入口，
会实际发送 `_milestone`，不能用于标准里程碑漏斗。

如果游戏启用 Adjust Server Callback，在初始化 Adjust SDK 前配置 GameAlgo 自定义 callback 参数：

```swift
sdk.configureAdjustServerCallbackParams { key, value in
    Adjust.addGlobalCallbackParameter(value, forKey: key)
}
```

`gamealgo_user_id` 和 `gamealgo_user_created_at` 不是 Adjust 内置参数，SDK 会从 GameAlgo 本地 identity 中取值并写入 Adjust global callback parameters。接入方不要手写这两个字段。

`GameAlgoSDK(...)` 会在后台刷新 `/v1/config` 并预加载配置文件。它也会在本地持久化存储中创建或复用 SDK 匿名 `userId`，因此老玩家更新后仍能保持稳定实验分组。`executor` 和 `config` 读取的是最新本地快照，所以玩法代码读取实验分组或调参值时不需要直接调用远端 API。

国内推荐使用 `https://gamegrowth.dirichlet.cn`，海外推荐使用 `https://gamegrowth.dirichlet.ai`。`baseURL` 仍支持包含服务路径前缀（例如自定义代理或兼容旧海外地址 `https://dirichlet.ai/algo_sdk`），SDK 会在该前缀后追加 `/v1/*`，不会把请求发送到域名根路径。

GameAlgo 控制台 Configs 页面创建的文件也可以在需要时直接拉取：

```swift
let gameplay = try await sdk.fetchConfigFile("gameplay.json")
```

SDK 默认会把 user id、配置拉取、实验分组、配置文件和脚本预加载状态输出到控制台。传入 `logger: nil` 可以关闭日志，也可以传入自定义 `GameAlgoLogHandler`。

如果实验分组包含 `script`，`executor.execute(state)` 会通过 SDK 内置的 GameAlgo 沙箱脚本运行时执行配置里精确引用的不可变脚本版本。SDK 使用 `script.url` 下载、按 `versionId` 隔离缓存，并在执行前校验 SHA-256；下载后会预解析脚本并复用准备好的执行上下文，不会按文件名回退到最新脚本。脚本源码上限为 10 MiB，输入和输出仍分别受 256 KiB 限制。脚本只能读取传入的 JSON，不能访问网络、文件、系统环境、时钟或随机数，并受执行时间、内存、栈及输入输出大小限制。单次脚本执行默认最多 1 秒，超时会被 runtime 中断，游戏不能关闭这个安全限制。只有 config 的实验会直接把 config 作为 execution payload 返回。

策略脚本请按无状态函数编写：顶层数据使用 `const` 定义，不要使用顶层 `let`/`var`、计数器或修改顶层数组和对象；`execute(input)` 内部可以使用局部 `let`/`const`。由于脚本会预解析并复用执行上下文，必须遵守该约束；SDK 不会通过 AST 校验强制检查。

## DDA 行为窗口

```swift
let dda = sdk.dda("level_dda", recentWindowSize: 10)
try dda.recordBehavior("item_used")
try dda.recordBehavior("level_failed")
dda.completeStep("level-42")

let decision = dda.decide(context: .object([
    "mode": .string("normal"),
    "progressionNo": .number(43),
]))
// decision.adjustment: .increase / .keep / .decrease
```

行为窗口按 strategy 存在本地，不会自动上传。脚本未准备好或返回非法动作时会安全返回 `.keep`。

`tracker` 每批最多上传 100 条，普通事件每 30 秒 flush 一次。在 iOS UIKit 环境中，事件入队即同步持久化，完整记录包含在途事件、未关闭会话和待恢复的原配置请求；成功 ACK 后才移除对应事件。默认 `GameAlgoFileCacheStorage` 使用 Application Support 内的原子文件并同步提交，旧 UserDefaults 缓存保持读取回退，旧 JSON Lines 事件队列在启用生命周期记录时迁移。自定义 `GameAlgoCacheStorage` 继续受支持；显式传 `nil` 时只能保留进程内队列，其他实现的持久化保证取决于自身行为。事件在产生时固定 `sessionId/contextId`，刷新配置不重绑旧事件。关键事件后仍可调用 `await sdk.tracker.flush()`；`trackSessionEnd` 入队后会立即触发 flush。

初始化后自动监听 App 整体的 `didEnterBackground`、`willEnterForeground`、`willTerminate`，以及 Scene 的 `didEnterBackground`、`willEnterForeground` 通知，无需修改 AppDelegate 或 SceneDelegate。多 Scene 时，仍有其他前台 Scene 则不因单个 Scene 退后台生成结束事件。后台或退出通知先同步生成并保存 `reason=background` 的 `session_end`，随后通过有限后台任务尝试上传，主动预算为 2.5 秒，系统可更早收回执行时间。保存不等待 Swift actor 获得执行机会；失败事件保留供之后恢复。全屏广告、控制中心和权限弹窗引起的普通失焦不结束会话；真正进入后台才结束。恢复前台沿用原 `sessionId`，后续再次退后台可再次上报。

同一用户、Session 和 debug 标记下，自动与手动 `session_end` 共用 1 秒重入保护：保留首条，窗口内后续调用不新增事件，且不延长窗口；手动 `trackSessionEnd()` 仍返回成功并尝试 flush 已有事件。被合并的快速退后台仍会关闭并保存会话标记，避免重启误补报；新 Session 不受旧 Session 的窗口限制。此保护仅属于当前 SDK 实例，不过滤重启恢复事件，也不对整个 Session 永久去重。

`sessionDurationMs` 改为 1 秒采样累计：每次直接读取系统当前前后台状态，单次最多累计 1 秒，不追补暂停期间的长间隔；漏掉前台通知不会导致持续停计。后台不累计，广告期间采样可运行时累计，暂停时允许少计。手动结束、自动生命周期结束和会话切换共用累计值。每秒只更新内存，沿用 10 秒心跳及事件操作持久化，强杀恢复只使用最后保存的累计时长。初始化或显式新会话重置，恢复前台不重置。

默认文件存储按新增事件、context 绑定、ACK 移除和会话变化写入增量记录，避免每次序列化整个积压队列；每 256 次增量提交整理一次快照，并在后台清理旧记录。启动时读取旧快照并重放增量记录，整理中断时用提交序号排除重复记录。每次事件入队仍同步提交；自定义存储适配器保留原来的完整快照路径。

前台每 10 秒保存最后观察时间，广告显示期间也更新。进程被直接杀死且没有后台通知时，下次初始化为未关闭旧会话补 `reason=process_restart`、`recovered=true`、`endTimeEstimated=true` 的结束事件；事件时间取上次最后观察值，时长取当时保存的累计值，不包含重启间隔，并保留旧用户、session、context 和预留 eventId。恢复事件与新会话标记一起提交，重试不更换恢复事件 ID。未取得 context 的旧事件通过已保存的原配置请求补取，只绑定原 session，不发布为新会话配置。存储不可用时保持内存状态供后续重试。

`await sdk.tracker.newSession()` 自动为尚未结束的旧会话生成 `reason=new_session` 的结束事件，保留旧用户、session 和 context，时长截止切换；尝试持久化完整未发送队列（含在途事件）后立即启动异步 flush，不等待网络成功才切换。无需先手动结束旧会话。已入队过结束事件的旧会话不再补报或延长时长；相同 session ID 为无操作。存储不可用时队列仍保留在内存，落盘依赖所配置的 storage。

未绑定的旧事件继续保留，只能绑定其原会话的真实 context，不阻塞已绑定事件。迟到的配置响应不会覆盖新会话快照；自定义配置接入可用 `bindSessionContext(_:contextId:)` 为指定会话补绑定。

自定义事件有固定本地配额：单 `context × eventType` 1,000 条、单 context 合计 5,000 条、单 context 最多 100 种。达到阈值后 `track` 返回 `false`、事件不入队，并异步采样报告 SDK 诊断；标准语义事件不占用这组配额。不要重试或改名绕过拒绝。

SDK 初始化从 `/v1/config` 获取当前普通事件额度，并把它作为单 Context 的本地安全上限；达到上限后新的普通事件会返回 `false` 且不入队，`purchase`、`ad_view` 不受该上限影响。该保护用于阻止错误埋点循环持续请求，服务端的每用户每日额度仍是最终判定。

`userId` 始终是 GameAlgo 生成并持久化的匿名设备标识，用于现有实验分流和报表。游戏已经登录的业务用户可以在 `GameAlgoSDK` 初始化或 `fetchConfig` 时额外传入 `accountUserId`，已知注册时间时再传 `accountUserCreatedAt`；两者不会覆盖匿名 `userId`。context 保存完整账号身份，后续事件自动携带 `accountUserId`。

`ad_view` 只表示广告 SDK 确认的有效曝光/收入。同一次曝光只上报一次；payload 携带本游戏登记的 `adPlacementId`、真实 `revenue` 和可选 `network` / `trackId`。名称、类型和币种由服务端按登记定义补齐，币种必须与金额单位一致。用户看了一部分后跳过但已确认曝光有效，也应统计；加载失败、未填充或展示前失败不报曝光。

国内游戏接入时，广告和付费事件的 `currency` 统一使用 `CNY`。不要默认使用 `USD`。

如果接入 Adjust 等归因 SDK，在每次归因 callback 返回后都可以调用 `setAttribution`。SDK 会自动带上 `platform=ios`，并保存服务端返回的 `attributionHash`；同一份归因已经成功 ack 后不会重复上传，归因变化或上次失败时会重试。开发者不需要自己维护重试状态或 `attributionHash`。

Adjust ADID、Firebase App Instance ID 等异步标识不要塞进普通事件或初始化 context。谁先返回就单独调用对应 setter：

```swift
try await sdk.setAdjustAdid(adjustAdid)
try await sdk.setFirebaseAppInstanceId(appInstanceId)
try await sdk.setIdfa(idfa) // 由 App 在 ATT 授权完成后读取并设置
try await sdk.setCaid([
    GameAlgoCaid(caid: currentCaid, version: currentVersion),
    GameAlgoCaid(caid: previousCaid, version: previousVersion),
])
```

SDK 初始化完成后会自动读取并上报 IDFV，不会主动请求 ATT 权限或读取 IDFA。App 应在自己的 ATT 流程完成后调用 `setIdfa`。SDK 会自动关联当前 `contextId` 和 GameAlgo `userId`；每次 setter 调用都会追加一条带时间的设备映射记录，不需要额外传 `gamealgoDeviceId`。用户撤回授权或上游返回不可用时传 `nil`，服务端会记录清除操作。只在取得用户授权且符合应用隐私政策时采集这些标识。

CAID 由 App 获取，GameAlgo 不引入 CAID 采集 SDK。传入 `GameAlgoCaid` 列表即可，SDK 会将完整列表编码为 JSON 字符串上报，保留版本和值，不额外哈希 CAID。`caid`、`version` 必须非空且没有首尾空白，版本不能重复，编码后最多 512 UTF-8 字节；无效输入会在本地抛出异常。传 `nil` 或 `[]` 清除 CAID。所有标识 setter 都要求当前会话的 context 已就绪，切换 session 后尚未取得新 context 时抛出异常；上报失败由 App 重试，不进入事件队列。

SDK 会在 `/v1/config` 请求里自动带上 UTC `userCreatedAt`、本地 `userCreatedLocalAt`、context 本地时间 `createdLocalAt` 和基础 `device` context。两个本地时间都包含 UTC offset；接入方不需要手工维护。接入方可以在 `GameAlgoSDK(...)` 或 `fetchConfig` 中传入 `device` / `deviceId`，用于追加 App 自定义字段或覆盖默认值。

事件业务字段通过 `payload` 发送。后续由游戏自己的 report pack 声明哪些 payload 字段会成为报表维度或指标。实验分组存储在 `/v1/config` 创建的 SDK context 中，不会复制到每条事件。

需要底层能力时，也可以直接使用这些方法：

```swift
let config = try await sdk.fetchConfig()
let gameplay = try await sdk.fetchConfigFile("gameplay.json")
let response = try await sdk.uploadEvents([
    GameAlgoEvent(contextId: config.contextId, userId: sdk.userId, sessionId: "session-001", eventType: "session_end", payload: .object(["sessionDurationMs": .number(125000)]))
])
```

SDK 会在每个请求里发送 `X-GameAlgo-Key`，按 `ttlSeconds` 缓存 `/v1/config`，并在事件产生时自动补充 `eventId`、UTC `timestamp`、本地 `createdLocalAt` 和 `isDebug`。批量上传或重试不会改写事件发生时间。

## 检查

```bash
swift test
```

## Optional performance monitoring

The independent performance module is disabled by default and starts only when
explicitly created. See [integration and lifecycle instructions](../performance/INTEGRATION.md).
