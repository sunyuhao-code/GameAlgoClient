# Live Ops 客户端接入示例

在已初始化的客户端上调用下列方法。维护、版本门控、公告和活动由游戏主动调用 `getLiveOpsState` 拉取。SDK 不会自动轮询、弹公告、拦截登录、发放道具或采集崩溃。数值表和自定义开关仍通过配置文件接口读取，例如 `JSON.parse((await client.fetchConfigFile("runtime_switches.json")).content)`。

[v2.8.0 下载](https://github.com/sunyuhao-code/GameAlgoClient/releases/tag/v2.8.0) 提供 Android、iOS（SwiftPM 标签）和 Godot 2.8.0。Unity 需要 `com.gamepropel.sdk` 1.5.0，Maker 需要上游 `2.10.0-lua`。内置 `urhox-libs 1.0.127` 仍是 `2.7.0-lua`，请先检查 `type(GameAlgo.GetLiveOpsState) == "function"`。

| JavaScript 入口 | 最低版本 |
| --- | --- |
| `@gamepropel/sdk-taptap-h5`、`@gamealgo/web` | `3.3.0` |
| `@gamepropel/sdk-wechat` | `1.13.0` |
| `@gamepropel/sdk-douyin` | `1.12.0` |
| `@gamepropel/sdk-crazygames` | `1.7.0` |
| `@gamepropel/sdk-cocos` | `2.3.0` |

## 启动和登录

以下代码使用已初始化的 [TapTap H5 客户端](../taptap-h5/README.md)。启动时调用 `loadStartup`，检查维护和版本门控。在允许登录且玩家选择登录后才调用 `loadPlayer`。界面展示和版本比较由游戏实现。网络请求失败时提供重试入口，避免当成正常放行。

```ts
async function loadStartup(currentBuild: string, isOlder: (build: string, min: string) => boolean) {
  const state = await client.getLiveOpsState({ publicOnly: true, clientBuild: currentBuild });
  if (state.maintenance.enabled) return { screen: "maintenance", info: state.maintenance };
  const gate = state.releaseGate;
  if (gate && isOlder(currentBuild, gate.minBuild)) return { screen: "update", gate };
  return { screen: "login", announcements: state.announcements,
    events: state.activeEvents, upcoming: state.maintenance.upcoming };
}

// 只在玩家选择登录后调用。TapTap H5 已配置云登录时可省略 cloudToken。
async function loadPlayer(cloudToken?: string) {
  const auth = cloudToken === undefined ? undefined : { cloudToken };
  const { player } = await client.syncLiveOpsPlayer({}, auth);
  if (player.banned) return { screen: "restricted", until: player.bannedUntil };
  const { mails } = await client.listLiveOpsMail(auth);
  return { screen: "inbox", playerId: player.playerId, mails };
}
```

平台与版本默认取 SDK 初始化参数，可用 `platform` 和 `clientBuild` 覆盖。匿名状态中的 `state.banned.banned === false` 不能证明某个玩家可以登录。游戏服应对受保护的操作执行自己的身份和权限检查。

客户端请求始终携带 SDK Key。玩家接口还需同游戏的 Cloud Token，玩家身份由令牌确定。TapTap H5 配好小游戏 ID 和登录凭据后，可通过宿主 `tap.login` 和云登录接口 `/v1/cloud/auth/taptap` 获取会话。该云登录接口要求 Pro 或 Enterprise。自动会话收到明确的 401 鉴权错误后最多刷新一次，只有新旧会话属于同一玩家才重试。若调用方传入 `cloudToken`，SDK 直接使用该凭据，过期后由调用方更新。普通的 SDK 用户 ID、微信 OpenID、Maker 账号 ID 和云存档的匿名身份不能代替 Cloud Token。没有可用的已验证会话时，玩家操作应由游戏服验证玩家后代办。服务端密钥始终留在游戏服。

## 邮件、兑换、反馈和账本

```ts
// 由宿主提供已验证的会话时，凭据单独传入。
const auth = { cloudToken };
const { gameId, playerId } = await client.listLiveOpsMail(auth);
const result = await client.claimLiveOpsMail(selectedMailId, auth);
// 游戏实现对账逻辑。首次响应丢失时，平台已领取但库存可能尚未更新。
await reconcileMailGrant({ gameId, playerId, mailId: selectedMailId, result });

// 以下各项分别由对应的用户操作触发。
const receipt = await client.redeemLiveOpsCode(enteredCode, auth);
await client.submitLiveOpsFeedback({ content: feedbackText }, auth);
await client.recordLiveOpsLedger({ currencyKey: "coins", delta: 10, balanceAfter: 120, source: "quest" }, auth);
await client.reportLiveOpsCrash({ build: currentBuild, signature: "match-load", message: sanitizedMessage });
```

- `reconcileMailGrant` 由游戏实现。`alreadyClaimed` 表示平台记录过领取，无法证明游戏已发奖。重复领取仍可能返回附件。用游戏、已验证玩家、邮件 ID 作为唯一键，将发奖记录和库存变更原子提交。重要奖励由游戏服直接核验领取结果，不信任客户端回传的数量。
- 超时或 5xx 后先对账。邮件可以回查收件箱的 `claimed`。邮件撤回、过期或不再满足受众条件后，重新领取可能返回 409。兑换成功后保存 `receipt.code` 和奖励凭据，重复核销可能只返回 409。无法确认到账时保留待核查记录，避免盲目重发。
- 账本记录变动，余额由游戏管理。发送崩溃内容前去掉令牌和个人信息。

## 各端方法

| 操作 | TypeScript、Android、Swift | Maker Lua | Godot 原生与 H5 |
| --- | --- | --- | --- |
| 运营状态 | `getLiveOpsState` | `GetLiveOpsState` | `get_live_ops_state` |
| 档案同步 | `syncLiveOpsPlayer` | `SyncLiveOpsPlayer` | `sync_live_ops_player` |
| 收件箱 | `listLiveOpsMail` | `ListLiveOpsMail` | `list_live_ops_mail` |
| 领取邮件 | `claimLiveOpsMail` | `ClaimLiveOpsMail` | `claim_live_ops_mail` |
| 核销兑换码 | `redeemLiveOpsCode` | `RedeemLiveOpsCode` | `redeem_live_ops_code` |
| 反馈与举报 | `submitLiveOpsFeedback` | `SubmitLiveOpsFeedback` | `submit_live_ops_feedback` |
| 账本记录 | `recordLiveOpsLedger` | `RecordLiveOpsLedger` | `record_live_ops_ledger` |
| 崩溃上报 | `reportLiveOpsCrash` | `ReportLiveOpsCrash` | `report_live_ops_crash` |

- TypeScript 覆盖 TapTap H5、兼容 Web、微信、抖音、CrazyGames、Cocos 和 REST helper。读取状态和上报崩溃只需 SDK Key，其余六项需要玩家会话。
- Android 在工作线程调用，例如 `client.getLiveOpsState(null, null, null)` 和 `client.listLiveOpsMail(token)`，响应为 `Map<String, Object>`。
- Swift 使用 `try await sdk.listLiveOpsMail(cloudToken: token)`，响应为 `[String: JSONValue]`。
- Unity 在 `GamePropelSDK.Client` 上使用表中 Lua 的方法名加 `Async`，例如 `await client.ClaimLiveOpsMailAsync(mailId, token)`。返回 `JsonObject`，HTTP 失败抛出 `LiveOpsException`。
- Lua 使用 `GameAlgo.ListLiveOpsMail({ cloudToken = token }, callback)`，回调参数为 `err, result, response`。
- Godot 使用 `await client.list_live_ops_mail({"cloudToken": token})`。检查 `ok` 后读取 `data` 或 `error`。原生 ZIP 面向 Android 和 iOS，未附带 macOS 桌面运行库。使用 Godot Web 导出时，按 [H5 桥接指南](../godot/TAPTAP_H5.md) 加载 JS 桥接文件。
- 心跳、业务计数器和运营告警仅供游戏服调用。

## 在本地重复单游戏测试

安装客户端和服务端仓库依赖，用 Node 24 在客户端仓库运行以下命令。服务端检出版本需要包含 Live Ops 和 Mini Tanks 示例。

```sh
GAMEALGO_SERVER=/path/to/GameAlgoServer npm run check:liveops
```

测试构建 H5 包，用内存 SQLite 启动服务端应用，创建一个临时游戏，校验 Pack、配置文件发布与回滚、运营状态、登录、封禁、领奖、兑换、账本、反馈、崩溃和游戏服权限。TapTap 宿主、外部 OpenID 响应和套餐权限使用测试桩，服务端实际签发和校验会话。无需线上凭据。
