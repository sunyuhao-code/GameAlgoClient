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
  renewal?: { ticket: string; requestedAt: number };
  retriedTicket?: boolean;
  retryAt?: number;
  pausePulls?: boolean;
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
  private readonly ticketTimes: number[] = [];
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
  // Count attempts across renewals, one-use ticket replacements and reconnects.
  // Reserve a second at the edge of the server's 12/minute window.
  private ticketDelay(feed: Watch) {
    const now = Date.now();
    while (this.ticketTimes.length && this.ticketTimes[0] + 61000 <= now) this.ticketTimes.shift();
    const available = this.ticketTimes.length < 12 ? 0 : this.ticketTimes[0] + 61000;
    return Math.max(0, Math.max(available, feed.retryAt ?? 0) - now);
  }
  private canPull(feed: Watch) {
    return !feed.queued && (!feed.pausePulls || Date.now() >= (feed.retryAt ?? 0));
  }
  // A busy channel or a throttled ticket must not reconnect all healthy feeds.
  private subscriptionFailed(ws: WebSocket, feed: Watch, error: unknown) {
    this.failed(feed, error);
    if (!feed.handlers.size || ws !== this.socket) return;
    const { status, retryAfter } = (error as { status?: number; retryAfter?: number }) ?? {};
    const unavailable = (status ?? 0) >= 500;
    const seconds =
      typeof retryAfter === "number" && Number.isFinite(retryAfter) && retryAfter > 0
        ? Math.min(120, retryAfter)
        : unavailable
          ? 20 + Math.random() * 20
          : 60;
    // Keep each deadline even when the last subscription loses the socket.
    feed.retryAt = Date.now() + seconds * 1000 + (unavailable ? Math.random() * 1000 : 0);
    feed.pausePulls = unavailable;
    clearTimeout(feed.response);
    clearTimeout(feed.lease);
    clearTimeout(feed.timeout);
    if (feed.ready) this.send({ op: "unsub", id: feed.id });
    if (ws !== this.socket) return;
    feed.ready = false;
    this.plan(feed);
    if (Array.from(this.feeds.values()).every((f) => !f.ready && (f.retryAt ?? 0) > Date.now())) {
      this.disconnect();
      return;
    }
    feed.lease = setTimeout(() => void this.subscribe(ws, feed), this.ticketDelay(feed));
  }
  private connect() {
    if (!this.feeds.size || this.httpOnly || this.socket || typeof WebSocket === "undefined") return;
    // The server retires empty sockets after five seconds. Open one only
    // when at least one subscription can actually acquire a ticket.
    const delay = Array.from(this.feeds.values()).reduce(
      (min, feed) => Math.min(min, this.ticketDelay(feed)),
      Infinity,
    );
    if (delay > 0) {
      this.retry = setTimeout(() => {
        this.retry = undefined;
        this.connect();
      }, delay);
      return;
    }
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
          const { op, id, page, status, reason, retryAfter, retained } = JSON.parse(event.data);
          const feed = Array.from(this.feeds.values()).find((f) => f.id === id);
          if (!feed) return;
          if (op === "ready") {
            clearTimeout(feed.timeout);
            feed.renewal = undefined;
            feed.retriedTicket = false;
            if (!feed.ready) this.expectPage(feed);
            feed.ready = true;
            this.plan(feed);
            feed.lease = setTimeout(() => void this.subscribe(ws, feed), 300_000);
          } else if (op === "page" && feed.ready && Array.isArray(page?.messages)) {
            clearTimeout(feed.response);
            feed.response = undefined;
            this.failures = 0;
            this.enqueue(feed, page, ws);
          } else if (op === "error") {
            const renewal = feed.renewal;
            feed.renewal = undefined;
            if (retained === true && feed.ready && status >= 500 && status < 600) {
              // Only the renewal failed. Keep receiving pages and leave any
              // outstanding sync watchdog running on the original grant.
              clearTimeout(feed.timeout);
              clearTimeout(feed.lease);
              const seconds = Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(120, retryAfter) : 10;
              const delay = seconds * 1000 + Math.random() * 1000;
              feed.retryAt = Date.now() + delay;
              feed.lease = setTimeout(() => {
                if (ws !== this.socket || !feed.handlers.size) return;
                // Reuse the unconsumed ticket once, with margin for network delay.
                if (renewal && Date.now() - renewal.requestedAt < 25000) {
                  feed.retryAt = undefined;
                  this.sendTicket(ws, feed, renewal.ticket);
                } else void this.subscribe(ws, feed);
              }, delay);
              return;
            }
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
            const e = Object.assign(new Error("Social subscription unavailable"), { status, retryAfter });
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
      feed.renewal = undefined;
      clearTimeout(feed.timeout);
      clearTimeout(feed.lease);
      clearTimeout(feed.response);
      if (!this.failures || this.httpOnly) {
        this.plan(feed);
        if (this.canPull(feed)) this.enqueue(feed);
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
    const delay = this.ticketDelay(feed);
    if (delay > 0) {
      feed.lease = setTimeout(() => void this.subscribe(ws, feed), delay);
      return;
    }
    feed.retryAt = undefined;
    feed.pausePulls = false;
    const requestedAt = Date.now();
    this.ticketTimes.push(requestedAt);
    try {
      const grant = await this.transport.ticket(feed.channel, feed.target, feed.codes);
      if (ws !== this.socket || !feed.handlers.size) return;
      if (grant.protocol !== 2) {
        this.httpOnly = true;
        this.disconnect();
        return;
      }
      feed.target = grant.target;
      if (feed.ready) feed.renewal = { ticket: grant.ticket, requestedAt };
      this.sendTicket(ws, feed, grant.ticket);
    } catch (e) {
      if (ws !== this.socket || !feed.handlers.size) return;
      this.subscriptionFailed(ws, feed, e);
    }
  }
  private sendTicket(ws: WebSocket, feed: Watch, ticket: string) {
    feed.timeout = setTimeout(() => {
      if (ws === this.socket) this.disconnect();
    }, 10000);
    this.send({ op: "sub", id: feed.id, ticket, cursor: feed.cursor });
  }
  private expectPage(feed: Watch) {
    clearTimeout(feed.response);
    // Five server retries take up to 23.25s plus I/O. Do not let a presence
    // sync at 30s extend a missing response indefinitely.
    feed.response = setTimeout(() => this.disconnect(), 35000);
  }
  private plan(feed: Watch) {
    clearTimeout(feed.timer);
    feed.timer = setTimeout(
      () => {
        if (!feed.handlers.size) return;
        if (feed.ready) {
          if (!feed.response) {
            this.expectPage(feed);
            this.send({ op: "sync", id: feed.id });
          }
        } else if (this.canPull(feed)) this.enqueue(feed);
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
