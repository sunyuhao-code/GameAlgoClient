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
export type SocialSync = { messages: SocialMessage[]; cursor: string; target: string; persisted: boolean };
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
  private readonly url: string;
  private rows: LocalMessage[] = [];
  private rooms = new Map<string, LocalMessage[]>();
  private roomEpoch = 0;
  private watchers = new Set<() => void>();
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
    this.url = url.replace(/^http/, "ws");
    this.request = (action, body) => {
      if (this.closed) return Promise.reject(new Error("Social session closed"));
      return request(action, { ...body, self: profile.code });
    };
  }
  async friends() {
    const profile = await this.request<SocialProfile>("friends", {});
    Object.assign(this.profile, profile);
    return profile.contacts;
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
    const epoch = this.roomEpoch;
    const result = await this.request<{ message: SocialMessage; replay: boolean }>("send", {
      channel,
      target,
      text,
      kind,
      nonce,
    });
    const persisted =
      (channel !== "room" || this.roomEpoch === epoch) &&
      (await this.save(channel, result.message.target, [result.message]));
    return { ...result, persisted };
  }
  invite(friendCode: string, roomCode: string) {
    return this.send("direct", friendCode, roomCode, "invite");
  }
  async sync(channel: SocialChannel, target?: string, cursor?: string): Promise<SocialSync> {
    const epoch = this.roomEpoch;
    const result = await this.request<Omit<SocialSync, "persisted">>("sync", { channel, target, cursor });
    const persisted =
      (channel !== "room" || this.roomEpoch === epoch) &&
      (await this.save(channel, result.target, result.messages));
    if (channel === "direct" && persisted && result.messages.length) {
      await this.request("ack", { ids: result.messages.map((m) => m.id) });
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
    this.roomEpoch++;
    this.rooms.delete(roomId);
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

  /** Notifications carry no message bodies. Polling covers reconnect gaps and hosts without WS. */
  watch(
    channel: SocialChannel,
    target: string | undefined,
    onSync: (page: SocialSync) => void,
    onError?: (e: unknown) => void,
  ) {
    if (this.closed) throw new Error("Social session closed");
    let cursor = "",
      stopped = false,
      busy = false,
      dirty = false;
    let socket: WebSocket | undefined, retry: ReturnType<typeof setTimeout> | undefined;
    const pull = async () => {
      if (busy) {
        dirty = true;
        return;
      }
      if (stopped) return;
      busy = true;
      try {
        const page = await this.sync(channel, target, cursor);
        if (stopped) return;
        cursor = page.cursor;
        if (channel === "world") target = page.target;
        if (channel === "direct") {
          await this.friends();
          if (page.persisted && page.messages.length === 50) dirty = true;
        }
        if (!stopped) onSync(page);
      } catch (e) {
        if (!stopped) {
          const status = (e as { status?: number })?.status;
          if (status === 401 || status === 403) stop();
          onError?.(e);
        }
      } finally {
        busy = false;
        if (dirty && !stopped) {
          dirty = false;
          void pull();
        }
      }
    };
    const connect = async () => {
      if (stopped) return;
      if (typeof WebSocket === "undefined") return void pull();
      try {
        const ticket = await this.request<{ ticket: string; target: string }>("watch", { channel, target });
        if (stopped) return;
        if (channel === "world") target = ticket.target;
        const ws = (socket = new WebSocket(this.url));
        ws.onopen = () => ws.send(ticket.ticket);
        ws.onmessage = () => void pull();
        ws.onclose = () => {
          if (!stopped) retry = setTimeout(connect, 5000);
        };
      } catch (e) {
        if (!stopped) {
          retry = setTimeout(connect, 15000);
          void pull();
          onError?.(e);
        }
      }
    };
    const poll = setInterval(pull, 15000);
    const stop = () => {
      stopped = true;
      clearInterval(poll);
      clearTimeout(retry);
      socket?.close();
      this.watchers.delete(stop);
      if (channel === "room" && target) this.leaveRoom(target);
    };
    this.watchers.add(stop);
    void connect();
    return stop;
  }
  close() {
    this.closed = true;
    for (const stop of Array.from(this.watchers)) stop();
    this.rooms.clear();
    this.rows = [];
    this.dispose();
  }
}
