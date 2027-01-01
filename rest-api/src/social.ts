import { SocialStream, type SocialPage } from "./social-stream.ts";
import type { GameAlgoStorage } from "./types.ts";
import { encodeUtf8 } from "./utf8.ts";

export type SocialChannel = "direct" | "room" | "world";
export type SocialRelation = "request" | "accept" | "reject" | "cancel" | "remove" | "block" | "unblock";
export type SocialMessage = {
  id: string;
  sender: string;
  name: string;
  channel: SocialChannel;
  target: string;
  kind: "text" | "phrase" | "emoji" | "invite";
  text: string;
  sentAt: number;
  receipt: string;
};
export type SocialProfile = {
  friendsVersion?: number;
  gameId: string;
  env: "test" | "prod";
  code: string;
  name: string;
  muteUntil: number;
  policy: {
    enabled: boolean;
    direct: boolean;
    world: boolean;
    room: boolean;
    lineSize: number;
    perMinute: number;
    maxFriends: number;
  };
  contacts: Array<{
    code: string;
    name: string;
    lastSeen: number;
    online: boolean;
    status: "friend" | "blocked" | "outgoing" | "incoming";
  }>;
};
export type SocialOptions = { name?: string; cloudToken?: string; timeoutMs?: number; signal?: AbortSignal };
export type SocialSync = {
  online?: string[];
  friendsVersion?: number;
  messages: SocialMessage[];
  cursor: string;
  target: string;
  persisted: boolean;
};
type LocalMessage = SocialMessage & { unread: boolean };
type Storage = GameAlgoStorage & {
  getItemDurably?: GameAlgoStorage["getItem"];
  setItemDurably?: GameAlgoStorage["setItem"];
};
type Request = <T>(action: string, body: Record<string, unknown>) => Promise<T>;
const pending = new Map<string, Promise<unknown>>();

function keepRecent(rows: LocalMessage[], self: string) {
  const counts = new Map<string, number>(),
    keep: LocalMessage[] = [];
  let size = 2;
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    const key = row.channel === "world" ? "world" : row.sender === self ? row.target : row.sender;
    const count = counts.get(key) ?? 0;
    if (count >= (key === "world" ? 200 : 500)) continue;
    size += encodeUtf8(JSON.stringify(row)).byteLength + 1;
    if (size > 5 * 1024 * 1024) break;
    counts.set(key, count + 1);
    keep.push(row);
  }
  return keep.reverse();
}

/** One handle is bound to one game, environment and verified player. Close on logout. */
export class SocialClient {
  readonly profile: SocialProfile;
  private readonly request: Request;
  private readonly storage?: Storage;
  private readonly key: string;
  private readonly stream: SocialStream;
  private refreshing?: Promise<SocialProfile["contacts"]>;
  private rows: LocalMessage[] = [];
  private rooms = new Map<string, LocalMessage[]>();
  private readonly roomSessions = new Map<string, object>();
  private closed = false;
  private readonly dispose: () => void;

  constructor(
    profile: SocialProfile,
    request: Request,
    url: string,
    storage: Storage | undefined,
    dispose: () => void,
  ) {
    this.profile = profile;
    this.key = "gamealgo:social:v1:" + encodeURIComponent(profile.gameId) + ":" + profile.env + ":" + profile.code;
    this.storage = storage;
    this.dispose = dispose;
    this.request = (action, body) => {
      if (this.closed) return Promise.reject(new Error("Social session closed"));
      return request(action, { ...body, self: profile.code });
    };
    this.stream = new SocialStream(url.replace(/^http/, "ws"), {
      ticket: (channel, target, codes) =>
        this.profile.friendsVersion === undefined
          ? Promise.resolve({ protocol: 1, ticket: "", target: target ?? "" })
          : this.request("watch", { channel, target, codes, protocol: 2 }),
      receive: async (channel, page) => {
        if (channel !== "presence") return this.receive(channel, page, this.roomSession(channel, page.target));
        await this.updateFriends(page.friendsVersion);
        return { ...page, persisted: false };
      },
      pull: async (channel, target, cursor, codes) => {
        if (channel === "presence") {
          if (this.profile.friendsVersion === undefined) {
            const contacts = await this.friends();
            const online = contacts
              .filter((c) => codes?.includes(c.code) && c.online && c.status === "friend")
              .map((c) => c.code);
            return { online, target: this.profile.code, cursor: "", messages: [], persisted: false };
          }
          const page = await this.request<{ online: string[]; friendsVersion: number }>("presence", { codes });
          await this.updateFriends(page.friendsVersion);
          return { ...page, target: this.profile.code, cursor: "", messages: [], persisted: false };
        }
        const page = await this.sync(channel, target, cursor);
        // A pre-v2 server has no roster revision.
        if (channel === "direct" && page.friendsVersion === undefined) await this.friends().catch(() => {});
        return page;
      },
      forget: (id) => {
        this.roomSessions.delete(id);
        this.rooms.delete(id);
      },
    });
  }
  private roomSession(channel: SocialChannel, id?: string) {
    if (channel !== "room" || !id || this.closed) return;
    let session = this.roomSessions.get(id);
    if (!session) {
      session = {};
      this.roomSessions.set(id, session);
    }
    return session;
  }
  async friends() {
    const profile = await this.request<SocialProfile>("friends", {});
    if (!this.closed && (profile.friendsVersion ?? 0) >= (this.profile.friendsVersion ?? 0))
      Object.assign(this.profile, profile);
    return this.profile.contacts;
  }
  private async updateFriends(version?: number) {
    if (version === undefined || version <= (this.profile.friendsVersion ?? -1)) return;
    if (this.refreshing) await this.refreshing;
    if (this.closed || version <= (this.profile.friendsVersion ?? -1)) return;
    this.refreshing ??= this.friends().finally(() => {
      this.refreshing = undefined;
    });
    await this.refreshing;
  }
  /** Observe only visible, accepted friends. Stop when the panel closes. */
  watchPresence(codes: string[], onUpdate: (online: string[]) => void, onError?: (e: unknown) => void) {
    if (this.closed) throw new Error("Social session closed");
    const visible = Array.from(new Set(codes));
    if (visible.length > 100) throw new Error("At most 100 visible friends");
    if (!visible.length) {
      onUpdate([]);
      return () => {};
    }
    let previous: string | undefined;
    return this.stream.watch(
      "presence",
      undefined,
      (page) => {
        const contacts = this.profile.contacts.filter((c) => c.status === "friend" && visible.includes(c.code));
        for (const c of contacts) c.online = page.online?.includes(c.code) ?? false;
        const active = contacts.filter((c) => c.online).map((c) => c.code);
        const key = JSON.stringify([page.friendsVersion, active]);
        if (previous !== key) onUpdate(active);
        previous = key;
      },
      onError,
      visible,
    );
  }
  async friend(action: SocialRelation, target: string) {
    await this.request("friend", { action, target });
    return this.friends();
  }
  report(message: SocialMessage, reason: string) {
    return this.request<{ id: string }>("report", { message, reason });
  }
  async send(
    channel: SocialChannel,
    target: string | undefined,
    text: string,
    kind: SocialMessage["kind"] = "text",
    nonce = globalThis.crypto?.randomUUID?.() ?? Date.now() + "-" + Math.random().toString(36).slice(2),
  ) {
    const session = this.roomSession(channel, target);
    const result = await this.request<{ message: SocialMessage; replay: boolean }>("send", {
      channel,
      target,
      text,
      kind,
      nonce,
    });
    const persisted =
      (channel !== "room" || this.roomSessions.get(result.message.target) === session) &&
      (await this.save(channel, result.message.target, [result.message]));
    return { ...result, persisted };
  }
  invite(friendCode: string, roomCode: string) {
    return this.send("direct", friendCode, roomCode, "invite");
  }
  async sync(channel: SocialChannel, target?: string, cursor?: string): Promise<SocialSync> {
    const session = this.roomSession(channel, target);
    const result = await this.request<SocialPage>("sync", { channel, target, cursor });
    return this.receive(channel, result, session);
  }
  private async receive(channel: SocialChannel, result: SocialPage, session?: object) {
    const persisted =
      result.messages.length > 0 &&
      (channel !== "room" || this.roomSessions.get(result.target) === session) &&
      (await this.save(channel, result.target, result.messages));
    if (channel === "direct" && persisted && result.messages.length) {
      await this.request("ack", { ids: result.messages.map((m) => m.id) });
    }
    if (channel === "direct") {
      // A roster refresh can retry on the next revision check. The DM may
      // already be acknowledged and must still reach the message handler.
      await this.updateFriends(result.friendsVersion).catch(() => {});
    }
    return { ...result, persisted };
  }
  private matches(row: LocalMessage, channel: SocialChannel, target?: string) {
    return (
      row.channel === channel &&
      (!target || (channel === "direct" && row.sender !== this.profile.code ? row.sender : row.target) === target)
    );
  }
  async history(channel: SocialChannel, target?: string) {
    if (this.closed) throw new Error("Social session closed");
    if (channel !== "room") await this.save(channel, "", []);
    const rows = channel === "room" ? (this.rooms.get(target ?? "") ?? []) : this.rows;
    return rows.filter((m) => this.matches(m, channel, target)).map((m) => ({ ...m }));
  }
  markRead(channel: SocialChannel, target: string) {
    return this.save(channel, target, [], true);
  }
  leaveRoom(roomId: string) {
    this.stream.leave(roomId);
  }

  private async save(channel: SocialChannel, target: string, messages: SocialMessage[], mark = false) {
    const room = channel === "room";
    const run = async () => {
      if (this.closed) return false;
      let rows = room ? (this.rooms.get(target) ?? []) : this.rows;
      const disk = this.storage;
      let durable = !room && !!disk?.getItemDurably && !!disk.setItemDurably;
      if (durable) {
        try {
          const raw = await disk!.getItemDurably!(this.key);
          const saved: LocalMessage[] = raw ? JSON.parse(raw) : [];
          const seen = new Set(saved.map((m) => m.id));
          rows = saved.concat(rows.filter((m) => !seen.has(m.id)));
        } catch {
          durable = false;
        }
      }
      if (this.closed) return false;
      const byId = new Map(rows.map((m) => [m.id, m]));
      for (const m of messages)
        if (!byId.has(m.id)) byId.set(m.id, { ...m, unread: m.sender !== this.profile.code });
      if (mark) for (const m of Array.from(byId.values())) if (this.matches(m, channel, target)) m.unread = false;
      if (room) {
        this.rooms.set(target, Array.from(byId.values()).slice(-200));
        return false;
      }
      this.rows = keepRecent(Array.from(byId.values()), this.profile.code);
      if (!durable || (!messages.length && !mark)) return false;
      try {
        await disk!.setItemDurably!(this.key, JSON.stringify(this.rows));
        const kept = new Set(this.rows.map((m) => m.id));
        return messages.every((m) => kept.has(m.id));
      } catch {
        return false;
      }
    };
    if (room) return run();
    // Serialize read/merge/write across handles, and across tabs where Web Locks exist.
    let locks: LockManager | undefined;
    try {
      locks = globalThis.navigator?.locks;
    } catch {
      /* sandboxed webviews */
    }
    const job = (pending.get(this.key) ?? Promise.resolve())
      .catch(() => {})
      .then(async () => {
        if (!locks) return run();
        let started = false;
        try {
          return await locks.request(this.key, () => {
            started = true;
            return run();
          });
        } catch (error) {
          if (started) throw error;
          return run();
        }
      });
    pending.set(this.key, job);
    try {
      return await job;
    } finally {
      if (pending.get(this.key) === job) pending.delete(this.key);
    }
  }

  /** Start a view-scoped subscription. Identical views share a single feed. */
  watch(
    channel: SocialChannel,
    target: string | undefined,
    onSync: (page: SocialSync) => void,
    onError?: (e: unknown) => void,
  ) {
    if (this.closed) throw new Error("Social session closed");
    return this.stream.watch(channel, target, onSync, onError);
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.stream.close();
    this.rooms.clear();
    this.roomSessions.clear();
    this.rows = [];
    this.dispose();
  }
}
