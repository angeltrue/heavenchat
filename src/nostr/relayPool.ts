import type { Event, EventTemplate } from 'nostr-tools/pure';
import type { Signer } from '../types';
import { DEFAULTS } from '../config';
import { normalizeRelayUrl, nowSec, randomInt, safeJsonParse } from '../utils';
import { rateLimitRetryMs } from './rateLimit';

export type RelayStatus = 'connecting' | 'connected' | 'disconnected';

export interface RelayInfo {
  url: string;
  status: RelayStatus;
  authenticated: boolean;
  attempts: number;
  lastNotice?: string;
}

export interface SubHandlers {
  onevent?: (raw: unknown, relay: string, subId: string) => void;
  oneose?: (relay: string, subId: string) => void;
  onclosed?: (relay: string, subId: string, message: string) => void;
}

export interface PoolSub {
  id: string;
  close(): void;
}

export interface PublishResult {
  relay: string;
  ok: boolean;
  message: string;
}

interface LogicalSub {
  id: string;
  relayUrls: Set<string>;
  filters: Record<string, unknown>[];
  handlers: SubHandlers;
  closed: boolean;
}

interface PendingOk {
  resolve: (ok: boolean, message: string) => void;
  timer: number;
}

const WS_OPEN = 1;

export class RelayConnection {
  readonly url: string;
  lastNotice?: string;
  private ws: WebSocket | null = null;
  private closed = false;
  status: RelayStatus = 'disconnected';
  authenticated = false;
  attempts = 0;
  private reconnectTimer: number | null = null;
  private baseSubs = new Map<string, Record<string, unknown>[]>();
  private pendingOk = new Map<string, PendingOk[]>();
  private openWaiters = new Set<() => void>();
  private rejectOpenWaiters = new Set<(reason: string) => void>();
  private authEventId: string | null = null;
  private authInFlight = false;
  private authPromise: Promise<void> | null = null;
  private resolveAuth: (() => void) | null = null;
  private rateLimitedUntil = 0;

  constructor(
    url: string,
    private pool: RelayPool,
  ) {
    this.url = url;
  }

  connect(): void {
    if (this.closed || this.ws) return;
    this.setStatus('connecting');
    let ws: WebSocket;
    try {
      ws = new WebSocket(this.url);
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;
    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.attempts = 0;
      this.authenticated = false;
      this.rateLimitedUntil = 0;
      this.setStatus('connected');
      this.notifyOpenWaiters();
      this.resubscribeAll();
    };
    ws.onmessage = (ev: MessageEvent) => {
      if (this.ws !== ws) return;
      this.handleMessage(ev.data);
    };
    ws.onerror = () => {
      // onclose will follow; status is handled there.
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.authenticated = false;
      this.authInFlight = false;
      this.resolveAuth?.();
      this.resolveAuth = null;
      this.authPromise = null;
      this.rejectPending('relay disconnected');
      this.notifyOpenWaitersRejected('relay disconnected');
      this.setStatus('disconnected');
      this.scheduleReconnect();
    };
  }

  /** Manual retry from the offline banner: skip the remaining backoff and reconnect immediately. */
  retryNow(): void {
    if (this.closed || this.status === 'connected' || this.status === 'connecting') return;
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.attempts = 0;
    this.connect();
  }

  private setStatus(status: RelayStatus): void {
    this.status = status;
    this.pool.notifyStatus();
  }

  private scheduleReconnect(): void {
    if (this.closed || this.reconnectTimer !== null) return;
    const exp = Math.min(this.attempts, 8);
    const raw = Math.min(DEFAULTS.reconnectMaxMs, DEFAULTS.reconnectMinMs * 2 ** exp);
    const jitter = Math.floor(raw * (0.8 + (randomInt(41) - 20) / 100));
    this.attempts += 1;
    this.pool.notifyStatus();
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.closed) this.connect();
    }, jitter);
  }

  private waitOpen(timeoutMs: number): Promise<void> {
    if (this.ws && this.ws.readyState === WS_OPEN) return Promise.resolve();
    if (this.closed) return Promise.reject(new Error('relay connection closed'));
    return new Promise((resolve, reject) => {
      let done = false;
      const cleanup = () => {
        clearTimeout(timer);
        this.openWaiters.delete(ok);
        this.rejectOpenWaiters.delete(fail);
      };
      const ok = () => {
        if (done) return;
        done = true;
        cleanup();
        if (this.ws && this.ws.readyState === WS_OPEN) resolve();
        else reject(new Error('relay disconnected'));
      };
      const fail = (reason: string) => {
        if (done) return;
        done = true;
        cleanup();
        reject(new Error(reason));
      };
      const timer = window.setTimeout(() => fail('relay connection timed out'), timeoutMs);
      this.openWaiters.add(ok);
      this.rejectOpenWaiters.add(fail);
    });
  }

  private notifyOpenWaiters(): void {
    for (const w of [...this.openWaiters]) w();
  }

  private notifyOpenWaitersRejected(reason: string): void {
    for (const w of [...this.rejectOpenWaiters]) w(reason);
  }

  private rejectPending(reason: string): void {
    for (const list of this.pendingOk.values()) {
      for (const p of list) {
        clearTimeout(p.timer);
        p.resolve(false, reason);
      }
    }
    this.pendingOk.clear();
  }

  private sendJson(payload: unknown[]): boolean {
    if (!this.ws || this.ws.readyState !== WS_OPEN) return false;
    try {
      this.ws.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }

  addSub(subId: string, filters: Record<string, unknown>[]): void {
    this.baseSubs.set(subId, filters);
    this.sendReq(subId, filters);
  }

  removeSub(subId: string): void {
    if (!this.baseSubs.delete(subId)) return;
    this.sendJson(['CLOSE', subId]);
  }

  private sendReq(subId: string, filters: Record<string, unknown>[]): void {
    if (!this.baseSubs.has(subId)) return;
    this.sendJson(['REQ', subId, ...filters]);
  }

  resubscribeAll(): void {
    if (!this.ws || this.ws.readyState !== WS_OPEN) return;
    for (const [subId, filters] of this.baseSubs) this.sendReq(subId, filters);
  }

  private markRateLimited(message: string): void {
    const ms = rateLimitRetryMs(message);
    if (ms !== null) this.rateLimitedUntil = Date.now() + ms;
  }

  async publish(event: Event, timeoutMs: number = DEFAULTS.publishTimeoutMs): Promise<PublishResult> {
    const rateWait = this.rateLimitedUntil - Date.now();
    if (rateWait > 0) {
      return { relay: this.url, ok: false, message: `rate-limited: retry in ${Math.ceil(rateWait / 1000)}s` };
    }
    try {
      await this.waitOpen(Math.min(timeoutMs, 2500));
      if (this.authInFlight && this.authPromise) {
        await Promise.race([
          this.authPromise,
          new Promise<void>((resolve) => window.setTimeout(resolve, Math.min(timeoutMs, 2500))),
        ]);
      }
    } catch (err) {
      return { relay: this.url, ok: false, message: err instanceof Error ? err.message : 'relay offline' };
    }
    return new Promise((resolve) => {
      const entry: PendingOk = {
        resolve: (ok, message) => resolve({ relay: this.url, ok, message }),
        timer: 0,
      };
      entry.timer = window.setTimeout(() => {
        const list = this.pendingOk.get(event.id);
        if (list) {
          const idx = list.indexOf(entry);
          if (idx >= 0) list.splice(idx, 1);
          if (!list.length) this.pendingOk.delete(event.id);
        }
        resolve({ relay: this.url, ok: false, message: 'timeout waiting for relay OK' });
      }, timeoutMs);
      const list = this.pendingOk.get(event.id) ?? [];
      list.push(entry);
      this.pendingOk.set(event.id, list);
      if (!this.sendJson(['EVENT', event])) {
        clearTimeout(entry.timer);
        const l = this.pendingOk.get(event.id);
        if (l) {
          const idx = l.indexOf(entry);
          if (idx >= 0) l.splice(idx, 1);
          if (!l.length) this.pendingOk.delete(event.id);
        }
        resolve({ relay: this.url, ok: false, message: 'relay not connected' });
      }
    });
  }

  private handleMessage(data: unknown): void {
    if (typeof data !== 'string') return; // binary frames rejected
    if (data.length > DEFAULTS.maxFrameBytes) return;
    const parsed = safeJsonParse(data);
    if (!Array.isArray(parsed) || typeof parsed[0] !== 'string') return;
    const type = parsed[0];
    if (type === 'EVENT') {
      if (parsed.length < 3 || typeof parsed[1] !== 'string') return;
      this.pool.dispatchEvent(this.url, parsed[1], parsed[2]);
    } else if (type === 'EOSE') {
      if (typeof parsed[1] !== 'string') return;
      this.pool.dispatchEose(this.url, parsed[1]);
    } else if (type === 'OK') {
      const id = parsed[1];
      const ok = parsed[2] === true;
      const message = typeof parsed[3] === 'string' ? parsed[3].slice(0, 300) : '';
      if (typeof id !== 'string') return;
      if (!ok) this.markRateLimited(message);
      if (this.authEventId && id === this.authEventId) {
        this.authEventId = null;
        this.authInFlight = false;
        this.resolveAuth?.();
        this.resolveAuth = null;
        this.authPromise = null;
        if (ok) {
          this.authenticated = true;
          this.pool.notifyStatus();
          this.resubscribeAll();
        }
        return;
      }
      const list = this.pendingOk.get(id);
      if (list) {
        this.pendingOk.delete(id);
        for (const p of list) {
          clearTimeout(p.timer);
          p.resolve(ok, message);
        }
      }
    } else if (type === 'AUTH') {
      const challenge = parsed[1];
      if (typeof challenge === 'string' && challenge.length > 0 && challenge.length <= 500) {
        void this.authenticate(challenge);
      }
    } else if (type === 'CLOSED') {
      const subId = parsed[1];
      const message = typeof parsed[2] === 'string' ? parsed[2].slice(0, 300) : '';
      if (typeof subId !== 'string') return;
      this.markRateLimited(message);
      this.pool.dispatchClosed(this.url, subId, message);
    } else if (type === 'NOTICE') {
      const message = typeof parsed[1] === 'string' ? parsed[1].slice(0, 300) : '';
      this.markRateLimited(message);
      this.pool.dispatchNotice(this.url, message);
    }
  }

  private async authenticate(challenge: string): Promise<void> {
    if (this.closed || this.authInFlight) return;
    const signer = this.pool.getAuthSigner();
    if (!signer) return;
    this.authInFlight = true;
    this.authPromise = new Promise<void>((resolve) => {
      this.resolveAuth = resolve;
    });
    const fail = () => {
      this.authEventId = null;
      this.authInFlight = false;
      this.resolveAuth?.();
      this.resolveAuth = null;
      this.authPromise = null;
    };
    try {
      const template: EventTemplate = {
        kind: 22242,
        created_at: nowSec(),
        tags: [
          ['relay', this.url],
          ['challenge', challenge],
        ],
        content: '',
      };
      const signed = await signer.signEvent(template);
      if (this.closed || !signed || signed.pubkey !== (await signer.getPublicKey())) {
        fail();
        return;
      }
      this.authEventId = signed.id;
      if (!this.sendJson(['AUTH', signed])) fail();
    } catch {
      fail();
    }
  }

  destroy(): void {
    this.closed = true;
    this.authInFlight = false;
    this.resolveAuth?.();
    this.resolveAuth = null;
    this.authPromise = null;
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.rejectPending('relay connection closed');
    this.notifyOpenWaitersRejected('relay connection closed');
    const ws = this.ws;
    this.ws = null;
    this.status = 'disconnected';
    this.baseSubs.clear();
    if (ws) {
      ws.onopen = null;
      ws.onmessage = null;
      ws.onclose = null;
      ws.onerror = null;
      try {
        ws.close();
      } catch {
        // ignore
      }
    }
  }
}

export class RelayPool {
  private connections = new Map<string, RelayConnection>();
  private logicalSubs = new Map<string, LogicalSub>();
  private baseRelays = new Set<string>();
  private authSigner: Signer | null = null;
  private subCounter = 0;
  onStatusChange?: () => void;
  onNotice?: (url: string, message: string) => void;

  setAuthSigner(signer: Signer | null): void {
    this.authSigner = signer;
  }

  getAuthSigner(): Signer | null {
    return this.authSigner;
  }

  notifyStatus(): void {
    this.onStatusChange?.();
  }

  setBaseRelays(urls: string[]): void {
    const next = new Set<string>();
    for (const raw of urls) {
      const u = normalizeRelayUrl(raw, false);
      if (u) next.add(u);
    }
    this.baseRelays = next;
    for (const url of next) this.ensure(url);
    for (const [url, conn] of [...this.connections]) {
      if (!next.has(url) && !this.hasSubsFor(url, conn)) this.destroyConnection(url);
    }
    this.notifyStatus();
  }

  private hasSubsFor(url: string, conn: RelayConnection): boolean {
    void conn;
    for (const sub of this.logicalSubs.values()) if (sub.relayUrls.has(url)) return true;
    return false;
  }

  private ensure(url: string): RelayConnection {
    let conn = this.connections.get(url);
    if (!conn) {
      conn = new RelayConnection(url, this);
      this.connections.set(url, conn);
      conn.connect();
    } else if (conn.status === 'disconnected') {
      conn.connect();
    }
    return conn;
  }

  private destroyConnection(url: string): void {
    const conn = this.connections.get(url);
    if (!conn) return;
    conn.destroy();
    this.connections.delete(url);
  }

  releaseIfUnused(url: string): void {
    if (this.baseRelays.has(url)) return;
    const conn = this.connections.get(url);
    if (!conn) return;
    if (!this.hasSubsFor(url, conn)) this.destroyConnection(url);
  }

  subscribe(relayUrls: string[], filters: Record<string, unknown>[], handlers: SubHandlers): PoolSub {
    const id = `s${++this.subCounter}`;
    const normalized: string[] = [];
    for (const raw of relayUrls) {
      const u = normalizeRelayUrl(raw, false);
      if (u && !normalized.includes(u)) normalized.push(u);
    }
    const sub: LogicalSub = { id, relayUrls: new Set(normalized), filters, handlers, closed: false };
    this.logicalSubs.set(id, sub);
    for (const url of normalized) {
      const conn = this.ensure(url);
      conn.addSub(id, filters);
    }
    return {
      id,
      close: () => {
        if (sub.closed) return;
        sub.closed = true;
        this.logicalSubs.delete(id);
        for (const url of normalized) {
          const conn = this.connections.get(url);
          if (!conn) continue;
          conn.removeSub(id);
          this.releaseIfUnused(url);
        }
      },
    };
  }

  dispatchEvent(relay: string, subId: string, raw: unknown): void {
    const sub = this.logicalSubs.get(subId);
    if (!sub || sub.closed || !sub.relayUrls.has(relay)) return;
    sub.handlers.onevent?.(raw, relay, subId);
  }

  dispatchEose(relay: string, subId: string): void {
    const sub = this.logicalSubs.get(subId);
    if (!sub || sub.closed || !sub.relayUrls.has(relay)) return;
    sub.handlers.oneose?.(relay, subId);
  }

  dispatchClosed(relay: string, subId: string, message: string): void {
    const sub = this.logicalSubs.get(subId);
    if (!sub || sub.closed || !sub.relayUrls.has(relay)) return;
    sub.handlers.onclosed?.(relay, subId, message);
  }

  dispatchNotice(relay: string, message: string): void {
    const conn = this.connections.get(relay);
    if (conn) conn.lastNotice = message;
    this.onNotice?.(relay, message);
  }

  async publish(relayUrls: string[], event: Event, timeoutMs: number = DEFAULTS.publishTimeoutMs): Promise<PublishResult[]> {
    const urls: string[] = [];
    for (const raw of relayUrls) {
      const u = normalizeRelayUrl(raw, false);
      if (u && !urls.includes(u)) urls.push(u);
    }
    if (!urls.length) return [];
    const results = await Promise.all(
      urls.map((url) => {
        const conn = this.ensure(url);
        return conn.publish(event, timeoutMs);
      }),
    );
    for (const url of urls) this.releaseIfUnused(url);
    return results;
  }

  /**
   * Bounded one-shot query. Resolves on all-EOSE or timeout. Ephemeral relays are
   * released afterward; base relays stay connected.
   */
  query(relayUrls: string[], filters: Record<string, unknown>[], timeoutMs: number = DEFAULTS.queryTimeoutMs): Promise<{ event: unknown; relay: string }[]> {
    const urls: string[] = [];
    for (const raw of relayUrls) {
      const u = normalizeRelayUrl(raw, false);
      if (u && !urls.includes(u)) urls.push(u);
    }
    if (!urls.length) return Promise.resolve([]);
    return new Promise((resolve) => {
      const events: { event: unknown; relay: string }[] = [];
      const eoseRelays = new Set<string>();
      let done = false;
      let sub: PoolSub | null = null;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        sub?.close();
        for (const url of urls) this.releaseIfUnused(url);
        resolve(events);
      };
      const timer = window.setTimeout(finish, timeoutMs);
      sub = this.subscribe(urls, filters, {
        onevent: (raw, relay) => {
          if (!done) events.push({ event: raw, relay });
        },
        oneose: (relay) => {
          eoseRelays.add(relay);
          if (eoseRelays.size >= urls.length) finish();
        },
      });
    });
  }

  getRelayInfos(): RelayInfo[] {
    return [...this.connections.values()]
      .map((c) => ({ url: c.url, status: c.status, authenticated: c.authenticated, attempts: c.attempts, lastNotice: c.lastNotice }))
      .sort((a, b) => a.url.localeCompare(b.url));
  }

  /** URLs of relay sockets that currently have an open WebSocket connection. */
  connectedUrls(): string[] {
    return [...this.connections.values()].filter((c) => c.status === 'connected').map((c) => c.url);
  }

  /** URLs of relay sockets that are open or still trying to open. */
  connectingOrConnectedUrls(): string[] {
    return [...this.connections.values()].filter((c) => c.status !== 'disconnected').map((c) => c.url);
  }

  getStatus(url: string): RelayInfo | null {
    const u = normalizeRelayUrl(url, false) ?? url;
    const conn = this.connections.get(u);
    if (!conn) return null;
    return { url: conn.url, status: conn.status, authenticated: conn.authenticated, attempts: conn.attempts, lastNotice: conn.lastNotice };
  }

  retryDisconnected(): void {
    for (const conn of this.connections.values()) {
      if (conn.status === 'disconnected') conn.retryNow();
    }
  }

  connectedCount(urls: string[]): { connected: number; total: number } {
    let connected = 0;
    let total = 0;
    for (const raw of urls) {
      const u = normalizeRelayUrl(raw, false);
      if (!u) continue;
      total++;
      const conn = this.connections.get(u);
      if (conn && conn.status === 'connected') connected++;
    }
    return { connected, total };
  }

  destroy(): void {
    for (const sub of [...this.logicalSubs.values()]) sub.closed = true;
    this.logicalSubs.clear();
    for (const conn of this.connections.values()) conn.destroy();
    this.connections.clear();
    this.baseRelays.clear();
    this.authSigner = null;
  }
}
