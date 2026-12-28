import type { Page } from '@playwright/test';

export interface FakeRelayOptions {
  authRelays?: string[];
  deadRelays?: string[];
  /** Relays that store/broadcast events but never send NIP-01 OK (simulates stalled publishers). */
  silentOkRelays?: string[];
  /** Events visible only on specific relays at boot (keyed by relay URL). */
  relayOnlyEvents?: Record<string, unknown[]>;
  /** Per-relay REQ response delay in milliseconds (simulates slow relays). */
  relayDelays?: Record<string, number>;
}

/**
 * Injects a deterministic in-memory Nostr relay network as a fake WebSocket.
 * All relay URLs share one event store; subscriptions and filters behave like
 * real relays (REQ/EVENT/EOSE/CLOSE/EVENT/OK/AUTH/CLOSED). No live network.
 */
export async function installFakeRelay(page: Page, seedEvents: unknown[], opts: FakeRelayOptions = {}): Promise<void> {
  await page.addInitScript(
    ({ seedEvents, opts }) => {
      const state = {
        events: [...seedEvents] as any[],
        connections: new Set<any>(),
        authRelays: new Set<string>(opts.authRelays ?? []),
        deadRelays: new Set<string>(opts.deadRelays ?? []),
        silentOkRelays: new Set<string>(opts.silentOkRelays ?? []),
        published: [] as any[],
        publishedByRelay: new Map<string, any[]>(),
        relayOnlyEvents: new Map<string, any[]>(),
        relayDelays: new Map<string, number>(),
        authEvents: [] as any[],
        rejectNext: null as null | { kind: number; content: string; message: string; seenRelays: Set<string> },
        offline: false,
        counter: 0,
      };
      const dropAll = () => {
        for (const c of Array.from(state.connections) as any[]) {
          c.readyState = 3;
          c.onclose?.({ code: 1006, reason: 'dropped' });
          state.connections.delete(c);
        }
      };
      const norm = (url: string) => url.replace(/\/+$/, '');
      for (const [url, events] of Object.entries(opts.relayOnlyEvents ?? {})) {
        state.relayOnlyEvents.set(norm(url), [...(events as any[])]);
      }
      for (const [url, ms] of Object.entries(opts.relayDelays ?? {})) {
        state.relayDelays.set(norm(url), Number(ms) || 0);
      }
      const matchFilter = (f: any, ev: any): boolean => {
        if (f.ids && !f.ids.includes(ev.id)) return false;
        if (f.authors && !f.authors.includes(ev.pubkey)) return false;
        if (f.kinds && !f.kinds.includes(ev.kind)) return false;
        if (typeof f.since === 'number' && ev.created_at < f.since) return false;
        if (typeof f.until === 'number' && ev.created_at > f.until) return false;
        for (const key of Object.keys(f)) {
          if (key[0] === '#') {
            const tagName = key.slice(1);
            const wanted: string[] = f[key];
            if (!Array.isArray(wanted) || !wanted.length) continue;
            const has = ev.tags.some((t: string[]) => t[0] === tagName && wanted.includes(t[1]));
            if (!has) return false;
          }
        }
        return true;
      };
      const query = (filters: any[], relayUrl: string): any[] => {
        const out: any[] = [];
        const seen = new Set<string>();
        const pool = [...state.events, ...(state.relayOnlyEvents.get(relayUrl) ?? [])];
        for (const f of filters) {
          const matched = pool.filter((ev) => matchFilter(f, ev)).sort((a, b) => b.created_at - a.created_at);
          const limited = typeof f.limit === 'number' ? matched.slice(0, f.limit) : matched;
          for (const ev of limited) {
            if (!seen.has(ev.id)) {
              seen.add(ev.id);
              out.push(ev);
            }
          }
        }
        return out;
      };

      class FakeWebSocket {
        static CONNECTING = 0;
        static OPEN = 1;
        static CLOSING = 2;
        static CLOSED = 3;
        readonly CONNECTING = 0;
        readonly OPEN = 1;
        readonly CLOSING = 2;
        readonly CLOSED = 3;
        url: string;
        readyState = 0;
        onopen: ((ev: any) => void) | null = null;
        onmessage: ((ev: any) => void) | null = null;
        onclose: ((ev: any) => void) | null = null;
        onerror: ((ev: any) => void) | null = null;
        subs = new Map<string, any[]>();
        authed = false;
        closedByUs = false;
        isDead = false;
        constructor(url: string) {
          this.url = norm(url);
          this.isDead = state.deadRelays.has(this.url);
          setTimeout(() => {
            if (this.closedByUs) return;
            if (this.isDead || state.offline) {
              this.readyState = 3;
              this.onerror?.({});
              this.onclose?.({ code: 1006, reason: 'offline' });
              return;
            }
            this.readyState = 1;
            state.connections.add(this);
            this.onopen?.({});
            if (state.authRelays.has(this.url)) {
              this.emit(['AUTH', `challenge-${++state.counter}`]);
            }
          }, 8);
        }
        private emit(payload: unknown[]) {
          if (this.readyState !== 1) return;
          setTimeout(() => {
            if (this.readyState === 1) this.onmessage?.({ data: JSON.stringify(payload) });
          }, 0);
        }
        private deliver(ev: any) {
          for (const [id, filters] of this.subs) {
            if (filters.some((f) => matchFilter(f, ev))) {
              this.emit(['EVENT', id, ev]);
            }
          }
        }
        deliverUnscoped(ev: any) {
          for (const [id, filters] of this.subs) {
            if (filters.some((f) => !f['#g'] && matchFilter(f, ev))) {
              this.emit(['EVENT', id, ev]);
            }
          }
        }
        send(data: string) {
          if (this.readyState !== 1) return;
          let msg: any[];
          try {
            msg = JSON.parse(data);
          } catch {
            return;
          }
          const type = msg[0];
          if (type === 'REQ') {
            const id = msg[1];
            const filters = msg.slice(2);
            if (state.authRelays.has(this.url) && !this.authed) {
              this.emit(['NOTICE', 'auth-required: authenticate before subscribing']);
              this.emit(['CLOSED', id, 'auth-required: authenticate to read']);
              return;
            }
            this.subs.set(id, filters);
            const events = query(filters, this.url);
            const delay = state.relayDelays.get(this.url) ?? 0;
            const respond = () => {
              if (this.readyState !== 1 || !this.subs.has(id)) return;
              for (const ev of events) this.emit(['EVENT', id, ev]);
              this.emit(['EOSE', id]);
            };
            if (delay > 0) setTimeout(respond, delay);
            else respond();
          } else if (type === 'CLOSE') {
            this.subs.delete(msg[1]);
          } else if (type === 'AUTH') {
            const ev = msg[1];
            state.authEvents.push({ relay: this.url, event: ev });
            this.authed = true;
            this.emit(['OK', ev.id, true, '']);
          } else if (type === 'EVENT') {
            const ev = msg[1];
            const log = state.publishedByRelay.get(this.url) ?? [];
            if (log.length < 2000) log.push(ev);
            state.publishedByRelay.set(this.url, log);
            if (
              state.rejectNext &&
              ev.kind === state.rejectNext.kind &&
              ev.content === state.rejectNext.content &&
              !state.rejectNext.seenRelays.has(this.url)
            ) {
              // Reject the first publish round on every relay for this event (so no relay accepts it).
              state.rejectNext.seenRelays.add(this.url);
              this.emit(['OK', ev.id, false, state.rejectNext.message]);
              return;
            }
            if (!state.events.some((e) => e.id === ev.id)) {
              state.events.push(ev);
              state.published.push(ev);
              setTimeout(() => {
                for (const c of state.connections) c.deliver(ev);
              }, 2);
            }
            // A silent relay accepts/broadcasts the event but withholds OK so the publisher stays pending.
            if (state.silentOkRelays.has(this.url)) return;
            this.emit(['OK', ev.id, true, '']);
          }
        }
        close() {
          this.closedByUs = true;
          if (this.readyState === 3) return;
          this.readyState = 3;
          state.connections.delete(this);
          this.onclose?.({ code: 1000, reason: '' });
        }
      }
      (window as any).WebSocket = FakeWebSocket as any;
      (window as any).__heavenTest = {
        seed(events: any[]) {
          for (const ev of events) if (!state.events.some((e) => e.id === ev.id)) state.events.push(ev);
        },
        seedRelayOnly(relayUrl: string, events: any[]) {
          const key = norm(relayUrl);
          const list = state.relayOnlyEvents.get(key) ?? [];
          for (const ev of events) if (!list.some((e) => e.id === ev.id)) list.push(ev);
          state.relayOnlyEvents.set(key, list);
        },
        publishedOn(relayUrl: string) {
          return (state.publishedByRelay.get(norm(relayUrl)) ?? []).slice();
        },
        push(ev: any) {
          if (!state.events.some((e) => e.id === ev.id)) {
            state.events.push(ev);
            state.published.push(ev);
          }
          for (const c of state.connections) c.deliver(ev);
        },
        pushCollectorOnly(ev: any) {
          if (!state.events.some((e) => e.id === ev.id)) state.events.push(ev);
          for (const c of state.connections) c.deliverUnscoped(ev);
        },
        pushCollectorBurst(events: any[]) {
          let target: any = null;
          let subId = '';
          for (const c of Array.from(state.connections) as any[]) {
            if (c.readyState !== 1) continue;
            for (const [id, filters] of c.subs) {
              if ((filters as any[]).some((f) => Array.isArray(f.kinds) && f.kinds.includes(20000) && !f['#g'])) {
                target = c;
                subId = id;
                break;
              }
            }
            if (target) break;
          }
          if (!target) return false;
          for (const ev of events) target.onmessage?.({ data: JSON.stringify(['EVENT', subId, ev]) });
          return true;
        },
        events: () => state.events.slice(),
        published: () => state.published.slice(),
        authEvents: () => state.authEvents.slice(),
        connections: () => Array.from(state.connections).map((c: any) => ({ url: c.url, subs: Array.from(c.subs.keys()) })),
        dropAll() {
          dropAll();
        },
        setOffline(offline: boolean) {
          state.offline = offline;
          if (offline) dropAll();
        },
        rejectNext(kind: number, content: string, message: string) {
          state.rejectNext = { kind, content, message, seenRelays: new Set() };
        },
        notice(relayUrl: string, text: string) {
          const target = norm(relayUrl);
          for (const c of state.connections) {
            if (c.url === target && c.readyState === 1) c.onmessage?.({ data: JSON.stringify(['NOTICE', text]) });
          }
        },
        rejectAuth() {
          // Reserved for auth-failure tests.
        },
        clearReject() {
          state.rejectNext = null;
        },
        reset() {
          state.events = [];
          state.published = [];
        },
      };
    },
    { seedEvents, opts },
  );
}

export async function worldEvents(page: Page): Promise<any[]> {
  return page.evaluate(() => (window as any).__heavenTest.events());
}

export async function publishedEvents(page: Page): Promise<any[]> {
  return page.evaluate(() => (window as any).__heavenTest.published());
}

export async function pushEvent(page: Page, event: unknown): Promise<void> {
  await page.evaluate((ev) => (window as any).__heavenTest.push(ev), event);
}

export async function seedEvents(page: Page, events: unknown[]): Promise<void> {
  await page.evaluate((evs) => (window as any).__heavenTest.seed(evs), events);
}

export async function connectionList(page: Page): Promise<{ url: string; subs: string[] }[]> {
  return page.evaluate(() => (window as any).__heavenTest.connections());
}

export async function seedRelayOnly(page: Page, relayUrl: string, events: unknown[]): Promise<void> {
  await page.evaluate(({ relayUrl: url, events: evs }) => (window as any).__heavenTest.seedRelayOnly(url, evs), { relayUrl, events });
}

export async function publishedOn(page: Page, relayUrl: string): Promise<any[]> {
  return page.evaluate((url) => (window as any).__heavenTest.publishedOn(url), relayUrl);
}

export async function setOffline(page: Page, offline: boolean): Promise<void> {
  await page.evaluate((v) => (window as any).__heavenTest.setOffline(v), offline);
}

export async function pushNotice(page: Page, relayUrl: string, text: string): Promise<void> {
  await page.evaluate(({ relayUrl: url, text: msg }) => (window as any).__heavenTest.notice(url, msg), { relayUrl, text });
}
