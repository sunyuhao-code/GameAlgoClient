# Live Ops 客户端接入示例

在已初始化的客户端上调用下列方法。SDK 不会自动轮询、弹公告、拦截登录、发放道具或采集崩溃。数值表和自定义开关仍通过已有配置文件接口读取。

## 启动和登录

```ts
// 登录前先检查维护和强更。publicOnly 可避免触发 TapTap 登录。
const state = await client.getLiveOpsState({ publicOnly: true });
if (state.maintenance.enabled) {
  showMaintenance(state.maintenance.message);
  return;
}
if (state.releaseGate && isOlderBuild(currentBuild, state.releaseGate.minBuild)) {
  showRequiredUpdate(state.releaseGate);
  return;
}
showAnnouncements(state.announcements);
loadActiveEvents(state.activeEvents);

// 下列代码运行在已配置 TapTap 登录的 H5 游戏中。
const { player } = await client.syncLiveOpsPlayer({ nickname: "Pilot" });
if (player.banned) {
  showAccessRestricted(player.bannedUntil);
  return;
}
const { mails } = await client.listLiveOpsMail();
showInbox(mails);
```

示例中的界面函数和版本比较由游戏实现。平台与版本默认取 SDK 初始化参数，可用 `platform` 和 `clientBuild` 覆盖。匿名状态中的 `banned: false` 不能证明某个玩家可以登录。游戏服应对受保护的操作执行自己的身份和权限检查。

TapTap H5 可通过已有的 `tap.login` 和云登录流程获取会话。自动会话收到明确的 401 鉴权错误后最多刷新一次，只有新旧会话属于同一玩家才重试。若调用方传入 `cloudToken`，SDK 直接使用该凭据，过期后由调用方更新。普通的 SDK 用户 ID、微信 OpenID、Maker 账号 ID 和云存档的匿名身份不能代替 Cloud Token。没有可用的已验证会话时，玩家操作应由游戏服验证玩家后代办。服务端密钥始终留在游戏服。

## 邮件、兑换、反馈和账本

```ts
// 由宿主提供已验证的会话时，凭据单独传入。
const auth = { cloudToken };
const { mails } = await client.listLiveOpsMail(auth);
const result = await client.claimLiveOpsMail(selectedMailId, auth);
if (!result.alreadyClaimed) {
  await applyRewardsOnce(selectedMailId, result.rewards);
}

// 以下各项分别由对应的用户操作触发。
const receipt = await client.redeemLiveOpsCode(enteredCode, auth);
await client.submitLiveOpsFeedback({ content: feedbackText }, auth);
await client.recordLiveOpsLedger({ currencyKey: "coins", delta: 10, balanceAfter: 120, source: "quest" }, auth);
await client.reportLiveOpsCrash({ build: currentBuild, signature: "match-load", message: sanitizedMessage });
```

重复领取仍可能返回奖励清单。按玩家和邮件 ID 去重，遇到 `alreadyClaimed` 应以已记录的发奖结果为准。兑换成功后保存 `receipt.code` 和奖励凭据。超时或 5xx 后先核对记录，避免直接重发写请求。账本接口记录变动，余额仍由游戏管理。重要奖励建议由游戏服持久化发奖结果并处理对账。崩溃内容发送前去掉令牌和个人信息。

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
- Godot 使用 `await client.list_live_ops_mail({"cloudToken": token})`。检查 `ok` 后读取 `data` 或 `error`。
- 心跳、业务计数器和运营告警仅供游戏服调用。

## 在本地重复单游戏测试

安装客户端和服务端仓库依赖，用 Node 24 在客户端仓库运行以下命令。服务端检出版本需要包含 Live Ops 和 Mini Tanks 示例。

```sh
GAMEALGO_SERVER=/path/to/GameAlgoServer npm run check:liveops
```

测试构建 H5 包，用内存 SQLite 启动服务端应用，创建一个临时游戏，校验 Pack、配置文件发布与回滚、运营状态、登录、封禁、领奖、兑换、账本、反馈、崩溃和游戏服权限。TapTap 宿主、外部 OpenID 响应和套餐权限使用测试桩，服务端实际签发和校验会话。无需线上凭据。
