import { _decorator, Component, game, native, sys, VERSION } from "cc";
import {
  GamePropelCocosClient,
  connectRoom,
  defineJsonRoomProtocol,
} from "@gamepropel/sdk-cocos";

const { ccclass, property } = _decorator;

/**
 * Drop-in Cocos Creator 3.x bootstrap component showing unified initialization across
 * TapTap H5 / Web, WeChat Mini Game, Douyin Mini Game, and Native Android / iOS.
 */
@ccclass("GamePropelBootstrap")
export class GamePropelBootstrap extends Component {
  @property
  baseUrl = "https://gamegrowth.dirichlet.cn";

  @property
  gameKey = "ga_live_replace_me";

  @property
  experimentIntegrationVersion = 1;

  private sdk?: GamePropelCocosClient;

  async start(): Promise<void> {
    this.sdk = GamePropelCocosClient.init({
      baseUrl: this.baseUrl,
      gameKey: this.gameKey,
      experimentIntegrationVersion: this.experimentIntegrationVersion,
      // Passing { sys, game, native, version } from 'cc' enables accurate runtime detection,
      // device.cocosVersion tagging, and Android/iOS JSB bridge dispatch.
      cocos: { sys, game, native, version: VERSION },
    });

    await this.sdk.waitForReady(5_000);

    // 1. Remote config & parameter experiments
    const difficulty = this.sdk.executor("level_balance").number("enemySpeed", 1.0);
    this.sdk.tracker.trackLevelStart({ level_id: "lv_1", enemy_speed: difficulty });

    // 2. Currency economy tracking
    this.sdk.trackCurrencyGain("gold", 50, "gameplay", 150);

    // 3. L1 Cloud Save (works across TapTap H5, WeChat, Douyin, Android, iOS)
    const save = await this.sdk.getCloudSave("main");
    if (!save.exists) {
      await this.sdk.putCloudSave("main", { level: 1, gold: 150 });
    }

    // 4. Leaderboards
    await this.sdk.submitScore("high_score", 1200);
  }

  async showRewardedAd(adUnitId: string): Promise<boolean> {
    if (!this.sdk) return false;
    let rewarded = false;
    const space = this.sdk.createAdSpace({ adUnitId });
    await space.show("revive_popup", {
      onClose: (result) => { rewarded = result?.isEnded === true; },
    });
    return rewarded;
  }

  async startQuickMatch(): Promise<void> {
    if (!this.sdk) return;
    const protocol = defineJsonRoomProtocol({ id: "demo_v1", version: 1 });
    const match = await this.sdk.multiplayer.join({ queueId: "casual_1v1", protocolHash: protocol.hash, region: "cn" }).waitForMatched();
    const room = await connectRoom(match.relayUrl, match.ticket, protocol);
    room.onState(({ sharedState }) => {
      void sharedState;
    });
  }

  onDestroy(): void {
    this.sdk?.close();
    this.sdk = undefined;
  }
}
