import { GameAlgoRestClient } from "./core-client.ts";
import { SocialClient, type SocialOptions, type SocialProfile } from "./social.ts";

// Only H5 and Node opt into the socket, subscription and local-history code.
export class SocialEnabledRestClient extends GameAlgoRestClient {
  private readonly socialClients = new Set<SocialClient>();

  protected override onTrackerClose(): void {
    for (const client of this.socialClients) client.close();
  }

  async openSocial(options: SocialOptions = {}): Promise<SocialClient> {
    const { name, ...auth } = options;
    const suffix = this.isDebug ? "?isDebug=1" : "";
    const call = <T>(action: string, body: Record<string, unknown>) =>
      this.requestVerifiedResponse<T>("Social", this.cloudUrl("/v1/cloud/social/" + action + suffix), body, "required", auth);
    const profile = await call<SocialProfile>("profile", { name });
    this.ensureClientOpen();
    const client: SocialClient = new SocialClient(
      profile, call, this.cloudUrl("/v1/cloud/social/stream"), this.storage, () => this.socialClients.delete(client),
    );
    this.socialClients.add(client);
    return client;
  }
}
