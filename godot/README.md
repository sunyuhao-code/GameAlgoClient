# GameGrowth Godot SDK

GameGrowth 原名 GamePropel / GameAlgo，现有 `GameAlgo*` API、模块名和安装路径继续兼容。

这是符合 Protocol v1 的 Godot 4 SDK。配置、实验和归因仍由 GDScript 直接访问 GameAlgo HTTPS API；事件队列与 `/v1/events/batch` 上传使用包内的跨平台原生 GDExtension，使 Android/iOS 停止 Godot 帧循环后仍能完成 ACK。

GDScript HTTPS transport 默认使用 `HTTPRequest.use_threads = false`。请求仍是异步的，但网络轮询由 Godot 主循环驱动；这样超时、取消、销毁 Client 或退出 App 时不会在主线程同步等待卡在 TLS read 的 HTTP worker。这个设置只影响配置、归因、设备标识符和诊断等非事件请求，不改变原生事件 `flush()`。

支持 `android` 和 `ios` 两个原生导出目标；如需将 Godot 4 导出为 Web 并部署到 **TapTap H5 小游戏**，请使用通过 `JavaScriptBridge` 桥接 `@gamepropel/sdk-taptap-h5` 的专用适配模块，详见 [TAPTAP_H5.md](./TAPTAP_H5.md)。桌面导出（macOS / Windows / Linux）不支持：GameAlgo 服务端只接受 `ios`、`android`、`maker`、`web` 四个平台值，原生客户端在桌面构建下会在 `configure` 时以 `invalid_platform` 拒绝，不会发出请求。

## 安装

从 GitHub Release 下载 `gamealgo-godot-<version>.zip`，把里面的 `gamealgo/` 整个目录放到游戏项目的 `res://addons/gamealgo/`。包里已经含 GDScript、`.gdextension` 和 iOS / Android 的运行时二进制，不需要自己构建。

发布包按语义化版本 tag 触发，和 Android AAR 同一个 Release。

Android 导出需要在 **Project Settings / Plugins** 启用 **GameAlgo**，并启用导出预设的 **Gradle Build / Use Gradle Build**。编辑器插件会打包 `runtime/android/gamealgo-lifecycle.aar`。该桥接库监听同一进程内所有 Activity（包括广告 Activity），直接调用原生事件后端；缺少桥接库时 `configure` 返回 `android_lifecycle_unavailable`。

支持 `android` 和 `ios` 两个导出目标。

2.1.4 起，原生 Rust 绑定按需解析实际调用的引擎接口，兼容裁掉未使用的 3D / XR 功能的 2D 导出模板。自定义引擎仍需保留 GDExtension 以及 SDK 实际使用的接口。

2.1.6 起，原生事件上传器复用持久 HTTP 连接池并在陈旧连接异常时单次重试，默认与生命周期 `flush()` 预算提升至 10 秒，`session_end` 超批量优先装入首批，并在切回前台、启动恢复及 `bind_session_context()` 绑定完成后立即补发；iOS 后台任务改由带 `expirationHandler` 的 Objective-C 封装托管，避免切后台超时被系统终止。

iOS 的运行时是 **framework 而不是裸 dylib**：dyld 按二进制自带的 install name 解析嵌入的库，只有 framework bundle 能带上这个名字。设备和模拟器各一份（`runtime/ios/` 和 `runtime/ios-simulator/`），两份都要放进去，否则对应环境里运行时单例加载不出来，SDK 会以 `native_event_backend_unavailable` 拒绝配置。

本仓库的 `godot/project.godot` 和 `godot/tests/` 只用于跑测试，游戏不需要。

### 从源码构建

只有改运行时本身或在本仓库跑测试时才需要：

```bash
npm run build:godot-runtime -- ios android   # 发布目标
npm run build:godot-runtime                  # 当前主机（macOS），仅测试用
```

iOS 部署目标 13.0，Android 走 cargo-ndk，与 iOS / Android SDK 的下限一致。macOS 构建只是本仓库跑运行时契约测试的宿主产物，不随游戏发布，也不进发布包。

Android 源码构建还需要 JDK 17 和 Android SDK 35；构建脚本会运行生命周期单元测试、生成桥接 AAR，并与原生库一起安装到 addon 的 `runtime/android/`。

### 系统版本上报

`/v1/config` 的 `device` 自动携带系统和设备信息。Android 与原生 Android SDK 使用相同口径：`osVersion` 读取 `Build.VERSION.RELEASE`（例如 `"14"`），`sdkInt` 读取 `Build.VERSION.SDK_INT`（例如 `34`，JSON 数字）。不再把 Godot `OS.get_version()` 返回的 API 级别／构建号放入 `osVersion`；系统接口不可用或字段无效时省略相应字段。iOS 仍使用 `OS.get_version()`，不受此调整影响。

接入方在 `configure` 的 `device` 选项中显式提供的同名字段仍优先于自动采集值。旧会话持久化的配置请求保留原始设备信息，不会在重试时改写。

## 已有进度玩家

可选初始化参数 `is_old_user` 用于区分 SDK 接入前已有游戏进度的玩家：true 为已有进度，false 为确认的新玩家，未知则省略。由游戏在初始化前读取必要存档并判断，不能只看文件是否存在。SDK 持久化该用户首次明确值，后续启动或重新开档不覆盖。仅 `new_user` 标准漏斗的分母与节点人数排除老玩家；其他类型里程碑、SDK 注册时间、留存与 LTV 沿用原规则。在 `configure(options)` 中传入，使用 GDScript snake_case，线上 config 字段为 `isOldUser`。

## 最小接入

```gdscript
const GameAlgoClient := preload("res://addons/gamealgo/gamealgo_client.gd")

var client := GameAlgoClient.new()
add_child(client)

client.configure({
    "game_key": "ga_live_xxx",
    "base_url": "https://gamegrowth.dirichlet.cn", # 海外使用 https://gamegrowth.dirichlet.ai
    "platform": OS.get_name().to_lower(),
    "experiment_integration_version": 28,
    "storage": MyJsonStore.new(),
    "measurement_allowed": true,
})
await client.start()
```

`ga_live_xxx` 只是占位。实际接入必须使用真实 `ga_live_*`；没有真实 key 时，AI Agent 应使用 `ga_admin_*` 通过 GameAlgo CLI 创建或读取。`ga_admin_*` 不能放进客户端。

`experiment_integration_version` 来自 `gamegrowth experiment integration-version create`，必须固定在发布代码里，不能运行时查 latest。

### 读实验和配置

```gdscript
var dda := client.executor("level_dda")

var group := dda.variant("control")
var pacing := dda.string("pacing", "flat")
var rows := dda.integer("tray.initialRows", 2)
var enabled := dda.boolean("enabled", false)

var decision: Dictionary = await dda.execute({"turn": 7})
```

未分组的 key 一律返回本地默认值，绝不编造分组或配置。

### 埋点

```gdscript
client.tracker.track_level_start({"levelId": "level_1"})
client.tracker.track_level_end({"level": 3, "result": "win"})
var admitted := client.tracker.track("ad_view", {
    "adPlacementId": ad_placement_id,
    "revenue": 0.018,
    "network": "admob",
    "trackId": callback_track_id,
})
# 在 MAX paid callback 内调用。无需 await 也会先启动原生后台任务。
if admitted:
    client.flush(2500)
client.tracker.track_purchase("starter_pack", 4.99, "CNY", {})
client.tracker.track_session_end()
var result: Dictionary = await client.flush()
# result: ok, accepted, remaining, timed_out, error, acked_event_ids
```

`ad_placement_id` 来自本游戏 CLI 注册结果；payload 携带 `adPlacementId`、真实 `revenue` 和可选 `network` / `trackId`。服务端补齐名称、类型和币种，币种必须与回调金额一致。trackId 仍取真实回调，每次有效曝光只上报一次；加载失败、未填充或展示前失败不报曝光。

Payload 的字段名兼容 `String` 和 `StringName`：`payload.result = "win"` 与 `payload["result"] = "win"` 上报相同字段。SDK 将顶层键及 `StringName` 字符串值转成普通字符串；嵌套字典和数组中的 `StringName` 同样受支持，仍按现有协议编码为 JSON 字符串。不修改调用方字典，非字符串键、非法数值、无法编码的类型和超深嵌套仍按原规则过滤。

事件入队时即固定 `eventId`、UTC `timestamp`、本地 `createdLocalAt` 和当前 `sessionId`，延迟上传或重试不会改写发生时间。所有事件（包括已绑定 context 的广告和会话事件）先确认原生队列落盘，再返回 `true`；这个返回值表示本地持久化接纳，不表示服务端收到。默认每批最多 100 条；队列达到 100 条或经过 30 秒时自动 flush。

原生队列按新增、context 绑定、ACK 移除和会话变化写入增量记录，每 256 次提交整理一次快照，旧记录在后台清理；旧版快照自动读取，整理中断时通过提交序号避免重复恢复。GDScript 入队只接收原生队列变更，原生后台发生 ACK 等变化时再同步镜像，避免每条事件都跨桥复制和解析整个队列。配置与归因恢复由队列变化或重试期限唤醒，空闲帧不再扫描恢复队列。

`flush(timeout_ms)` 是统一接口。Android/iOS 默认使用与 `SceneTree`、帧循环及 `HTTPRequest` 回调无关的原生 worker；超时是整个 drain 的总预算，队列超过一批时会在预算内连续发送。多个同时发生的 flush 会串行合并到当前任务。

事件上传与 Maker 使用相同的不阻塞优先策略：有效成功响应中 `accepted > 0` 就原子移除整批，不要求 `accepted + rejected.length` 凑齐发送数；未接收或未说明结果的其余事件允许丢弃、不重试。`accepted` 保留服务端实际接收数，日志中的 `notAccepted` 表示该批其余事件。`rejected` 明细仅用于诊断，缺失或格式错误不会让已有接收的批次重试。`accepted = 0` 时，只有整批都有明确的拒绝记录才出队；否则保留。超时、断网、请求失败、无法解析或非法的接收数，以及本地落盘提交失败，仍保留原 `eventId` 供重试。

`acked_event_ids` 表示服务端响应触发上述批次完成判定的事件 ID，包含明确拒绝或允许丢弃的事件，不等于逐条接收成功的 ID 列表；本地提交失败时仍可能保留在队列中，应结合 `ok`、`remaining` 和 `error` 判断。不能用它的长度代替 `accepted`。原生 worker 与 GDScript 后备发送路径遵守相同规则。

SDK 在应用暂停/关闭通知时自动以 10 秒预算补一次 flush，但这不能代替 paid callback 中的显式调用：Android force-stop 没有可靠回调，而且 `OnPause` 可能早于 MAX `onPaidEvent`。SDK 不理解 rewarded/interstitial 业务规则，因此由 App 在对应 paid callback 成功入队后触发。

Android 还会在同一进程的所有 Activity 都停止、持续 100ms 后，原生生成并同步持久化 `session_end`，再以 10 秒预算启动上传（复用长连接并在队列超批时优先发送 `session_end`）。正常切换到全屏广告 Activity 保持前台，不会结束会话；从广告页按 Home 则会结束。配置变更引起的 Activity 重建不触发结束。监听与 Godot 帧循环无关，已有游戏层 `track_session_end()` 调用可以保留；每次真正退后台仍可产生新的结束事件，不按 `sessionId` 做全局去重。返回前台不会自动创建新 session，仍由游戏调用 `new_session()`；若队列中仍有待传的已绑定事件，返回前台及启动/绑定 context 后会立即补传。

Android 同时监听应用级 `onTrimMemory(TRIM_MEMORY_UI_HIDDEN)` 和动态注册的 `SCREEN_OFF` 广播。UI 已不可见或设备进入非交互状态时立即走同一条原生持久化和 Flush 路径，无需等待所有 Activity stopped 或额外的 100ms。前台心跳随后台状态停止；重复后台信号和迟到的 stopped 不会重复切换同一次状态。Activity resumed 时检查设备交互状态并恢复前台；`SCREEN_ON` 只有在应用仍有 resumed Activity 且未收到 UI 隐藏通知时才恢复，停在锁屏界面或桌面不会仅因亮屏就恢复会话。其他内存压力通知不作为 UI 隐藏处理。这些监听无需游戏额外接入，也不会更换 `sessionId`。

iOS 在原生层监听 `UIApplication` 的整体前后台和 `willTerminate` 通知，同时监听 `UIScene` 的前后台通知，不依赖 Godot 暂停通知或帧循环。展示全屏广告、控制中心和权限弹窗引起的失焦不会结束会话；真正进入后台或收到退出通知时立即同步持久化 `session_end`，再用 10 秒预算、连接复用与有限后台执行任务尝试上传，失败事件留待回前台或下次启动/绑定 context 时立即补传。监听内置于 iOS framework，无需修改游戏的 AppDelegate 或 SceneDelegate，也不需要声明长期后台运行权限。多 Scene 时按整个 App 的状态处理，仍有其他前台 Scene 时不因单个 Scene 退后台就结束会话。游戏已有的 `track_session_end()` 可以保留，返回前台仍不自动新建 session。

Android/iOS 原生队列对同一用户、Session 和 debug 标记的自动及手动 `session_end` 共用 1 秒重入保护，保留首条，窗口内不新增事件，也不延长窗口。被合并的结束仍会关闭并保存会话标记，默认的手动 `track_session_end()` 仍返回成功并尝试 flush；传入 `flush_immediately=false` 时仍由调用方控制 flush。新 Session 和重启恢复事件不受旧窗口限制，超过窗口后仍可再次上报。保护只读取并更新一个内存记录，不扫描队列，也不增加定时器。

Android 和 iOS 在测量获准后，原生队列同时保存未关闭会话及最后观察到的时间；前台每 10 秒更新一次，广告播放期间也继续更新。进程被直接杀死时，下次获准测量并配置 SDK 后为旧会话补 `reason=process_restart`、`recovered=true`、`endTimeEstimated=true` 的 `session_end`。补报保留旧 `sessionId/contextId`，时间和时长按最后一次观察估算，不把两次启动之间的间隔算入会话。后台正常生成的结束事件使用 `reason=background`。补报与新会话标记在同一次原子增量记录中提交，重试保留原事件 ID。测量未授权时不生成标记或事件，明确撤回时一并清除。

前台会话切换调用 `await client.new_session()`，无需 App 预先手动报结束。Android/iOS 原生队列会为尚未结束的旧会话生成 `reason=new_session` 的 `session_end`，保留旧用户、session 和 context，时间及 `sessionDurationMs` 截止本次切换；旧结束事件与新会话标记原子落盘后立即触发 flush，不等待上传成功才切换或请求新配置。旧 context 尚未取得时，结束事件留队等待原会话的配置恢复。已由原生后台监听或 App 手动结束的会话不再补报，不会把后台间隔延长到旧会话；正常广告展示仍不会自行切换会话。落盘失败保留旧会话并返回 `false`；传入当前相同的 session ID 为无操作。

配置请求失败时，`start()` / `new_session()` / `refresh()` 返回实际失败（`new_session()` 的本地切换已提交，不因配置或上传失败回滚）；SDK 在后续 `_process` 中按 1、2、4、8、16、32、60 秒退避自动重试，之后间隔最多 60 秒，不阻塞游戏。未取得 context 的事件立即持久化，并跨后续会话与重启保留。恢复使用原会话保存的 `/v1/config` 请求原文（包括 `sessionId`、`createdLocalAt`、平台、版本和设备信息），只给该会话的未绑定事件补上服务端返回的真实 context。历史响应不会发布为当前会话的实验分组。冷启动缓存仍可提供实验分组与配置，但它的旧 context 不会绑定新会话；新事件等待自己会话的真实 context。已绑定的事件可以先上传，不被未绑定的旧事件阻塞。

队列上限覆盖待发送、重试及在途事件的总数，并在恢复旧磁盘队列时同样生效。满队列按原始入队顺序淘汰最旧的非在途事件；如果全部容量都已在途，新事件返回 `false`，不会把被丢弃的新事件声称为已接受。在途事件的 ID 和内容保持到请求完成。新事件落盘失败时返回 `false`，不保留该事件、不淘汰旧事件，也不消耗配额或里程碑去重记录；存储恢复后可以重试。事件移除确认落盘后，不再需要的旧会话恢复请求也会清理。

原始配置请求在每次请求／后台重试及应用暂停时重新确认落盘，写入失败发出 `config_request_persistence_failed`，后续写入继续使用同一份请求。存储适配器持续返回写入失败时只能保留内存状态并记录日志，无法保证进程退出后的恢复。

国内游戏的广告和付费事件统一使用 `CNY`，不要默认 `USD`。

`sessionDurationMs` 使用原生 1 秒采样累计：每次直接读取系统当前前后台状态，单次最多累计 1 秒，不追补暂停期间的长间隔，也不依赖收到前台通知才能恢复。后台不累计；广告期间原生采样能运行时可累计，暂停时允许少计。手动结束、生命周期结束及会话切换共用这一计时值。每秒只更新内存，原有 10 秒心跳和事件操作负责持久化；强杀恢复取最后保存的累计值，不计重启间隔。桌面／纯 GDScript 回退在 `tick` 中按同样的 1 秒上限累计。

## 读取前台耗时

```gdscript
var start := client.get_foreground_time_ms()
# 业务结束；期间允许 new_session()
var elapsed_ms := client.get_foreground_time_ms() - start
```

`client.tracker.get_foreground_time_ms()` 返回同一读数。累计值属于本次 SDK 初始化，配置刷新、会话切换和 `session_end` 不清零；重新配置 SDK 或重启从零开始，不要跨初始化保存后相减。读取只访问内存，不推进采样、写盘或发送事件。沿用原生／GDScript 回退现有的 1 秒采样口径，广告挂起可能少计；SDK 自动 session 时长使用同一累计时钟减去 session 起始读数。原生计时沿用测量授权控制，未开始测量时不累计。

### Milestone 去重

```gdscript
client.tracker.track_milestone("new_user", "进入第一关")
```

不要使用 `track_event("milestone", ...)`；它是自定义事件入口，会实际发送
`_milestone`，标准里程碑漏斗不会读取它。

同一个 `milestoneType` + `milestonePoint` 组合只会上报一次，重复调用返回 `false`。已绑定 context 的里程碑会持久化，重启后不会再报；还没拿到 context 时到达的里程碑随未绑定事件持久化，切换 session 和重启后继续去重，事件绑定 context 后转为已到达记录。调试和正式构建的记录互相隔离。

`elapsedSinceRegistrationMs` 由 SDK 依据持久化的注册时间计算并覆写，接入方传入的值会被丢弃。两个字段缺任意一个时不做去重，事件照常上报。

### 自定义事件配额

自定义事件有固定的本地配额：单 `context × eventType` 1,000 条、单 context 合计 5,000 条、单 context 最多 100 种。达到阈值后 `track` 返回 `false`、事件不入队，并异步采样上报一条 SDK 诊断。标准语义事件（`level_start`、`level_end`、`ad_view`、`purchase`、`session_end`、`milestone`）不占用这组配额。

不要重试或改名绕过拒绝。配置还没返回 context 时产生的事件先记在本次 session 的暂挂额度上，context 到达后连同事件一起并入该 context；切换 session 后，旧事件和暂挂额度保留等待旧会话自己的 context，新会话使用独立的暂挂额度。

SDK 初始化从 `/v1/config` 获取当前普通事件额度，并把它作为单 Context 的本地安全上限；达到上限后新的普通事件会返回 `false` 且不入队，`purchase`、`ad_view` 不受该上限影响。该保护用于阻止错误埋点循环持续请求，服务端的每用户每日额度仍是最终判定。

## 归因

### Adjust 初始化前注入用户身份

启用 Adjust Server Callback 时，先确认 GameGrowth `configure()` 返回 `true`，再从 `user_identity()` 读取持久化身份，并在初始化 Adjust SDK 前设置全局 callback 参数：

```gdscript
# 游戏内的适配函数，不是 GameGrowth SDK API。
# set_global_parameter 绑定当前 Adjust 插件的真实 setter，签名为 (key, value)。
func configure_adjust_identity(client, set_global_parameter: Callable) -> bool:
    var identity: Dictionary = client.user_identity()
    var user_id := String(identity.get("userId", ""))
    var user_created_at := String(identity.get("userCreatedAt", ""))
    if user_id.is_empty() or user_created_at.is_empty() or not set_global_parameter.is_valid():
        return false
    set_global_parameter.call("gamealgo_user_id", user_id)
    set_global_parameter.call("gamealgo_user_created_at", user_created_at)
    return true
```

这两个参数名是服务端协议字段，保持原样。身份值必须使用 SDK 原值；`userCreatedAt` 是 UTC 注册时间，不能替换为当前时间、Adjust 安装时间或 `userCreatedLocalAt`。读取身份不需要等待远端配置；现有客户端仍需调用 `start()` 启动配置和事件通道，保持启动异步，不阻塞首屏。

示例返回 `true` 只表示身份非空且两次 setter 调用已执行，不代表原生插件已确认设置成功，也不证明安装回调已接收或关联。适配函数应按项目所用 Adjust 插件的返回值、错误或日志核对实际设置结果。

Godot SDK 不自带 Adjust 插件，也没有 `configureAdjustServerCallbackParams` 或对应的 snake_case helper。游戏应根据现用插件连接真实的归因变化和 ADID 回调，并在正式构建中保留这些接线。

### 归因回调与设备标识

接了 Adjust 等归因 SDK 时，每次归因回调返回后都可以调用 `set_attribution`：

```gdscript
await client.set_attribution("adjust", {
    "network": "Google Ads",
    "campaign": "launch_cn",
    "adgroup": "creative_a",
})
```

SDK 会自动带上 `platform`，计算并保存服务端确认的 `attributionHash`。同一份归因成功 ack 后不会重复上传。每个 provider 的最新待发送归因先持久化；网络失败后按 1–60 秒退避自动重试，重启后继续。未提供 `attributed_at` 时记录首次回调的时间，重试保留原始归因内容、hash、时间、用户与会话。一个 provider 同时最多一个请求在途，旧回包不能删除较新的待发送归因。接入方不需要自己维护重试状态或 hash。

`set_attribution()` 的 `ok` 表示实际上传／已确认去重的结果。网络失败、等待 context 或排队等待同 provider 的在途请求时返回 `ok: false`，不把入队当成服务端成功。后台重试不会改写公开的 `last_error`。

广告归因有独立的授权开关，不改变基础事件的 `measurement_allowed`：

```gdscript
# 授权未确定时，在 configure 选项中设 attribution_allowed = false。
# 默认 true 是为了兼容既有接入；应用应显式传入自己的授权状态。
client.set_attribution_allowed(false)        # 暂停，保留此前已获授权的待发送归因
client.set_attribution_allowed(false, true)  # 明确撤回，清除待发送归因和 ack hash
client.set_attribution_allowed(true)         # 允许，恢复后台重试
```

暂停期间新的 `set_attribution()` 返回 `attribution_paused`，不会采集新数据。已交给 HTTP transport 的请求无法撤回，但它的回包不能修改暂停／撤回后的状态。撤回清理失败时该方法返回 `false` 并保持禁用，清理完成前不会恢复发送。

Adjust 的 `organic` / `unknown` 在 `network`、`tracker_name`、`tracker_token` 上有多种拼法，SDK 会折叠成统一的 `status`，避免它们被当成真实渠道。

广告和分析标识通常在不同时间异步返回，谁先返回就单独调用对应 setter：

```gdscript
await client.set_adjust_adid(adjust_adid)
await client.set_firebase_app_instance_id(app_instance_id)
await client.set_google_advertising_id(gaid)
await client.set_idfa(idfa)
await client.set_idfv(idfv)
await client.set_oaid(oaid) # Android，由游戏获取
await client.set_caid([
    {"caid": current_caid, "version": current_version},
    {"caid": previous_caid, "version": previous_version},
]) # iOS，由游戏获取
```

**iOS 上 IDFV 会自动上报一次**，和 iOS SDK 行为一致：启动取得当前会话配置后（离线启动则等后台恢复），SDK 取 `OS.get_unique_id()`（在 iOS 上就是 `identifierForVendor`）上报一次，失败只记日志、不影响启动。IDFV 不需要 ATT 授权，所以不受 `measurement_allowed` 约束——那个开关管的是事件，`set_attribution` 由独立的 `attribution_allowed` 控制，其他标识 setter 不受这两个开关约束，iOS SDK 的 IDFV 也是无条件上报。

Android 和桌面没有 IDFV，不会触发。其余标识仍需游戏在拿到值后手动调用。标识 setter 的失败重试仍由接入方负责，不进入上述归因重试队列。

GameAlgo 不引入 OAID / CAID 采集依赖。`set_caid()` 接收结构化列表，由 SDK 转成 JSON 字符串上报，保留各版本和值，不额外哈希 CAID。每项只允许 `caid`、`version` 两个非空字符串字段，不能有首尾空白或重复版本，编码后最多 512 UTF-8 字节；无效输入返回 `invalid_caid`。传 `null` 或 `[]` 清除 CAID。

这些调用需要当前会话自己的 context 已就绪，会自动关联匹配的 `sessionId`、`contextId` 和 GameAlgo `userId`。新会话配置还未返回时，标识 setter 返回 `context_not_ready`，接入方可稍后重试；归因则保留原会话，待它自己的 context 恢复后发送，不会借用缓存或其他会话的 context。用户撤回授权或标识不可用时传 `null`，服务端会记录清除操作；全零的 GAID / IDFA / OAID 会被自动识别为清除。只在取得用户授权且符合应用隐私政策时采集这些标识。

## 日志与可观测性

### iOS 上 `print()` 是看不见的

Godot 在 iOS 上接管了自己的 stdio，`print()` 和 `printerr()` **既进不了 `simctl launch --console-pty`，也进不了真机的 Xcode console**。Android 和桌面没有这个问题。

所以 SDK 不依赖 `print` 作为唯一出口。每一条日志都会发 `sdk_log` 信号：

```gdscript
client.sdk_log.connect(func(line: String) -> void:
    # iOS 写文件或转 NSLog；Android 和桌面直接 print 即可
    my_log_sink(line)
)
```

也可以注入自己的落地方式，宿主决定往哪写：

```gdscript
client.configure({ ..., "logger": Callable(self, "_on_gamealgo_log") })
client.configure({ ..., "logger": null })   # 关掉默认输出，信号照常发
```

默认 `logger` 是 `print`，在 Android 和桌面直接可用；**iOS 上 GDScript 日志必须接 `sdk_log` 信号**。原生 flush 的最终 `accepted`、`remaining` 和错误会直接写 Android logcat / iOS NSLog，因此即使 Godot 已停帧也能看到 ACK。信号不受 `logger` 影响，关掉 `logger` 它照发。

所有日志带 `[GameAlgoSDK] ` 前缀，和 iOS / Android SDK 一致。

### 失败是信号，不只是日志

字符串日志只能给人看，信号能进监控和契约测试。两类请求失败都会发 `request_failed`：

```gdscript
client.request_failed.connect(func(code: String) -> void:
    # 配置拉取失败：invalid_config_response、http_503、cross_origin_request_rejected…
    # 事件上传失败：http_503、invalid_event_response…
)
```

### 记了哪些节点

`userId`、配置命中缓存 / 拉取 / 拉取失败、配置文件预加载、脚本加载、每个实验分组、归因与标识同步、事件被配额拒绝、**flush 成功（accepted 与剩余队列长度）**、**flush 失败（暂存条数、连续失败次数、队列深度）**、**启动时恢复了几条持久化事件**、**measurement 同意翻转**。

后四项是排查上传链路时最先要看的东西。

## platform 上报的是操作系统，不是引擎

`platform` 取运行的操作系统，只接受 `ios` 和 `android`。引擎信息走 `device` context 的 `runtime=godot` 和 `godotVersion`，不占用 `platform` 维度。

不要传 `"godot"`，那是引擎不是平台，SDK 会拒绝。取值大小写会被归一化，所以直接传 `OS.get_name().to_lower()` 在移动端是安全的；桌面端会得到 `invalid_platform`，游戏应据此跳过 GameAlgo 初始化。

## 持久化

`configure` 必须传 `storage`，一个实现了三个方法的对象：

```gdscript
func load_json_result(key: String) -> Dictionary   # {"status": "loaded"|"missing"|"error", "value": ...}
func save_json(key: String, value: Variant) -> bool
func remove(key: String) -> bool
```

SDK 用游戏提供的 storage 持久化匿名身份、配置快照、脚本缓存、原始会话配置请求、归因待发送队列及 ack hash。未上传事件改由包内原生 backend 存储，不经过这个适配器；升级时会一次性导入旧 `events_*` 队列，确认原生写入成功后才删除旧值。所有接受的事件立即落盘，下次启动自动恢复，服务端 ACK 并完成本地原子提交后删除。

`save_json` 必须原子替换单个 key：`true` 表示写入已提交、可供进程重启恢复；`false` 必须保留此前已提交的值。具体文件系统和设备断电保证由游戏存储适配器负责验证。事件文件的原子替换、fsync 和 ACK 删除由原生 backend 自己完成。

`measurement_allowed: false, measurement_resolved: false` 表示事件授权未确定，保留已存事件及其历史配置请求但不恢复发送；显式 `set_measurement_allowed(false)` 才会清除事件。广告归因的暂停和撤回使用上面的独立 API。

## 脚本型策略失败关闭

分组里带 `script` 时，SDK 按 `script.url` 下载配置中精确引用的不可变版本，按 `versionId` 隔离缓存，执行前校验 SHA-256。

运行时缺失、脚本下载失败或哈希不匹配时，`execute()` 返回空字典，**不会编造决策**。同一分组的纯配置值仍然可读。跨源的脚本 URL 会在发请求之前就被拒绝。

## 策略运行时

`addons/gamealgo/runtime/` 是 `GameAlgoRuntime` GDExtension，注册为引擎单例。它提供原生事件队列/后台 transport，同时也是 `runtime/rust/` 策略运行时的薄封装——沙箱预算、prelude 和执行语义全在那个 crate 里，这里不重复实现，所以不存在两份 QuickJS 需要人工对齐。

[`dirichlet-ai/pocket-native-plugins`](https://github.com/dirichlet-ai/pocket-native-plugins) 里另有一份独立的 C++ QuickJS 实现，供既有接入使用。新接入用本仓库这套。

## 检查

```bash
# 需要 Godot 4.7；或设置 GODOT_BIN 指向可执行文件
npm run build:godot-runtime
npm run check:godot:core
```

跑三个套件：`tests/parse_check.gd` 验证所有脚本能编译、依赖能解析；`tests/gamealgo_sdk_contracts.gd` 钉住 Protocol v1 的线上形状；`tests/gamealgo_runtime_contracts.gd` 用真实 GDExtension 跑 `protocol/fixtures/script-fixture.js`，断言的期望值和 `runtime/rust/src/lib.rs` 的单元测试逐条一致。没有当前主机的运行时二进制时，第三个套件会跳过并提示。

CI 只跑上述核心契约和 Rust／Android 生命周期状态机单元测试，不启动移动端模拟器。以下集成测试保留在本地，且不作为发布阻塞条件：

```bash
npm run check:godot       # 核心套件 + HTTP 超时／取消／销毁／退出集成
npm run check:godot:http  # 只跑本地 stalled-TLS transport 集成
npm run check:godot:ios   # Xcode iPhone 模拟器：广告前台、退后台和杀进程恢复
```

跨实现的漂移守卫在 Node 侧，`npm run check` 就会跑（`rest-api/src/godot-sdk-drift.test.ts`），不需要装 Godot：它直接读 GDScript 源码，校验 `ALLOWED_PLATFORMS` 没有超出 `protocol/openapi.yaml` 的 platform enum。

## Optional performance monitoring

The independent performance module is disabled by default and starts only when
explicitly created. See [integration and lifecycle instructions](../performance/INTEGRATION.md).
