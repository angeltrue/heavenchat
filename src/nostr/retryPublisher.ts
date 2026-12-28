import type { Event } from 'nostr-tools/pure';
import { DEFAULTS } from '../config';
import { clamp, normalizeRelayUrl, randomInt } from '../utils';
import type { RelayPool } from './relayPool';
import { rateLimitRetryMs } from './rateLimit';

export interface PublishSummary {
  ok: boolean;
  accepted: number;
  total: number;
  detail: string;
  results: { relay: string; ok: boolean; message: string }[];
}

export type OutboxState = 'pending' | 'sent' | 'failed';

interface RetryRelayState {
  attempts: number;
  timer: number | null;
  done: boolean;
  ok: boolean;
}

/**
 * Publish one signed event to many relays independently.
 * The summary resolves as soon as the first relay accepts (so UI status clears immediately),
 * while remaining relays keep retrying in the background without ever flipping status back to pending.
 * Rate-limited relays use their requested retry delay (or a slower backoff) instead of hot-looping.
 */
export class RetryPublisher {
  private relays: string[] = [];
  private relayStates = new Map<string, RetryRelayState>();
  private resultsByRelay = new Map<string, { ok: boolean; message: string }>();
  private accepted = new Set<string>();
  private cancelled = false;
  private settled = false;
  private finished = false;
  private started = false;
  private sentEmitted = false;
  private resolveDone!: (summary: PublishSummary) => void;
  readonly done: Promise<PublishSummary>;
  readonly eventId: string;

  constructor(
    private pool: RelayPool,
    relays: string[],
    private event: Event,
    private opts: { maxAttempts?: number; onStatus?: (state: OutboxState, detail: string, accepted: number, total: number) => void } = {},
  ) {
    for (const raw of relays) {
      const u = normalizeRelayUrl(raw, false);
      if (u && !this.relays.includes(u)) {
        this.relays.push(u);
        this.relayStates.set(u, { attempts: 0, timer: null, done: false, ok: false });
      }
    }
    this.eventId = event.id;
    this.done = new Promise((resolve) => {
      this.resolveDone = resolve;
    });
  }

  start(): void {
    if (this.started || this.cancelled) return;
    this.started = true;
    if (!this.relays.length) {
      this.fail('no relays configured');
      return;
    }
    this.emit('pending', 'sending...');
    for (const relay of this.relays) void this.attempt(relay);
  }

  isFinished(): boolean {
    return this.finished;
  }

  private emit(state: OutboxState, detail: string): void {
    this.opts.onStatus?.(state, detail, this.accepted.size, this.relays.length);
  }

  private settle(summary: PublishSummary): void {
    if (this.settled) return;
    this.settled = true;
    this.resolveDone(summary);
  }

  private isPermanent(message: string): boolean {
    return /^(blocked|invalid|pow|restricted|error:)/i.test(message) && !/timeout|disconnected|auth-required/i.test(message);
  }

  private results(): { relay: string; ok: boolean; message: string }[] {
    return this.relays.map((relay) => {
      const r = this.resultsByRelay.get(relay);
      return { relay, ok: r?.ok ?? false, message: r?.message ?? 'pending' };
    });
  }

  private fail(detail: string): void {
    this.finished = true;
    this.emit('failed', detail);
    this.settle({ ok: false, accepted: 0, total: this.relays.length, detail, results: this.results() });
  }

  private async attempt(relay: string): Promise<void> {
    const state = this.relayStates.get(relay);
    if (!state || state.done || this.cancelled) return;
    state.attempts++;
    let result: { relay: string; ok: boolean; message: string };
    try {
      const results = await this.pool.publish([relay], this.event, DEFAULTS.publishTimeoutMs);
      result = results[0] ?? { relay, ok: false, message: 'publish failed' };
    } catch {
      result = { relay, ok: false, message: 'publish failed' };
    }
    if (this.cancelled || state.done) return;
    this.resultsByRelay.set(relay, { ok: result.ok, message: result.message });
    if (result.ok || /^duplicate:/i.test(result.message)) {
      state.done = true;
      state.ok = true;
      this.accepted.add(relay);
      if (!this.sentEmitted) {
        this.sentEmitted = true;
        const accepted = this.accepted.size;
        const total = this.relays.length;
        const detail = `sent to ${accepted}/${total} relays`;
        // Emit sent once. Background retries of slower relays must never flip the UI back to pending.
        this.emit('sent', detail);
        this.settle({ ok: true, accepted, total, detail, results: this.results() });
      }
      this.checkFinished();
      return;
    }
    const rateMs = rateLimitRetryMs(result.message);
    if ((rateMs === null && this.isPermanent(result.message)) || state.attempts >= (this.opts.maxAttempts ?? 4)) {
      state.done = true;
      this.checkFinished();
      return;
    }
    const delay = rateMs !== null
      ? clamp(rateMs * 2 ** (state.attempts - 1), 1000, 60_000)
      : clamp(700 * 2 ** (state.attempts - 1) + randomInt(300), 500, 10_000);
    if (!this.sentEmitted) {
      this.emit(
        'pending',
        rateMs !== null
          ? `rate limited; retry ${state.attempts} in ${Math.round(delay / 1000)}s`
          : `no relay accepted; retry ${state.attempts} in ${Math.round(delay / 1000)}s`,
      );
    }
    state.timer = window.setTimeout(() => {
      state.timer = null;
      void this.attempt(relay);
    }, delay);
  }

  private checkFinished(): void {
    if (this.cancelled) return;
    for (const relay of this.relays) {
      if (!this.relayStates.get(relay)?.done) return;
    }
    this.finished = true;
    if (this.accepted.size > 0) return;
    const failedRelay = this.relays.find((relay) => {
      const r = this.resultsByRelay.get(relay);
      return !!r && !r.ok;
    });
    const firstFail = failedRelay ? this.resultsByRelay.get(failedRelay) : undefined;
    const host = failedRelay?.replace(/^wss:\/\//, '') ?? '';
    const detail = failedRelay && firstFail
      ? (rateLimitRetryMs(firstFail.message) !== null
        ? `${host}: rate limited; try again shortly`
        : `${host}: ${firstFail.message || 'rejected'}`)
      : 'no relays configured';
    this.fail(detail);
  }

  /** Manual retry: resend the exact same signed event to relays that have not accepted yet. */
  retry(): void {
    if (this.cancelled) return;
    const retries: string[] = [];
    for (const relay of this.relays) {
      if (this.accepted.has(relay)) continue;
      const state = this.relayStates.get(relay)!;
      if (!state.done) continue;
      state.done = false;
      state.attempts = 0;
      state.timer = null;
      retries.push(relay);
    }
    if (!retries.length) return;
    this.finished = false;
    if (!this.sentEmitted) this.emit('pending', 'retrying...');
    for (const relay of retries) void this.attempt(relay);
  }

  cancel(): void {
    if (this.cancelled) return;
    this.cancelled = true;
    this.finished = true;
    for (const state of this.relayStates.values()) {
      if (state.timer !== null) {
        clearTimeout(state.timer);
        state.timer = null;
      }
    }
    const summary: PublishSummary = {
      ok: this.accepted.size > 0,
      accepted: this.accepted.size,
      total: this.relays.length,
      detail: 'cancelled',
      results: this.results(),
    };
    this.settle(summary);
  }
}
