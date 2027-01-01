import type { SocialChannel, SocialSync } from "./social.ts";

export type SocialPage = Omit<SocialSync, "persisted">;
type FeedChannel = SocialChannel | "presence";
type Handler = { page: (data: SocialSync) => void; error?: (e: unknown) => void };
type Watch = {
  id: string;
  key: string;
  channel: FeedChannel;
  target?: string;
  codes?: string[];
  cursor: string;
  handlers: Set<Handler>;
  ready: boolean;
  retriedTicket?: boolean;
  timer?: ReturnType<typeof setTimeout>;
  lease?: ReturnType<typeof setTimeout>;
  timeout?: ReturnType<typeof setTimeout>;
  response?: ReturnType<typeof setTimeout>;
  queue: Promise<void>;
  queued: number;
};
type Transport = {
  ticket: (
    channel: FeedChannel,
    target?: string,
    codes?: string[],
  ) => Promise<{ protocol?: number; ticket: string; target: string }>;
  receive: (channel: FeedChannel, page: SocialPage) => Promise<SocialSync>;
  pull: (channel: FeedChannel, target?: string, cursor?: string, codes?: string[]) => Promise<SocialSync>;
  forget: (roomId: string) => void;
};

const terminal = (e: unknown) => [400, 401, 403, 404].includes((e as { status?: number })?.status ?? 0);

// One transport per signed-in handle. Each logical channel owns its cursor,
// delivery queue and lease. Stale sockets cannot edit the new connection.
export class SocialStream {
  private readonly url: string;
  private readonly transport: Transport;
  private socket?: WebSocket;
  private retry?: ReturnType<typeof setTimeout>;
  private opening?: ReturnType<typeof setTimeout>;
  private serial = 0;
  private failures = 0;
  private httpOnly = false;
  private feeds = new Map<string, Watch>();

  constructor(url: string, transport: Transport) {
    this.url = url;
    this.transport = transport;
  }
  watch(
    channel: FeedChannel,
    target: string | undefined,
    page: Handler["page"],
    error?: Handler["error"],
    codes?: string[],
  ) {
    if (channel === "direct") target = undefined;
    const key = channel === "room" ? "room:" + target : channel;
    let feed = this.feeds.get(key);
    if (
      feed &&
      ((channel === "world" && target && target !== "0" && target !== feed.target) ||
        (channel === "presence" && JSON.stringify(feed.codes) !== JSON.stringify(codes)))
    ) {
      this.stop(feed);
      feed = undefined;
    }
    const handler = { page, error };
    if (feed) feed.handlers.add(handler);
    else {
      if (this.feeds.size >= 8) throw new Error("At most eight social subscriptions per session");
      feed = {
        id: String(++this.serial),
        key,
        channel,
        target,
        codes,
        cursor: "",
        handlers: new Set([handler]),
        ready: false,
        queue: Promise.resolve(),
        queued: 0,
      };
      this.feeds.set(key, feed);
      if (this.httpOnly || typeof WebSocket === "undefined") this.enqueue(feed);
      else if (this.socket?.readyState === 1) void this.subscribe(this.socket, feed);
      else if (!this.socket && !this.retry) this.connect();
      if (!feed.timer) this.plan(feed);
    }
    const current = feed;
    return () => {
      current.handlers.delete(handler);
      if (!current.handlers.size) this.stop(current);
    };
  }
  leave(id: string) {
    const feed = this.feeds.get("room:" + id);
    if (feed) this.stop(feed);
    else this.transport.forget(id);
  }
  close() {
    for (const feed of Array.from(this.feeds.values())) this.stop(feed);
  }
  private stop(feed: Watch) {
    const key = feed.key;
    if (this.feeds.get(key) !== feed) return;
    this.feeds.delete(key);
    feed.handlers.clear();
    clearTimeout(feed.timer);
    clearTimeout(feed.lease);
    clearTimeout(feed.response);
    clearTimeout(feed.timeout);
    if (feed.channel === "room" && feed.target) this.transport.forget(feed.target);
    if (!this.feeds.size) {
      clearTimeout(this.retry);
      this.retry = undefined;
      this.failures = 0;
      this.disconnect();
    } else if (this.socket?.readyState === 1) this.send({ op: "unsub", id: feed.id });
  }
  private send(frame: object) {
    if (this.socket?.readyState !== 1) return;
    try {
      this.socket.send(JSON.stringify(frame));
    } catch {
      this.disconnect();
    }
  }
  private failed(feed: Watch, e: unknown) {
    for (const h of feed.handlers) h.error?.(e);
    if (terminal(e) || (feed.channel === "world" && (e as { status?: number })?.status === 409)) this.stop(feed);
  }
  // A busy channel or a throttled ticket must not reconnect all healthy feeds.
  private subscriptionFailed(ws: WebSocket, feed: Watch, error: unknown) {
    this.failed(feed, error);
    if (!feed.handlers.size || ws !== this.socket) return;
    if (!Array.from(this.feeds.values()).some((other) => other !== feed && other.ready)) {
      this.disconnect();
      return;
    }
    clearTimeout(feed.response);
    clearTimeout(feed.lease);
    clearTimeout(feed.timeout);
    if (feed.ready) this.send({ op: "unsub", id: feed.id });
    if (ws !== this.socket) return;
    feed.ready = false;
    this.plan(feed);
    feed.lease = setTimeout(() => void this.subscribe(ws, feed), 60000);
  }
  private connect() {
    if (!this.feeds.size || this.httpOnly || this.socket || typeof WebSocket === "undefined") return;
    try {
      const ws = (this.socket = new WebSocket(this.url));
      this.opening = setTimeout(() => {
        if (ws === this.socket) this.disconnect();
      }, 10000);
      ws.onopen = () => {
        if (ws !== this.socket) return;
        clearTimeout(this.opening);
        for (const feed of this.feeds.values()) void this.subscribe(ws, feed);
      };
      ws.onmessage = (event) => {
        if (this.socket !== ws) return;
        try {
          const { op, id, page, status, reason } = JSON.parse(event.data);
          const feed = Array.from(this.feeds.values()).find((f) => f.id === id);
          if (!feed) return;
          if (op === "ready") {
            clearTimeout(feed.timeout);
            this.failures = 0;
            feed.retriedTicket = false;
            if (!feed.ready) this.expectPage(feed);
            feed.ready = true;
            this.plan(feed);
            feed.lease = setTimeout(() => void this.subscribe(ws, feed), 300_000);
          } else if (op === "page" && feed.ready && Array.isArray(page?.messages)) {
            clearTimeout(feed.response);
            this.enqueue(feed, page, ws);
          } else if (op === "error") {
            // Only a rejected one-use ticket permits one automatic reissue.
            // Login expiry or a permission error must still reach the caller.
            if (status === 401 && reason === "ticket" && !feed.retriedTicket) {
              feed.retriedTicket = true;
              feed.ready = false;
              clearTimeout(feed.timeout);
              clearTimeout(feed.response);
              clearTimeout(feed.lease);
              this.plan(feed);
              void this.subscribe(ws, feed);
              return;
            }
            const e = Object.assign(new Error("Social subscription unavailable"), { status });
            this.subscriptionFailed(ws, feed, e);
          }
        } catch {
          this.disconnect();
        }
      };
      ws.onclose = () => {
        if (ws === this.socket) this.disconnect();
      };
    } catch {
      this.disconnect();
    }
  }
  private disconnect() {
    const ws = this.socket;
    this.socket = undefined;
    clearTimeout(this.opening);
    ws?.close();
    for (const feed of this.feeds.values()) {
      feed.ready = false;
      clearTimeout(feed.timeout);
      clearTimeout(feed.lease);
      clearTimeout(feed.response);
      if (!this.failures || this.httpOnly) {
        this.plan(feed);
        if (!feed.queued) this.enqueue(feed);
      }
    }
    if (this.feeds.size && !this.retry && !this.httpOnly) {
      this.retry = setTimeout(
        () => {
          this.retry = undefined;
          this.connect();
        },
        Math.min(60000, 5000 * 2 ** this.failures++) + Math.random() * 2000,
      );
    }
  }
  private async subscribe(ws: WebSocket, feed: Watch) {
    if (ws !== this.socket || !feed.handlers.size) return;
    try {
      const grant = await this.transport.ticket(feed.channel, feed.target, feed.codes);
      if (ws !== this.socket || !feed.handlers.size) return;
      if (grant.protocol !== 2) {
        this.httpOnly = true;
        this.disconnect();
        return;
      }
      feed.target = grant.target;
      feed.timeout = setTimeout(() => {
        if (ws === this.socket) this.disconnect();
      }, 10000);
      this.send({ op: "sub", id: feed.id, ticket: grant.ticket, cursor: feed.cursor });
    } catch (e) {
      if (ws !== this.socket || !feed.handlers.size) return;
      this.subscriptionFailed(ws, feed, e);
    }
  }
  private expectPage(feed: Watch) {
    clearTimeout(feed.response);
    feed.response = setTimeout(() => this.disconnect(), 15000);
  }
  private plan(feed: Watch) {
    clearTimeout(feed.timer);
    feed.timer = setTimeout(
      () => {
        if (!feed.handlers.size) return;
        if (feed.ready) {
          this.expectPage(feed);
          this.send({ op: "sync", id: feed.id });
        } else if (!feed.queued) this.enqueue(feed);
        this.plan(feed);
      },
      feed.channel === "presence" ? 30000 : feed.ready ? 60000 : 15000,
    );
  }
  private enqueue(feed: Watch, page?: SocialPage, ws?: WebSocket) {
    if (feed.queued >= 8) {
      this.disconnect();
      return;
    }
    feed.queued++;
    feed.queue = feed.queue
      .then(async () => {
        if (!feed.handlers.size || (ws && ws !== this.socket)) return;
        let current = page;
        do {
          const result: SocialSync = current
            ? await this.transport.receive(feed.channel, current)
            : await this.transport.pull(feed.channel, feed.target, feed.cursor, feed.codes);
          if (!feed.handlers.size) return;
          feed.cursor = result.cursor;
          if (feed.channel === "world") feed.target = result.target;
          for (const h of feed.handlers) h.page(result);
          if (feed.channel !== "direct" || !result.persisted || result.messages.length < 50) return;
          current = undefined;
        } while (feed.handlers.size);
      })
      .catch((e) => this.failed(feed, e))
      .finally(() => {
        feed.queued--;
      });
  }
}
