# GameGrowth TapTap Maker / 小游戏 Lua SDK

当前仓库源码版本：`2.9.0-lua`。新增纯广告归因埋点接口（`GameAlgo.TrackRewardAdClose` / `GameAlgo.TrackAdFail` / `GameAlgo.SetAdShowing`，直接适配 Maker 官方 `sdk.RewardedVideoAd` 预加载接口，不再要求通过 SDK 代理广告播放；旧 `GameAlgo.ShowRewardVideoAd` 在运行时保留为 `@deprecated` 兼容壳）。延续托管云后端（Cloud Backend V1，Pro / Enterprise）L1 云存档 / 共享 KV / 短码分享与 L2 权威云动作 10 个核心接口（支持 `cloudBaseUrl` 独立配置与弱 `ETag`/`304` 自动缓存）、经济监控窗口聚合接口（`2.7.0-lua`+：`TrackCurrency` / `currency_summary`，前台阶梯定时 + 生命周期聚合）与可选性能监控模块（`Performance.lua`、`PerformanceDelivery.lua`、`PerformanceBudgetStore.lua`，复用既有事件上报通道并按单用户持久化日上限控量）、广告漏斗标准事件（`2.5.0-lua`+：`TrackAdOffer` 内置 1s 防抖与 120s 独立聚合窗口）、广告位容错上报（`2.4.2-lua`+）、会话增强（`2.4.0-lua`+：30 分钟空闲自动轮换与 `snapshotSeq` / `sessionSeq` / `previousPage`）、标准化会话状态与退出页面上报接口（`2.3.0-lua`+：`SetPage` / `SetSessionState` / `ClearSessionState`）及 `2.2.0-lua`+ `experimentIntegrationVersion` 为必填正整数（`>= 1`）的规范。

> **行为变更提示（`2.4.2-lua`+）：** `TrackAdPlacement`、`TrackRewardAdClose` 与 `TrackAdFail` 在传入非法或未登记格式的 `adPlacementId` 时，不再直接返回 `false` 阻断上报，而是照常执行并携带兜底诊断字段（`adPlacementUnregistered = true`、`invalidAdPlacementId`；`placement` 优先保留调用方传入值或截断后的非法 ID，仅为空时回退 `"未登记广告位"`），由服务端保留归因并提示修复；依赖返回值拦截非法广告位 ID 的调用方请改为在接入校验阶段核对。

> **Maker 内置版说明：** 当前 TapTap Maker 线上内置的 `urhox-libs 1.0.127` 已同步至 **`2.7.0-lua`**，完整包含上述全部核心能力与可选性能监控模块。快速核对项目实际安装的内置版本请查看 `.cache/packages/urhox-libs/current/urhox-libs/GameAlgo/GameAlgo.lua`（注意只读 kit 参考副本 `/workspace/urhox-libs/GameAlgo/GameAlgo.lua` 可能仍停留在旧版 `2.2.0-lua`，请以 `.cache/packages/urhox-libs/current/` 为准）；若老项目固定在 `< 1.0.127` 旧版，缺失的新接口按能力探测跳过即可（严禁降级手调 `TrackEvent("ad_offer")` / `Track("ad_offer")` 或自造 `ad_fail`），详细接入见 [Maker 内置 SDK 指南](https://gamegrowth.dirichlet.cn/dashboard/docs/index.html?topic=maker-builtin-sdk)。

GameGrowth 原名 GamePropel / GameAlgo，现有 `GameAlgo*` API、模块名和安装路径继续兼容。

TapTap Maker 客户端支持直接访问 GameAlgo HTTPS API，不需要开启多人模式，也不需要部署服务端代理。

### 方式一：优先使用 Maker 内置库（`urhox-libs/GameAlgo`）

若项目 `.project/settings.json` 已配置 `sources.urhox-libs`（如 `"tag": "latest"`）且构建 manifest 包含 `urhox-libs` source，直接引入内置模块即可，无需拷贝 SDK 文件到项目 `scripts/`：

```lua
local GameAlgo = require("urhox-libs.GameAlgo")
```

- 已有项目从 `scripts/sdk/` 迁移到内置库时，请删除或移除旧 `scripts/sdk/` 副本，避免双实例或旧版模块混用。
- 当前 Maker 线上内置库版本为 `urhox-libs 1.0.127`（`2.7.0-lua`），已包含 `SetPage` / `SetSessionState`、`TrackAdOffer` + 自动 `ad_fail` / `ad_view.rewarded`、`TrackCurrency` 经济监控及可选性能监控模块；快速核对本地版本可执行 `rg 'local SDK_VERSION|function GameAlgo\.' .cache/packages/urhox-libs/current/urhox-libs/GameAlgo/GameAlgo.lua`（勿以只读 kit 副本 `/workspace/urhox-libs/GameAlgo/GameAlgo.lua` 判断）。仅在旧项目锁定低版本 `urhox-libs` 或做上游开发版预测试时，再使用下方方式二引入。

### 方式二：项目内引入 / 覆盖新版（`scripts/sdk/`）

若旧项目不含 `sources.urhox-libs`、锁定了不含 `GameAlgo` 的旧 tag，或需要显式使用上游新版（如 `2.3.0-lua`+ / `2.5.0-lua`+ / `2.6.0-lua`+），把以下六个核心运行时文件放入客户端脚本（`gamegrowth sdk download --type maker --dest scripts/sdk --json` 默认下载这六个文件）：

- `GameAlgo.lua`
- `HttpTransport.lua`
- `LuaScriptRuntime.lua`
- `Sha256.lua`
- `DDA.lua`
- `MakerAutoStorage.lua`

如需显式启用 `2.6.0-lua`+ 可选性能监控模块，还需从本目录额外放入以下三个文件（默认不启用、不引入不影响核心 SDK 运行）：

- `Performance.lua`
- `PerformanceDelivery.lua`
- `PerformanceBudgetStore.lua`

`client_main.lua` 是可直接参考的初始化示例。

自行引入推荐将六个模块一起放在 `scripts/sdk/`，入口写 `require("sdk.GameAlgo")`。Maker 的 `scripts/` 是脚本资源根，模块路径不带 `scripts.` 前缀。`2.1.6-lua` 起，SDK 内部先按入口命名空间加载同目录模块，再尝试 `sdk.<模块名>` 和根模块名，因此放置 `2.1.6-lua`+ 完整六模块时可与 `urhox-libs/GameAlgo` 隔离；不要把低于 `2.1.6-lua` 的旧副本与内置库混放。已有把文件直接放在 `scripts/`、使用 `require("GameAlgo")` 的项目可以保留原约定。

SDK 内部模块会优先按照入口模块的命名空间加载同目录依赖。例如通过
`require("sdk.GameAlgo")` 加载时使用 `sdk.HttpTransport`；宿主将 SDK 放在其他独立命名空间时，内部模块会跟随该命名空间，避免把项目旧副本混入当前 SDK。根模块加载仍保留作兼容兜底。

The Lua modules resolve sibling dependencies relative to the namespace used to load
`GameAlgo`, while retaining the legacy `sdk.*` and root-module fallbacks.

新增模块或入口脚本后，先通过项目现有 Maker 构建流程使文件进入资源 manifest，再运行宿主；源码目录中的文件存在不代表旧构建产物能加载它。缺少资源时检查资源根、构建产物及现有资源分组，不连续试造 require 路径。运行工具的入口参数以当前 Maker 文档为准。

Maker 运行时支持直接访问 GameAlgo，使用官方 SDK HTTP 通道即可联网。**Maker Web 预览就是有效宿主**：日志中的 `Web(MacIntel)`、预览目录中的 `index.html` / `__preview-bridge.js` 不表示还缺另一种“真实宿主”，不要求新建原生或 WASM 构建，也不改变 SDK 的 Maker 平台。

先查本次预览的已有初始化、配置和 Flush 日志；网页环境提供 `/opt/log/dev/user_script.log` 时先 `grep -n 'GameAlgoSDK' /opt/log/dev/user_script.log`。事件接收可由 ACK 的 `stored>0` 确认，也可由同次运行的成功配置/Flush 日志，加上对应业务事件实时计数增长及 `lastReceivedAt` 时间匹配确认。单独 `accepted` 可能包含过滤，历史总量非零也不证明本次接收；非 debug 标记从本次配置/请求核对。

证据通过后，标记 SDK 网络通过并结束网络排查，继续剩余字段、广告和报表定义检查。独立 headless 的代理/DNS失败、渲染预热或截图时机不能推翻这一结果；不搭 relay、改 transport、curl 重放或另造 WASM。计数延迟时按 `refreshIntervalMs` 最多连续查 3 次，不足则记录具体缺证，不重复切换环境试联网。只有采集相关代码/配置变化或新的宿主错误才重开检查。详细验收顺序以 Server 的 Maker 接入小节为准。

### 运行时游戏身份（仅采集观察）

SDK 每次创建 Context 请求时读取宿主 `GetAppArgv("miniapp_id")`，
仅将有效的 `tapmc...` 小游戏 ID 写入 `device.runtimeMiniappId`，
与 H5 SDK 使用相同字段。不采集项目 ID、数字 App ID 或来源字段。
只保存宿主实际返回的标识，不从业务配置或名称推断，业务 `device` 不能覆盖此字段。
没有宿主接口、接口抛错或 ID 无效时省略字段，不会阻塞初始化或事件上报。

这些信息沿用现有 Context `device_json` 落库，不重复放进每条业务事件，
不新增埋点，也不启用绑定校验或过滤；后续先确认正式环境的返回值与覆盖率。

SDK 同步读取 Maker `lobby:GetMyUserId()` 作为独立的 `accountUserId`，并从本地 File 恢复 SDK 身份、脚本缓存和 DDA 状态；本地初始化不等待网络。`/v1/config` 遇到网络错误、限流或服务端暂时不可用时，按 1～30 秒退避重试；鉴权等不可重试的 4xx 错误会直接返回。

## 客户端配置

```lua
local GameAlgo = require("urhox-libs.GameAlgo") -- 若走方式二放到 scripts/sdk/，改为 require("sdk.GameAlgo")

GameAlgo.Init({
    baseUrl = "https://game-algo-sdk.dictapis.cn", -- 国内 TapTap 小游戏当前白名单域名（海外使用 https://gamegrowth.dirichlet.ai）
    gameKey = "ga_live_xxx",
    appVersion = "1.0.0",
    experimentIntegrationVersion = 3,
    device = {
        runtime = "taptap_mini_game",
        game = "your_game_id",
    },
})
```

Lua SDK 会自动上报 `platform=maker`，接入代码不需要也不能选择运行平台。

每次拉配置时，SDK 优先调用 `GetNativePlatform()`，失败或无法识别时再尝试 `GetPlatform()`，在 `device.os` 中填入 `ios`、`android`、`windows`、`macos`、`linux` 或 `harmonyos`。无法识别时省略此字段。Maker 的 `GetOSVersion()` 在 iPhone 上也可能返回 macOS/Darwin 描述，因此 SDK 不自动采集版本；游戏可以在 `device.osVersion` 中显式传入可信版本。`device` 的显式字段优先于自动检测，SDK 不修改传入的表。

Maker / Lua SDK 不提供匹配、Lobby、房间连接或实时状态同步；需要这些能力的 TapTap H5 游戏请使用 [`@gamepropel/sdk-taptap-h5`](../taptap-h5/README.md)。

`ga_live_xxx` 只是示例占位。实际接入必须通过 CLI 取得真实 `ga_live_*`。首次 Maker 接入可用真实小游戏 ID 领取临时接入凭据；已有游戏优先复用有效绑定，需要正式管理时再走 TapTap 授权或使用管理 Key。具体流程以 [Server SDK 接入文档](https://gamegrowth.dirichlet.cn/dashboard/docs/index.html?topic=sdk-integration)为准；`ga_org_*`、`ga_admin_*`、`ga_setup_*` 只给 CLI 使用，不放入客户端。

`experimentIntegrationVersion` 为**必填正整数（`>= 1`）**，来自 `gamegrowth experiment integration-version create`，表示当前小游戏版本支持的实验与优化集成能力。它必须固定在发布代码中，不能在运行时查询 latest，未传或 `<= 0` / 非整数时 `GameAlgo.Init` 会抛出错误。

关于何时创建新版本、Strategy 最低版本和托管实验覆盖率门槛，运行 `gamegrowth docs experiments --host <admin-host>` 查看当前平台规则。

### 已有进度玩家

可选初始化参数 `isOldUser` 用于区分 SDK 接入前已有游戏进度的玩家：true 为已有进度，false 为确认的新玩家，未知则省略。由游戏在初始化前读取必要存档并判断，不能只看文件是否存在。SDK 持久化该用户首次明确值，后续启动或重新开档不覆盖。仅 `new_user` 标准漏斗的分母与节点人数排除老玩家；其他类型里程碑、SDK 注册时间、留存与 LTV 沿用原规则。Lua 示例：`GameAlgo.Init({ gameKey = clientKey, experimentIntegrationVersion = 1, isOldUser = hasExistingProgress })`。

### 持久化存储

Lua SDK 自动管理持久化，不允许传入 `storage`：

UrhoX 内置宿主把下列文件写入当前项目、当前用户的存档沙盒，无需修改 `.gitignore` 或 Maker 的 `asset_ignores`。其他开发宿主若把存档写入工程目录，首次本地运行前需把以下相对文件名模式加入 `.gitignore`，并按项目现有格式追加到 `asset_ignores`；保留其他已有忽略规则：

```gitignore
gamealgo_sdk_storage_v1.json
gamealgo_sdk_storage_v1.backup.json
gaq_*.json
```

这些文件包含设备身份、配置缓存和待上传事件，在开发宿主中可能落到工程目录。已被跟踪的文件不会因为新增 ignore 自动退出版本控制，需要核对后另外排除；保留本地设备需要的存档，不把它作为工程资源分发。

- 启动时只读写 Maker `File`，同步恢复身份、脚本缓存、DDA 和待传事件；不访问 `clientCloud`，不占用游戏云变量，也不跨设备同步 SDK 存档。
- 快照与事件分块均采用两个交替写入的本地文件，关闭文件后重新读取并核对完整内容，再提交银行切换；重启时选择最新有效版本。每块最多 100 条事件，追加、context 绑定和 ACK 只保存受影响块。新分块全部保存成功后才发布目录。
- HTTP `/v1/events/batch` 负责补报：发送前保存本地，按批次完成策略收到有效 ACK 后删除；失败或超时保持原事件重试。写入失败会保留内存状态供后续保存，存盘或发起请求均不等于服务端已接收。
- 本地旧 JSONL 会迁移为分块；所有新块写入成功前保留完整 JSONL 检查点，迁移中断后可重启恢复。旧快照中的云同步标记被忽略，下一次本地写入会清除这些标记；只在云端存在的数据不会再读取。
- `File` 不可用时只提供当前进程内存兜底，HTTP 仍可上报，退出后不保证恢复。重新 `Init()` 时按游戏和用户保留内存队列；有 File 时先保存旧队列（包括在途请求期间新增的事件），仅在本地写盘失败时抛错并保留旧实例供重试；若仅本地事件队列已满（如离线积压），会降级跳过本次 `reinit` 的 `session_end` 并记警告后继续完成初始化。重新初始化后请重新取得 DDA 控制器；在登录/切号等关键业务流程中建议用 `pcall` 包裹重新 `Init()`：

```lua
local ok, err = pcall(GameAlgo.Init, {
    gameKey = "ga_live_xxx",
    experimentIntegrationVersion = 1,
    accountUserId = currentAccountId,
})
if not ok then
    print("[GameAlgo] re-Init deferred:", err)
end
```
- 玩家、会话及事件 ID 由 SDK 私有哈希状态、计数器、时钟和 VM 地址熵生成，不调用宿主的 `math.random()` / `math.randomseed()`。SDK identifiers neither consume nor reseed the game's global RNG.

接入代码不要自行探测单机/联网模式，也不要给 `GameAlgo.Init` 传 `storage`；SDK 自动管理本地 File 存储，传入适配器会报错。

SDK state and pending events use local File storage only. HTTP delivers and acknowledges events; `clientCloud` is never accessed. There is no cross-device SDK save recovery. Without File, only in-process memory is available.

Reinitialization checkpoints all pending events before retiring the previous session. A failed local checkpoint leaves that session available for retry; memory-only hosts retain per-game, per-user queues within the current SDK instance.

`Init` 会从客户端发起非阻塞的 `/v1/config` 请求。游戏逻辑应该保留本地默认值，只在远端配置可用时读取远端值。

SDK 从 `GameAlgo.Init` 开始设置一个固定 10 秒的初始化看门狗。10 秒内拿到有效 `contextId` 就取消检查；届时仍未成功，则只通过独立的 `/v1/diagnostics/init` 接口上报一条 `initialization_timeout`，本次 Init 不重复上报，也不补发恢复事件。该接口不依赖 `contextId`，不会生成虚假 Context 或计入 DAU。显式配置 `autoFetch=false` 时不会启动看门狗。

### 服务端控制双通道（2.1.4-lua）

新鲜成功的 `/v1/config` 响应下发 4 个独立开关，不设总开关：
`gamealgoStandardReportingEnabled`、`gamealgoCustomReportingEnabled` 默认开，
`tapdbStandardReportingEnabled`、`tapdbCustomReportingEnabled` 默认关。
GameAlgo 仅明确 false 关闭，TapDB 仅明确 true 开启；旧服务端保持直连。
标准类包括内置事件、实验事件、归因、ID 关联和诊断；自定义类是游戏业务事件。
每类可仅 GameAlgo、仅 TapDB、双报或双关，同批事件按分类分流。

全部埋点及 SDK 诊断在统一出口分流，现有 Track、广告、生命周期 API 不变。
配置请求、配置文件和脚本下载继续直连。Maker 当前没有 H5 的归因/标识符绑定
公开方法；已有的上报路径均受此开关约束。游戏自行调用的 TapDB 不受 SDK 控制。

TapDB 使用已验证的 `sdk:LogEvent(name, properties)`，不附加回调参数。
`gamealgo_event` 携带完整原事件；`gamealgo_request` 携带诊断等独立请求。
完整 JSON 在同一条宿主事件内按 UTF-8 边界拆成不超过 240 字节的属性，保留
原 eventId、时间、Context、session 和 payload，不携带 HTTP 鉴权头或 SDK Key。

仅 TapDB 时，宿主缺失、抛错或返回非 `true` 不会清队列，也不会偷偷改走直连；
事件继续持久化，并使用现有 1～30 秒退避重试。双报时 TapDB 失败不阻塞直连，
直连失败重试也不会重复已记住的宿主调用。两路都关时跳过并清除队列，不积压到
重新开启后补报。开关不能撤回已发出的请求。重启后的至少一次重放仍使用原事件 ID，
DW 需据此去重。

`Flush` 结果中 `accepted` 保留直连服务端接收数；`skipped` 表示跳过直连的事件数，
`tapdbAttempted` 表示本次宿主调用数。已被优先请求确认的结束快照在后续普通批次中复用回执，计入 `skipped`。TapDB 宿主受理不代表最终落库。
新鲜配置才更新运行开关；本地缓存不会开启 TapDB。无新增逐帧队列/宿主扫描，
也不为双通道额外维护一套磁盘队列。

字段格式、DW 解码和验证范围见[双通道协议](../protocol/taptap-telemetry-routing.md)。

### TapDB 身份关联

新版本中，该身份关联同时要求 `tapdbStandardReportingEnabled=true` 和下面的旧开关开启。

TapDB 身份关联默认关闭。仅在本次 `GameAlgo.Init` 取得新鲜、有效的 `/v1/config` 响应，且 `tapdbContextLinkEnabled` 为布尔值 `true` 时，SDK 才通过 Maker 宿主的 `sdk:LogEvent(name, properties)` 尝试上报一次 `gamealgo_context_link`，用于 DW 关联 GameAlgo Context 与 TapDB 身份。游戏无需另行调用，也不要自行补报该事件。

字段缺失、为 `false` 或类型异常时，不调用或探测宿主 TapDB 接口。旧的本地配置快照不能开启本次初始化的关联；首次配置失败时保持关闭。后续成功的配置响应关闭开关时，立即丢弃待发关联并停止探测；重新开启不会重置“每次 Init 最多尝试一次”的限制。已调用宿主后，SDK 无法撤回其内部处理。此开关不控制游戏自己调用的 TapDB 上报，也不影响 GameAlgo 配置与事件采集。旧版 SDK 不识别此开关，需更新游戏内的 SDK 模块才能生效。

| 自定义属性 | 含义 |
| --- | --- |
| `gamealgo_context_id` | 本次成功配置响应的 `contextId` |
| `gamealgo_device_id` | 对应配置请求的 `userId`，默认是 GameAlgo 生成并持久化的匿名设备标识；显式传入 `userId` 时使用该值 |
| `gamealgo_is_debug` | 对应配置请求的 `isDebug`，用于区分调试数据 |

属性均为扁平值。TapDB 落库时可按 `dataname=gamealgo_context_link` 定位事件，从 `_preset.gamealgo_context_id`、`_preset.gamealgo_device_id` 读取关联键，并结合 TapDB 的 `deviceid`、`userid` 等字段处理。`gamealgo_device_id` 不等同于 TapDB `deviceid`、OAID 或 CAID。

显式 `autoFetch=false` 时，在手动 `FetchConfig` 成功且开关明确开启后上报；配置请求失败或缺少有效 `contextId` 时不上报，恢复成功并获得开启许可后再尝试。一次 Init 内的配置刷新、`NewSession` 和重复响应不会重复上报，重新 Init 后需重新获取开启许可。

该事件直接走宿主 TapDB 通道，不进入 GameAlgo 事件队列、不占用普通事件额度。宿主缺少接口、抛错或返回 `false` 都不影响配置读取和游戏初始化；不在 SDK 内重试该事件，不传额外回调参数。宿主受理不代表最终落库成功，后续仍以 TapDB 数据为准。

如果配置成功且开关开启时宿主接口尚未就绪，SDK 保留该次 Context 和身份，在更新循环中每 500ms 检查接口，持续最多 10 秒，不阻塞初始化。后续成功且开启的配置响应也会再次检查接口，但不会覆盖待发的首次身份；关闭会清除该身份，之后重新开启使用新响应的身份。只有真正调用宿主前才设置“已尝试”；调用被拒绝或抛错后不再重试。重新 Init 会清除旧的待发关联。

Lua SDK 会同时记录 UTC 时间和带 UTC offset 的客户端本地时间：通过内部自动存储持久化 `userCreatedAt` / `userCreatedLocalAt`，context 上报 `createdLocalAt`，事件上报 `timestamp` / `createdLocalAt`。自 `2.4.1-lua` 起，新用户的 `userCreatedAt` / `userCreatedLocalAt` 在首次 `/v1/config` 成功时以服务端 `serverTime` 校准并持久化，避免设备本地时钟偏差污染注册日期；在此之前（含完全离线首启），事件不含 `userCreatedAt`、`milestone` 的 `elapsedSinceRegistrationMs` 为 `nil`（服务端与数仓均兼容缺失并按接收时间兜底）。事件进入队列时即固定发生时间，延迟上传或重试不会改写。

## 读取前台耗时

```lua
local start = GameAlgo.GetForegroundTimeMs()
-- 结束业务时读取；期间允许切换 session
local elapsedMs = GameAlgo.GetForegroundTimeMs() - start
```

返回本次 `Init` 以来累计的前台运行毫秒数；`NewSession`、配置刷新和上报 `session_end` 不清零。沿用 Maker `Update.TimeStep` 计时，广告或后台暂停时允许少计。读取只访问内存，不推进计时、不写盘、不上报。SDK 自动计算的 session 时长使用同一时钟减去 session 起点；显式传入的 `sessionDurationMs` 仍遵循原覆盖规则。再次初始化或重启从零开始，读数不要跨初始化保存后相减。

## 实验

```lua
local levelGenerator = GameAlgo.Executor("level_generator")

local variant = levelGenerator.Variant("control")
local difficulty = levelGenerator.Value("difficulty", "normal")
local result = levelGenerator.Execute({ turn = 7 })
```

实验可以绑定通过 CLI 发布的不可变 `.lua` 脚本版本：

```bash
gamegrowth script publish scripts/level-dda.lua --message "level DDA v1" --json
```

Lua SDK 会根据配置中的 `script.url` 下载脚本，校验 `script.hash` 后缓存在本地，并在受限环境执行。脚本无法访问 `require`、网络、文件、`os`、`debug` 或游戏全局对象，只能读取 JSON 兼容的 `input` 并返回 JSON 兼容结果。

脚本执行兼容 Lua 5.1 的 `loadstring/setfenv` 和 Lua 5.2+ 的 `load`。如果宿主运行时关闭了动态编译能力，SDK 不会执行远端脚本，游戏继续使用本地默认逻辑。

```lua
-- level-dda.lua
return function(input)
    local failures = tonumber(input.state.failures or 0) or 0
    return {
        payload = {
            adjustment = failures >= 2 and "easier" or "keep",
        },
        diagnostics = {
            reason = failures >= 2 and "repeated_failures" or "stable",
        },
    }
end
```

脚本下载是异步的。执行前可检查：

```lua
if levelGenerator.IsReady() then
    local result = levelGenerator.Execute({ failures = 2 })
    if result then print(result.payload.adjustment) end
end
```

脚本没有准备好、hash 不一致、编译失败或执行失败时，`Execute` 返回 `nil`，游戏必须继续使用本地默认逻辑。没有绑定脚本的实验仍然返回 config-only 结果。

脚本预算依赖宿主提供可用的 `debug.sethook` 和 `debug.gethook`。接口缺失、检查失败或已有 hook 不是 Lua 函数时，SDK 会拒绝执行脚本并返回错误，不会静默退化成无限执行；已有 Lua hook 会在执行后恢复。

指令超限会终止当前脚本阶段，脚本内的 `pcall` 不能吞掉预算错误；普通业务错误与多返回值保持原语义。脚本使用独立的 `math.random` / `math.randomseed` 状态，不改变游戏的随机序列。

Instruction-limit failures escape protected calls inside the experiment. Experiments use a private random stream and restore the host's instruction hook after execution.

脚本型实验的 `Executor.IsReady()` 同时检查宿主能否执行指令预算：无法执行预算的宿主上，即使脚本已下载，`IsReady()` 也返回 `false`，游戏应继续使用本地默认逻辑。纯配置型实验不受影响。

自动脚本预取也只在宿主支持指令预算时启动；相同版本和摘要共享下载及校验，大脚本的 SHA-256 校验分散到多个 Update。脚本下载只向配置 API 的同源 HTTPS 地址（包括端口）附加 `X-GameAlgo-Key`；跨域 CDN 不携带该凭据。

纯配置型 `Execute()` 保留布尔配置，并返回独立的 `payload` 和 `assignment`。`Executor.Value()` 与 `ConfigValue()` 的数组路径从零开始，例如 `levels.0.difficulty`。

## DDA 行为窗口

```lua
local dda = GameAlgo.DDA("level_dda", { recentWindowSize = 10 })

dda.RecordBehavior("item_used")
dda.RecordBehavior("level_failed")
dda.CompleteStep("level-42")

local decision = dda.Decide({
    mode = "normal",
    progressionNo = 43,
})
-- decision.adjustment: increase / keep / decrease
```

行为窗口按 strategy 存在本地，不会自动上传。脚本未准备好、执行失败或返回非法动作时会安全返回 `keep`，并设置 `isFallback=true`。

## 配置文件

`/v1/config` 返回的配置文件会在配置拉取成功后预加载。

同一会话与配置版本的同名下载会合并，旧会话或旧配置版本的响应不写入当前缓存。请求回调与脚本缓存同样隔离游戏、用户和初始化代次。

```lua
GameAlgo.FetchConfigFile("gameplay.json", function(err, file)
    if not err then
        print(file.content)
    end
end)

local enabled = GameAlgo.ConfigValue("ads.rewarded.enabled", true, "gameplay.json")
```

## 事件

事件会先进入队列。如果配置还没准备好，`Flush` 会等待拿到 `contextId` 后再上传。普通事件默认每 5 秒批量 Flush；队列达到一个 batch 时也会立即发送。SDK 在 `Init` 内部创建独立的 Maker `LuaScriptObject` Update 接收器，用它驱动定时 Flush、15 秒请求 watchdog 和失败后的退避重试；接入方不需要自己开发定时器，也不需要修改游戏 Update 或周期调用 `GameAlgo.Update()` / `GameAlgo.Flush()`。`Flush()` 仍可用于广告关闭、会话结束、进入后台等希望立即提交的边界。自定义运行时如果不提供 Maker 事件系统，后续的 Track/Flush 仍会检查批量阈值和超时并尝试自愈，也可在测试中手动调用 `GameAlgo.Update()`。

主动调用 `Flush()` 时，即使上一批 HTTP 尚未完成或事件还没有 context，也会在返回前把 inflight batch 和剩余队列一起写入本地自动存储，并触发自动存储 Flush；不会等下一帧、定时器或上一批回调才保存退出时追加的事件。普通批次保持串行发送。

已有 context 的 `session_end` 若被普通在途请求或积压批次挡住，SDK 会在保存后立即发起最多一条额外请求，只携带最新结束快照，避免退后台后一直等待普通请求的 Lua 回调。自动生命周期、手动 `TrackSessionEnd` 后的 Flush 和 `NewSession` 共用这一路径。广告另有独立优先通道，每次最多 20 条、最多一条在途请求；广告不会等待普通请求，也不会阻塞结束快照。三个通道合计最多三条在途事件请求，均沿用四个服务端通道开关。

普通批次避开仍在优先通道发送的事件。优先请求不移走持久化队列中的事件；失败、超时或运行环境销毁后仍可用原 eventId/session/context/timestamp 重试。成功回执先保存在内存，供普通队列清理时复用，不额外写盘。并发或重启时可能出现同 eventId 的至少一次重放，由接收端去重。写入本地或发起请求不代表上传成功，callback 沿用原有上传结果／错误语义。优先通道不新增逐帧队列扫描：只在新事件、Flush 或请求完成等边界检查队列，在途 watchdog 每帧只检查固定数量的请求状态。

在途请求或失败积压期间，新增变化的定时补存间隔同样为 5 秒；累计 100 个事件变化也会提前保存。发送前、上传确认后、主动 Flush 和生命周期边界仍立即保存对应变化；没有变化不写盘。

首次离线、尚无 Context 时也按同样周期保存。里程碑先保存原事件，再提交永久去重标记；保存中断后从队列恢复原 eventId 和缺失标记，已确认的里程碑不会因重启或等待配置而重新生成。

旧版本地 JSON Lines 队列会自动迁移；所有事件块成功写入前保留完整本地检查点，迁移中断仍可恢复。事件的 ID、session、context 和发生时间保持原值，同 ID 的不同记录也保留。Legacy local JSONL is retained until all migrated local chunks are safely written.

广告播放封装、`TrackAdPlacement` 和直接 `Track("ad_view", payload)` 均在广告事件入队后立即 Flush。发送前，SDK 会把 inflight batch 和剩余队列中尚未落盘的变化写入独立事件块；下次启动自动恢复，按下述批次完成策略确认后才删除持久化副本。请求超过 15 秒没有终态回调时，watchdog 会释放请求，保留原事件，并按退避间隔重试。迟到或重复回调由 request token 忽略；成功后 SDK 会连续发送，直到所有已有 context 的事件全部排空。事件入队时即固定 `sessionId` 和已有的 `contextId`；同一 session 刷新 context 不会重绑旧事件。

SDK 自动监听 Maker 的 `AppWillEnterBackground`、`AppDidEnterBackground`、`AppTerminating`、`ExitRequested`，收到通知时生成标准 `session_end`，立即保存队列中尚未落盘的变化并触发 Flush。连续的 Will/Did 后台通知合并为一次快照；恢复 Update 后，后续单独的 Did 通知仍可兜底，不依赖前台回调重启计时。对应 `reason` 为 `app_background`、`app_terminating`、`exit_requested`，payload 同时记录 `lifecycleEvent`。该结束事件不占用普通事件额度，仍受队列容量上限约束。Maker 打开全屏广告也会触发后台通知，SDK 同样上报；同一会话后续再次退后台、退出或终止可以重复上报。不会自动切换 `sessionId`。

默认 `sessionDurationMs` 为当前会话累计的引擎运行时长：在已有的 Update 接收器中直接累加有效的 `TimeStep × 1000`，以整数毫秒生成快照。计时不维护依赖生命周期通知恢复的暂停标记；引擎在后台或全屏广告期间停止 Update 时不补算墙钟间隔。累计值只在 `Init` 或切换到不同 session 时归零，刷新 context、生命周期快照和相同 ID 的 `NewSession` 不清零。每帧计时只更新内存，不触发额外写盘或上报。自定义运行时没有 Maker Update / TimeStep 时不会凭墙钟推算游玩时长；`TrackSessionEnd` 显式提供的时长仍保留。

生命周期上报是会话时长快照，不作为游戏显式结束会话的标记；广告后继续游戏再调用 `NewSession`，仍会为旧会话生成截至切换时的结束事件。监听使用 SDK 自己的 `LuaScriptObject`，不会替换游戏的 Update 或生命周期回调。初始化存储尚未就绪时先暂存通知时刻的事件，存储就绪后保存，取得 context 后 Flush。直接杀进程而没有宿主通知时无法新建结束事件；已成功保存的队列会在下次启动恢复。

原生 Android 模拟器上的受控 Lua/HTTP/File 对照验证见 [Android 结束事件探针](tests/android/README.md)。它验证 SDK 的请求和恢复时序，TapTap/Maker 真正宿主的生命周期及原生回调行为仍需单独验收。

`GameAlgo.NewSession(sessionId, callback)` 自动为尚未结束的旧会话入队 `reason=new_session` 的 `session_end`，保留旧用户、session 和 context，时长截止切换；主动保存队列变化并立即触发 Flush，再取新会话配置，无需游戏先调用 `TrackSessionEnd()`。旧会话已手动结束时不再补报或延长时长，相同 ID 为无操作。初始化存储尚未就绪、队列全在途无法接纳结束事件，或结束事件未能写入本地队列且仍未收到确认时，返回 `nil, error` 并回调错误，**不切换会话**：旧会话继续计时，直接重试即可。HTTP 上传失败只影响补报，留队重试，不阻止本地切换。

后台空闲超限自动轮换会话默认阈值为 30 分钟，可在 `Init` 中通过可选参数 `sessionIdleTimeoutMs` 调整（默认 `1800000`；传入 `<= 0` 时回退默认 30 分钟）。

未绑定的旧事件不再随切换丢弃。重叠的配置请求按各自原会话排队，响应只绑定对应身份与调试环境的事件；当前会话可接管同一用户、同一 `isDebug` 环境的跨启动孤儿事件，旧响应不会发布为新会话的配置。已绑定事件可先发送，不被未绑定旧事件阻塞；旧会话失败重试会让出在途槽位给新会话。

队列默认最多保留 500 个事件，包含所有在途请求仍持有的事件，优先通道不另加队列容量。默认剩余 8 个位置时停止接纳普通事件，交给 `ad_view`、`session_end` 使用；最后 1 个位置专留 `session_end`。因此普通事件在总积压达到 492 条时返回 `false, "event queue is full ..."`，广告在 499 条时返回 false，结束事件仍可进入第 500 个位置。显式结束（`TrackSessionEnd`、`NewSession` 和重新 `Init`）可以替换**同一会话**尚未交给 HTTP 的心跳快照，因此队列达到上限时仍可能被接纳；其他会话的心跳不会被替换，它们是该会话时长仅剩的本地记录。初始化完成前的暂存事件采用相同规则。除心跳替换外只拒绝新事件，不腾挪或丢弃旧事件；关键事件也受总上限约束。

可通过 `maxQueueSize` 显式调整；预留量为总容量的十分之一向下取整、最多 8 个，容量小于 10 时不预留。升级时已有的更大队列不会被截断，会继续发送，积压未降到对应接纳阈值以下前不接纳新事件。payload 会在入队前做快照和 JSON 可序列化校验，非法结构不会污染整个发送队列。

事件上传采用不阻塞优先策略：有效成功响应中只要 `accepted > 0`，整批就出队，不再要求 `accepted + rejected.length` 等于发送数。其余未接收或未说明结果的事件不重试，允许丢弃；`accepted` 仍报告服务端实际接收数，不把整批出队算作全部接收成功。`rejected` 明细仅作日志和 `rejectedCount` 诊断，缺失或格式错误不会阻塞已有接收的批次。`accepted = 0` 时，只有整批都有明确的拒绝记录才出队；否则保留重试。网络错误、请求失败、无法解析的响应或非法接收数仍保留重试。日志中的 `notAccepted` 包含明确拒绝及未说明结果的事件。

自定义事件另有固定本地配额：单 `context × eventType` 1,000 条、单 context 合计 5,000 条、单 context 最多 100 种。达到阈值后 `Track` 返回 `false` 和原因、事件不入队，并通过独立 SDK 诊断接口采样报告；标准语义事件不占用这组配额。不要重试或改名绕过拒绝。

SDK 初始化从 `/v1/config` 获取当前普通事件额度，并把它作为单 Context 的本地安全上限；达到上限后新的普通事件会返回 `false` 且不入队，`purchase`、`ad_view` 不受该上限影响。该保护用于阻止错误埋点循环持续请求，服务端的每用户每日额度仍是最终判定。

测试或特殊运行环境可在 `Init` 中覆盖 `flushIntervalMs`、`flushTimeoutMs`、`maxBatchSize` 和 `maxQueueSize`；HTTP 每批最多 100 条。自动重试遵守失败退避，主动 `Flush()` 可立即重试。业务代码通常保持默认值即可。

`userId` 始终是 GameAlgo 生成并持久化的匿名设备标识，用于现有实验分流和报表。Maker 可用的 `getUserId()` 会自动写入独立的 `accountUserId`，不会替换匿名 `userId`；已知账号注册时间时也可以在 `GameAlgo.Init` 传 `accountUserCreatedAt`。context 保存完整账号身份，后续事件自动携带 `accountUserId`。

```lua
-- 业务 payload 使用扁平字段；不要嵌套 table 或数组，方便事件词典和报表直接读取。
GameAlgo.TrackEvent("level_item_used", {
    level = 3,
    itemName = "炸弹",
    remainingCount = 2,
})

GameAlgo.TrackLevelEnd({
    level = 3,
    result = "win",
})

GameAlgo.TrackMilestone("new_user", "进入第一关")

GameAlgo.TrackSessionEnd()
GameAlgo.Flush()
```

里程碑必须使用 `GameAlgo.TrackMilestone`。`GameAlgo.TrackEvent("milestone", ...)`
是自定义事件入口，会实际发送 `_milestone`，不能用于标准里程碑漏斗。

Lua SDK 为存量版本保留嵌套 JSON 的传输兼容，但新接入和新增字段一律使用上面的扁平 payload。需要描述多个属性时，把它们拆成稳定、含义明确的顶层字段，不要把业务对象或数组直接塞入事件。

### Maker 激励视频（`2.9.0-lua`+ 纯埋点接入）

先通过 CLI 注册本游戏的广告位（`reward` / `CNY`，不要默认使用 `USD`），将返回的 `gap_*` ID 写入游戏点位常量。名称、广告类型和币种由服务端按登记定义补齐；业务 key/name 和其他游戏的 ID 不能代替登记 ID。

`2.9.0-lua` 起，**广告创建、预加载、展示、重试与销毁完全由游戏直接调用 Maker 官方 `sdk.RewardedVideoAd` 负责**（禁止与旧接口 `sdk:ShowRewardVideoAd` 混用），GameGrowth SDK 只负责 3 个纯埋点接口：

1. **`GameAlgo.TrackAdOffer(adPlacementId, payload)`**：激励广告按钮露出且可点击时调用（`ad_offer`，内置 1s 防抖与内存聚合）。
2. **`GameAlgo.TrackRewardAdClose(adPlacementId, result, payload)`**：在原生 `sdk.RewardedVideoAd.onClose(result)` 回调内**无论是否完播都调用**（`ad_view`）。SDK 自动通过 `GameAlgo.ExtractAdTrackId(result)` 提取平台 `trackId`（收入先填 `0`、平台按 `trackId` 回补真实收入），自动写入 `rewarded = (result.isEnded == true)`，自动按 `trackId` 幂等去重，并立即 Flush。**仅当 `result.isEnded == true` 时发放游戏奖励。**
3. **`GameAlgo.TrackAdFail(adPlacementId, errorOrReason, payload)`**：在 `load(cb)` 返回 `success == false` 或 `sdk.RewardedVideoAd.onError(err)` 回调内调用（`ad_fail`）。支持直接传宿主原始错误 table/字符串，自动提取 `errorCode` / `errorMessage` 并分类 `reason`（如 `no_fill`、`load_failed`、`load_timeout`、`show_failed`）。

#### 完整接入示例（`sdk.RewardedVideoAd` + `ad_offer` / `ad_view` / `ad_fail`）

```lua
local AD_PLACEMENTS = {
    classic_revive = "gap_0123456789abcdef0123456789abcdef",
}

local adLoaded = false
local adShowing = false
local currentPlacementId = nil
local currentPayload = nil
local attemptSettled = true

-- 1. 广告入口弹出且可点时，记一次 ad_offer，并按需预加载（避免游戏刚启动 t=0 盲目空拉）
function OnRevivePopupShown(round, wave)
    GameAlgo.TrackAdOffer(AD_PLACEMENTS.classic_revive, { round = round, wave = wave })
    if not adLoaded and sdk and sdk.RewardedVideoAd then
        sdk.RewardedVideoAd.load(function(ok, err)
            if ok == true then
                adLoaded = true
            else
                adLoaded = false
                -- 若本次预加载对应玩家正在等待的点击，可在此处记一次 ad_fail
            end
        end)
    end
end

-- 2. 玩家点击看广告按钮
function OnReviveAdClicked(round, wave)
    if adShowing then return end
    local ad = sdk and sdk.RewardedVideoAd
    if not ad then
        GameAlgo.TrackAdFail(AD_PLACEMENTS.classic_revive, "host_unavailable", { round = round, wave = wave })
        ShowAdUnavailable()
        return
    end

    currentPlacementId = AD_PLACEMENTS.classic_revive
    currentPayload = { round = round, wave = wave }
    attemptSettled = false

    local onClose, onError
    local function cleanup()
        adShowing = false
        if ad.offClose and onClose then pcall(ad.offClose, onClose) end
        if ad.offError and onError then pcall(ad.offError, onError) end
    end

    onClose = function(result)
        if attemptSettled then return end
        attemptSettled = true
        adLoaded = false
        cleanup()
        -- 无论 isEnded 真假都必须调用 TrackRewardAdClose 上报 ad_view（SDK 自动提取 trackId 与 rewarded）
        GameAlgo.TrackRewardAdClose(currentPlacementId, result, currentPayload)
        if type(result) == "table" and result.isEnded == true then
            RevivePlayer()
        end
    end

    onError = function(err)
        if attemptSettled then return end
        attemptSettled = true
        adLoaded = false
        cleanup()
        -- 每次失败展示最多上报一次 ad_fail；原始 err table 会自动提取 errorCode / errorMessage
        GameAlgo.TrackAdFail(currentPlacementId, err, currentPayload)
        ShowAdUnavailable(err)
    end

    local function playNow()
        adShowing = true
        ad.onClose(onClose)
        if ad.onError then ad.onError(onError) end
        -- 可选：通知 SDK 正在展示全屏广告，避免退后台时误提前 flush currency_summary
        GameAlgo.SetAdShowing(true)
        ad.show()
    end

    if adLoaded then
        playNow()
    else
        ad.load(function(ok, err)
            if ok == true then
                adLoaded = true
                playNow()
            else
                onError(err or { reason = "load_failed", errMsg = "ad load failed" })
            end
        end)
    end
end
```

#### 避坑清单
- **不要在 `result.isEnded == false` 时跳过 `TrackRewardAdClose`**：提前关闭仍然是真实广告曝光（`ad_view` 带 `rewarded = false`），仅业务发奖判断 `result.isEnded == true`。
- **用 `attemptSettled` 防止同一次失败双报 `ad_fail`**，并在 `cleanup()` 中解绑 `offClose` / `offError` 避免多次播放叠加回调。
- **严禁混用 `sdk.RewardedVideoAd` 与旧接口 `sdk:ShowRewardVideoAd`**；旧版封装 `GameAlgo.ShowRewardVideoAd` 仅在运行时作为 `@deprecated` 兼容壳保留给尚未升级的老项目，新接入一律使用上方纯埋点方式。

客户端 HTTP 请求由 `HttpTransport.lua` 异步执行，不依赖 update loop 轮询网络进度。SDK 会通过独立 `LuaScriptObject` 自行驱动定时 Flush、watchdog 和失败重试，开发者不需要自己开发定时 Flush，也不需要新增 Update 调用。Transport 会持有活动请求对象直到终态回调，创建、参数设置或 `Send` 的同步异常会转换成普通请求错误，同一请求只允许结算一次。

### Maker HTTP 全局变量兼容性

TapTap Maker / UrhoX 的 `http` 可能由 Lua 全局环境的元表动态提供。普通的 `http` 访问可以正常触发元表查找，但 `rawget(_G, "http")` 会绕过元表并错误返回 `nil`，最终导致 SDK 报 `http client unavailable in this runtime`。

**禁止使用下面的方式检测 HTTP 能力：**

```lua
if rawget(_G, "http") == nil then
    -- 错误：Maker 中可能把可用的 http 判断为不存在。
end
```

如果自定义 HTTP transport，必须通过普通全局访问并用 `pcall` 安全探测：

```lua
local okHttp, httpManager = pcall(function()
    return http
end)

if not okHttp or httpManager == nil then
    callback("http client unavailable in this runtime", nil)
    return nil
end

local client = httpManager:Create()
```

官方 `HttpTransport.lua` 已包含这一兼容处理。接入游戏时应整体使用官方文件，不要额外添加基于 `rawget(_G, "http")` 的本地兜底补丁。

## 可选性能监控模块

独立的性能监控模块（`Performance.lua`、`PerformanceDelivery.lua`、`PerformanceBudgetStore.lua`）默认关闭，仅在业务显式创建时生效。

- **上报边界与脱敏：** `_sdk_perf_fault` 可能携带 `error_name`（≤ 80B）、`error_message`（≤ 300B）、`error_stack`（≤ 1200B）及最多 8 条 `breadcrumbs`（每条 ≤ 64B）。内置脱敏会自动擦除 URL query/fragment、`Bearer` 令牌与 GameGrowth 各类 API Key（`ga_live_*`、`ga_test_*`、`ga_admin_*`、`ga_org_*`、`ga_setup_*`、`ga_game_*`）；请勿把玩家个人敏感信息写入自定义错误文案、面包屑或上下文回调。
- **控量机制与隔离存储：** 性能事件由 `PerformanceDelivery` 通过单用户持久化每日预算控量（与普通事件配额独立叠加；`ad_offer` / `ad_fail` / `currency_summary` 豁免普通事件配额，`_sdk_perf_*` 不豁免）。在 TapTap Maker 中创建持久化预算存储请直接调用 `PerformanceBudgetStore.newMakerFile()`（独立双银行快照文件 `gamealgo_perf_budget_v1.json`，**严禁**传入另行创建的默认 `MakerAutoStorage.New()` 实例，避免与核心 SDK 共用快照文件互相覆盖）。
- **无 `os` 沙箱宿主：** 若宿主移除了 Lua 全局 `os` 库，创建时请传入 `wallNow`（以及 `PerformanceDelivery` 的 `now`）。
- 完整跨端性能接入说明见上游仓库：[GameAlgoClient performance/INTEGRATION.md](https://github.com/sunyuhao-code/GameAlgoClient/blob/main/performance/INTEGRATION.md)。

最小接入示例（Maker 隔离持久化预算 + 复用 `GameAlgo.Track` 上报）：

```lua
local Performance = require("sdk.Performance")
local PerformanceDelivery = require("sdk.PerformanceDelivery")
local PerformanceBudgetStore = require("sdk.PerformanceBudgetStore")

local snap = GameAlgo.Snapshot()
local budgetStore = PerformanceBudgetStore.newMakerFile()
local delivery = PerformanceDelivery.new({
    scope = "my_game:" .. tostring(snap.userId),
    sessionId = snap.sessionId,
    track = function(eventType, payload) return GameAlgo.Track(eventType, payload) == true end,
    isCurrentIdentity = function() return GameAlgo.Snapshot().sessionId == snap.sessionId end,
    storage = budgetStore,
})
local perf = Performance.new({
    enabled = true,
    sessionId = snap.sessionId,
    monitoringId = "mon_" .. tostring(snap.sessionId),
    buildId = "1.0.0",
    now = function() return GameAlgo.GetForegroundTimeMs() end,
    sink = function(event) return delivery:accept(event) end,
})
-- 每帧驱动：perf:frame(); delivery:update()
```

## 排行榜（Pro / Enterprise）

无需自建后端即可接入全服总榜、日榜、周榜、月榜与自定义赛季榜；单个 `boardKey` 上报一次自动更新全部启用周期：

```lua
-- 1. 首次提交（传入 displayName / metadata 会主动绕过本地 best 去重以确保资料同步）
GameAlgo.SubmitScore("endless_score", 3200, {
    displayName = "小鸟一号",
    metadata = { level = 15 },
    returnPeriod = "weekly",
}, function(err, result)
    if not err then
        print("本周排名:", result.primaryPeriod.rank)
    end
end)

-- 2. 后续纯分数提交（未传 displayName/metadata 且在服务端 dedupTtlMs 有效期内未破纪录时，本地直接返回免发 HTTP）
GameAlgo.SubmitScore("endless_score", 2800, {
    returnPeriod = "weekly",
}, function(err, result)
    if not err then
        print("是否本地去重:", result.deduped == true)
    end
end)

-- 查询榜单（一次返回 Top N + 我的实时排名 + 可选前后邻居）
GameAlgo.GetLeaderboard("endless_score", {
    period = "weekly",
    periodKey = "current", -- 上一期结算可传 "previous"
    limit = 50,
    aroundMe = 3,
}, function(err, board)
    if not err then
        print("榜首:", board.entries[1] and board.entries[1].score)
    end
end)

-- 轻量查自己排名（例如启动时查上周结算排名用于发奖）
GameAlgo.GetMyRank("endless_score", {
    period = "weekly",
    periodKey = "previous",
}, function(err, res)
    if not err and type(res.me) == "table" then
        print("上周排名:", res.me.rank)
    end
end)
```

## 云后端（Pro / Enterprise）

托管云后端（L1 云存档 / 短码分享 / 共享 KV 与 L2 权威云动作）**仅对 Pro / Enterprise 组织开放**，且 **`prod` 与 `test`（含 `isDebug = true`）环境统一校验**（Free 组织调用将返回 HTTP `403 forbidden`，响应体附带 `details.feature = "cloud_backend"`）。

使用云后端需将 `Init` 中的 `baseUrl`（或单独传入 `cloudBaseUrl`）指向国内 `https://gamegrowth.dirichlet.cn`（海外 `https://gamegrowth.dirichlet.ai`）：

```lua
GameAlgo.Init({
    baseUrl = "https://gamegrowth.dirichlet.cn", -- 或保留旧 baseUrl 并单独设置 cloudBaseUrl
    gameKey = "ga_live_xxx",
    experimentIntegrationVersion = 1,
})

-- 1. L1 云存档读写（支持 ETag/304 透明缓存与 expectedRevision CAS 乐观锁）
GameAlgo.GetCloudSave("main", function(err, save)
    if err then return end
    local rev = save.revision or 0
    local data = save.exists and save.data or { coins = 0, level = 1 }
    data.coins = (data.coins or 0) + 50
    GameAlgo.PutCloudSave("main", data, { expectedRevision = rev }, function(putErr, putRes)
        if putErr and putRes and putRes.error == "revision_conflict" then
            -- 冲突时服务端直接在 putRes.current 返回最新版本，可按需合并重试
            print("版本冲突，服务端最新 rev:", putRes.current.revision)
        end
    end)
end)

-- 2. L1 不可变短码分享（蓝图 / 卡组 / 穿搭）与公开共享 KV 查询
GameAlgo.CreateCloudShare({ deck = { 101, 204, 309 } }, { category = "deck" }, function(err, res)
    if not err then
        print("分享码:", res.code)
        GameAlgo.GetCloudShare(res.code, function(_, loaded)
            print("读取分享:", loaded and loaded.category)
        end)
    end
end)
GameAlgo.QueryCloudKvByScore("market", { minScore = 100, order = "desc", limit = 20 }, function(err, res)
    if not err then print("命中条数:", #res.items) end
end)

-- 3. L2 权威云动作（Rust QuickJS 沙箱执行 + requestId 幂等防重）
GameAlgo.InvokeCloudAction("gachaDraw", { cost = 100 }, { requestId = "draw_001" }, function(err, res)
    if not err then
        print("抽卡结果:", res.data and res.data.coins, "是否重放:", res.replayed)
    end
end)
```
