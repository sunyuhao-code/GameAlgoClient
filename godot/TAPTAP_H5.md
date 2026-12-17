# Godot 4 导出 TapTap H5 小游戏接入指南

Godot 4 导出 Web（HTML5）并部署到 **TapTap H5 小游戏** 时，使用 `addons/gamealgo/gamealgo_taptap_h5.gd`，底层通过 `JavaScriptBridge` 直接复用完整的 `@gamepropel/sdk-taptap-h5` 运行时：

- 自动上报 `platform = "web"`、`device.runtime = "godot"` 与 `device.godotVersion`
- 原生复用 TapTap H5 全部能力：远程配置/实验、事件批量上报与 `keepalive` 退后台保底、`tap.onHide`/`tap.onShow` 生命周期、TapDB 上报路由与 `gamealgo_context_link`、激励视频广告单实例封装（`ad_offer` / `ad_view` / `ad_fail`）、货币经济聚合（`track_currency`）
- 单线程 Web 导出友好（无需 COOP / COEP 或 `SharedArrayBuffer`）

> Android / iOS 原生导出继续使用 `res://addons/gamealgo/gamealgo_client.gd`。

---

## 1. 准备 JS 桥接脚本

插件目录已附带预构建单文件 IIFE 桥接脚本（零外部依赖）：

```text
res://addons/gamealgo/web/gamealgo_taptap_h5_bridge.js
```

如需从源码重新构建：

```bash
npm run build:godot:web-bridge
```

## 2. 配置 Godot 4 Web 导出预设

1. 在 Godot 编辑器打开 **Project → Export → Web**。
2. 将 `addons/gamealgo/web/gamealgo_taptap_h5_bridge.js` 一并放到导出产物目录（与 `index.html` 同级）。
3. 在导出预设的 **HTML → Head Include** 中加入：

```html
<script src="./gamealgo_taptap_h5_bridge.js"></script>
```

> 建议保持 **Thread Support = Off**（单线程 Web 导出），无需服务器配置 COOP / COEP 响应头，兼容 TapTap H5 WebView 与 iframe 容器。

## 3. GDScript 初始化与调用示例

```gdscript
extends Node

const GameAlgoTapTapH5 := preload("res://addons/gamealgo/gamealgo_taptap_h5.gd")

var sdk: Node

func _ready() -> void:
	if not GameAlgoTapTapH5.is_web_runtime():
		return

	sdk = GameAlgoTapTapH5.new()
	add_child(sdk)

	sdk.sdk_ready.connect(_on_sdk_ready)
	sdk.config_refreshed.connect(_on_config_refreshed)
	sdk.reward_ad_closed.connect(_on_reward_ad_closed)

	var ok: bool = sdk.configure({
		"game_key": "ga_live_your_game_key",
		"base_url": "https://game-algo-sdk.dictapis.cn", # 国际服填 https://gamegrowth.dirichlet.ai
		"experiment_integration_version": 1,
		"app_version": "1.0.0",
		"is_debug": false,
	})
	if not ok:
		push_error("GameAlgo TapTap H5 init failed: " + sdk.last_error)
		return

	# 等待首轮远程配置就绪（不阻塞也可直接用本地默认值）
	var ready_res: Dictionary = await sdk.wait_for_ready(5000)
	if ready_res.get("ok", false):
		var assignment: Dictionary = sdk.assignment_for_key("shop_pricing")
		print("assignment: ", assignment)

	# 预加载 TapTap 激励视频广告位（可选）
	sdk.preload_ad_space("your_taptap_ad_unit_id")

func _on_sdk_ready(ready: bool, _snapshot: Dictionary) -> void:
	print("GameAlgo ready=", ready)

func _on_config_refreshed(config: Dictionary) -> void:
	print("Config contextId=", config.get("contextId", ""))

func _on_reward_ad_closed(result: Dictionary) -> void:
	print("Reward ad closed, isEnded=", result.get("isEnded", false))

# 埋点示例
func on_enter_battle(level: int) -> void:
	sdk.set_page("战斗页", "gameplay")
	sdk.set_session_state({"level": level})
	sdk.track_level_start({"level": level})

func on_gain_gold(amount: int, balance: int) -> void:
	sdk.track_currency_gain("gold", amount, "level_reward", balance)

# 播放激励视频（await 等待完整播放结束，SDK 自动上报 ad_view / ad_fail）
func on_click_revive_ad() -> void:
	sdk.track_ad_offer("gap_your_32hex_placement_id", {"level": 5})
	var res: Dictionary = await sdk.show_reward_video_ad(
		"gap_your_32hex_placement_id",
		"your_taptap_ad_unit_id",
		{"level": 5}
	)
	if res.get("ok", false) and res.get("data", {}).get("isEnded", false):
		print("玩家看完激励视频，发放复活奖励")
```

## 4. 关键机制说明

- **跨边界只传 JSON 字符串**：GDScript 与 JS 之间统一 `JSON.stringify` / `JSON.parse`，避免 `JavaScriptObject` 嵌套对象类型丢失。
- **回调常驻防回收**：`GameAlgoTapTapH5` 节点内部持有唯一的 `_js_receiver` 强引用，并在 `_exit_tree()` / `close()` 时主动释放并收敛未完成的异步请求。
- **自动退后台上报**：页面 `visibilitychange`、`pagehide` 及 TapTap 宿主 `tap.onHide` 会由底层 `@gamepropel/sdk-taptap-h5` 自动触发 `session_end` 快照与 `keepalive` 批量上报，无需在 GDScript 里重复实现。
