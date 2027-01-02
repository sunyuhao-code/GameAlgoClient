# TapTap H5 接入 1v1 排位

需要 Pro 或 Enterprise 套餐、L3 权威房和 H5 SDK 3.5.0 及以上版本。

| 玩法 | 身份要求 |
| --- | --- |
| 普通联机，不记录战绩 | 关闭「游戏设置 → 联机身份验证」时可用 SDK 本地 ID |
| 仅记战绩或排位 | 每位玩家都要通过 TapTap 小游戏云登录，关闭游戏级验证也一样 |

在单排、创建大厅和加入大厅时传 `useCloudToken: true`。服务端验证登录凭证并通过 OpenID 识别玩家。开发者无需获取 OpenID，也不能把本地 ID 或自行传入的 OpenID 当作登录凭证。已有云会话时可传本游戏的有效 `cloudToken`，并确保客户端 Key 与队列环境一致。

用一局石头剪刀布验证从登录到升段的流程。请在独立测试项目中操作，避免替换已有的默认房间。准备两个不同的 TapTap 账号，在两个支持 `tap.login` 的小游戏客户端运行。执行 `npm install @gamepropel/sdk-taptap-h5@3.5.0`。由组织管理员在「游戏设置 → TapTap H5 小游戏云存档账号绑定」配置小游戏 AppID 和 AppSecret。此处的登录配置也用于联机。客户端只放测试 Client Game Key，切勿放入 AppSecret。

## 1. 在测试环境发布 L3 房间

使用默认房间，房间类型留空。双方各出一次，石头为 0，布为 1，剪刀为 2。房间使用服务端分配的座位，每人只采纳第一次合法出拳。出拳暂存在服务端，不向对手广播。

```js
registerRoom({
  onInit(ctx, state, { seats }) {
    if (seats.length !== 2) throw Error("Expected two seats")
    return {
      state: { seats: seats.map(p => p.seat), moves: {} },
      tickOnlyWithInput: true, nextTickMs: 40
    }
  },
  onTick(ctx, state, { inputs }) {
    const { seats, moves } = state
    for (const { seat, data } of inputs) {
      if (!seats.includes(seat) || moves[seat] !== undefined) continue
      if (data && [0, 1, 2].includes(data.move)) moves[seat] = data.move
    }
    if (seats.some(seat => moves[seat] === undefined)) {
      return { state, tickOnlyWithInput: true, nextTickMs: 40 }
    }
    const results = seats.map((seat, i) => {
      const diff = (moves[seat] - moves[seats[1 - i]] + 3) % 3
      return { seat, result: ["draw", "win", "loss"][diff] }
    })
    return { state, close: { reason: "game_over" }, matchResult: { reason: "normal", results } }
  }
})
```

## 2. 配置段位、L2 计分和匹配队列

在「云服务 → 联机排位」选择测试环境。创建玩法 `rps` 的排位组 `duel` 和赛季 `s1`，起止时间需覆盖测试时间。新玩家从 1000 分开始，白银 `silver` 从 0 分开始，黄金 `gold` 从 1020 分开始。把下面的函数填入计分规则，试算并发布。调整升段门槛时修改段位配置，调整每局加减分时修改计分函数。

```js
function scoreMatch({ players }) {
  return players.map(p => ({
    seat: p.seat,
    delta: p.result === "win" ? 20 : p.result === "loss" ? -12 : 0
  }))
}
```

绑定国内测试权威队列 `rps_1v1`，队伍人数选 1v1（无需大厅），选择「排位」并关联 `rps` 和 `duel`。按积分匹配，初始允许相差 100 分，每 10 秒扩大 50 分，最多 300 分。无需自定义选队函数。客户端查询的赛季 ID 要与当前生效的赛季一致。

## 3. 在两个客户端分别发起匹配

已有 SDK 实例时复用它。两个客户端使用同一队列和协议。用户选择出拳后各调用一次 `play`，等待房间进入 `active` 再发送输入。需要取消排队时对 `handle` 调用 `cancel()`。

```ts
import { GamePropelTapTapH5Client, connectRoom, defineJsonRoomProtocol } from "@gamepropel/sdk-taptap-h5"

const client = GamePropelTapTapH5Client.init({
  baseUrl: "https://game-algo-sdk.dictapis.cn",
  gameKey: "ga_test_xxx", // 替换为本游戏的测试 Client Game Key
  experimentIntegrationVersion: 1
})
const protocol = defineJsonRoomProtocol({ id: "rps", version: 1 })
const season = { ladderId: "duel", seasonId: "s1" }

export async function play(move: 0 | 1 | 2) {
  const handle = client.matchmaking.join({
    queueId: "rps_1v1", protocolHash: protocol.hash, useCloudToken: true
  })
  const matched = await handle.waitForMatched()
  const room = await connectRoom(matched.relayUrl, matched.ticket, protocol)
  const reason = await new Promise<string>(resolve => {
    let sent = false
    function send() {
      if (sent || room.phase !== "active") return
      sent = true
      room.sendInput({ move }, { reliable: true })
    }
    room.onClosed(e => resolve(e.reason))
    room.onPhase(send)
    send()
  })

  const matchId = matched.roomId
  if (reason !== "game_over") return { matchId, reason }
  let match = await client.ranked.getMatch(matchId)
  for (let i = 0; i < 4 && (match.status === "running" || match.status === "pending"); i++) {
    await new Promise(resolve => setTimeout(resolve, 500 * (i + 1)))
    match = await client.ranked.getMatch(matchId)
  }
  if (match.status !== "settled") return { matchId, match }
  const [history, me, board] = await Promise.all([
    client.ranked.listMyMatches({ mode: "ranked", ...season }),
    client.ranked.getMyRank(season),
    client.ranked.getLeaderboard(season)
  ])
  return { matchId, match, history, me, board }
}
```

## 4. 验收胜负和升段

两个新账号分别调用 `play(0)` 和 `play(2)`。双方返回同一个 `matchId`，各自的 `history.items` 都能找到该局。石头方应看到 `win`、+20 分和黄金 1020 分，剪刀方应看到 `loss`、−12 分和白银 988 分。再让双方都出石头，验证平局双方分数不变。以 `match.delta` 为实际分差，用 `me.tier.name` 显示当前段位，在 `board.items` 核对榜单。

可用 `gamegrowth docs api client.ranked.getMatch --platform web --region cn` 查询接口和返回字段。将方法名换成 `listMyMatches`、`getMyRank` 或 `getLeaderboard` 即可查阅其余三个接口。

本例只演示双方正常出拳。上线前请补上超时、掉线和主动认输规则。异常关房或等待超时时保留 `matchId`，后续可重查。遇到 `blocked` 或 `invalid` 停止轮询并排查，客户端不要自行改分。
