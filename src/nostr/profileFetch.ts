import type { Profile } from '../types';
import { DEFAULTS, KINDS } from '../config';
import { normalizeRelayUrl } from '../utils';
import type { PoolSub, RelayPool } from './relayPool';
import { parseProfileEvent, validateEventShape } from './validate';

/** Verify and pick the newest valid kind-0 profile from relay query results. */
export function profileFromRawEvents(rawEvents: { event: unknown }[], pubkey: string): Profile | null {
  // Deduplicate relay copies by id and try only the newest few before doing
  // expensive Schnorr verification; a burst from 20+ relays must not block the UI.
  const seen = new Set<string>();
  const candidates: Record<string, unknown>[] = [];
  for (const item of rawEvents) {
    const r = item.event as Record<string, unknown> | null;
    if (!r || typeof r !== 'object') continue;
    if (r.kind !== KINDS.metadata || r.pubkey !== pubkey) continue;
    if (typeof r.id !== 'string' || !/^[0-9a-f]{64}$/.test(r.id) || seen.has(r.id)) continue;
    seen.add(r.id);
    candidates.push(r);
  }
  candidates.sort((a, b) => (Number(b.created_at) || 0) - (Number(a.created_at) || 0) || String(b.id).localeCompare(String(a.id)));
  for (const cand of candidates.slice(0, 8)) {
    const ev = validateEventShape(cand, { maxContentChars: DEFAULTS.maxProfileBytes, maxContentBytes: DEFAULTS.maxProfileBytes, checkFuture: false });
    if (ev && ev.kind === KINDS.metadata && ev.pubkey === pubkey) return parseProfileEvent(ev);
  }
  return null;
}

function uniqueRelays(urls: string[]): string[] {
  const out: string[] = [];
  for (const raw of urls) {
    const u = normalizeRelayUrl(raw, false);
    if (u && !out.includes(u)) out.push(u);
  }
  return out;
}

function pickRelayListRelays(rawEvents: { event: unknown }[], pubkey: string): string[] {
  const seen = new Set<string>();
  const events: { created_at: number; id: string; tags: string[][] }[] = [];
  for (const item of rawEvents) {
    const r = item.event as Record<string, unknown> | null;
    if (!r || typeof r !== 'object' || r.kind !== KINDS.relayList || r.pubkey !== pubkey) continue;
    if (typeof r.id !== 'string' || !/^[0-9a-f]{64}$/.test(r.id) || seen.has(r.id)) continue;
    seen.add(r.id);
    const ev = validateEventShape(r, { maxContentChars: 2048, maxContentBytes: 2048, checkFuture: false });
    if (!ev || ev.kind !== KINDS.relayList || ev.pubkey !== pubkey) continue;
    events.push({ created_at: ev.created_at, id: ev.id, tags: ev.tags });
  }
  events.sort((a, b) => b.created_at - a.created_at || a.id.localeCompare(b.id));
  const newest = events[0];
  if (!newest) return [];
  const write: string[] = [];
  const read: string[] = [];
  for (const t of newest.tags) {
    if (t[0] !== 'r' || typeof t[1] !== 'string') continue;
    const u = normalizeRelayUrl(t[1], false);
    if (!u) continue;
    const marker = t[2];
    if (marker === 'read') {
      if (!read.includes(u) && read.length < 8) read.push(u);
    } else if (!write.includes(u) && write.length < 8) {
      write.push(u);
    }
  }
  return write.length ? write : read;
}

export interface ProfileFetchOptions {
  /** Relays to ask first: built-ins, active channel relays and DM inbox relays. */
  primaryRelays: string[];
  /** Longer timeout for the primary pass. */
  timeoutMs?: number;
}

/**
 * Subscribe once and keep collecting until `done()` is true, every relay has sent EOSE,
 * or the timeout expires. Finishing on found profiles avoids waiting for dead relays,
 * while a fast empty relay can no longer cut off a slower relay that actually has data.
 */
function queryUntil(
  pool: RelayPool,
  relayUrls: string[],
  filter: Record<string, unknown>,
  timeoutMs: number,
  onEvent: (raw: unknown, relay: string) => void,
  done: () => boolean,
): Promise<void> {
  const urls = uniqueRelays(relayUrls);
  if (!urls.length || done()) return Promise.resolve();
  return new Promise((resolve) => {
    let finished = false;
    let eose = 0;
    let sub: PoolSub | null = null;
    const finish = () => {
      if (finished) return;
      finished = true;
      window.clearTimeout(timer);
      sub?.close();
      resolve();
    };
    const timer = window.setTimeout(finish, timeoutMs);
    sub = pool.subscribe(urls, [filter], {
      onevent: (raw, relay) => {
        if (finished) return;
        onEvent(raw, relay);
        if (done()) finish();
      },
      oneose: () => {
        eose++;
        if (eose >= urls.length || done()) finish();
      },
    });
  });
}

/**
 * Query kind-0 profiles in stages: primary relays (built-ins, channel, inbox and
 * already-connected relays), then each missing author's NIP-65 relay list and
 * declared write/read relays. Finishes early only when every requested author was
 * resolved (or all relays EOSE / timeout), never just because a fast relay was empty.
 */
export async function fetchProfilesForPubkeys(
  pool: RelayPool,
  pubkeys: string[],
  opts: ProfileFetchOptions,
): Promise<Map<string, Profile>> {
  const wanted = [...new Set(pubkeys.map((pk) => pk.toLowerCase()).filter((pk) => /^[0-9a-f]{64}$/.test(pk)))];
  const found = new Map<string, Profile>();
  if (!wanted.length) return found;
  // Built-ins + channel/inbox relays + already-connected geo/DM relays in one pass.
  const primary = uniqueRelays([...opts.primaryRelays, ...pool.connectedUrls()]);
  const timeout = opts.timeoutMs ?? 3000;

  const queryMetadata = async (relays: string[], authors: string[], ms: number): Promise<void> => {
    if (!relays.length || !authors.length) return;
    const wantedSet = new Set(authors);
    const grouped = new Map<string, { event: unknown }[]>();
    const seenIds = new Set<string>();
    await queryUntil(
      pool,
      relays,
      { kinds: [KINDS.metadata], authors },
      ms,
      (raw) => {
        const ev = raw as Record<string, unknown> | null;
        if (!ev || typeof ev !== 'object' || ev.kind !== KINDS.metadata || typeof ev.pubkey !== 'string' || !wantedSet.has(ev.pubkey)) return;
        const id = typeof ev.id === 'string' ? ev.id : '';
        if (id) {
          if (seenIds.has(id)) return;
          seenIds.add(id);
        }
        const pk = ev.pubkey;
        const existing = found.get(pk);
        if (existing && existing.created_at >= (Number(ev.created_at) || 0)) return;
        const items = grouped.get(pk) ?? [];
        items.push({ event: raw });
        grouped.set(pk, items);
        const profile = profileFromRawEvents(items, pk);
        if (profile) found.set(pk, profile);
      },
      () => authors.every((pk) => found.has(pk)),
    );
  };

  await queryMetadata(primary, wanted, timeout);
  const missing = wanted.filter((pk) => !found.has(pk));
  if (!missing.length) return found;

  // Fallback: fetch each missing author's NIP-65 relay list, then query their declared write relays.
  const listGroups = new Map<string, { event: unknown }[]>();
  const missingSet = new Set(missing);
  const seenListIds = new Set<string>();
  await queryUntil(
    pool,
    primary,
    { kinds: [KINDS.relayList], authors: missing },
    2000,
    (raw) => {
      const ev = raw as Record<string, unknown> | null;
      if (!ev || typeof ev !== 'object' || ev.kind !== KINDS.relayList || typeof ev.pubkey !== 'string' || !missingSet.has(ev.pubkey)) return;
      const id = typeof ev.id === 'string' ? ev.id : '';
      if (id) {
        if (seenListIds.has(id)) return;
        seenListIds.add(id);
      }
      const items = listGroups.get(ev.pubkey) ?? [];
      items.push({ event: raw });
      listGroups.set(ev.pubkey, items);
    },
    () => missing.every((pk) => listGroups.has(pk)),
  );
  const byRelay = new Map<string, string[]>();
  const declared = new Map<string, string[]>();
  for (const pk of missing) {
    const items = listGroups.get(pk);
    if (!items) continue;
    const relays = pickRelayListRelays(items, pk);
    if (!relays.length) continue;
    declared.set(pk, relays);
    for (const relay of relays) {
      const authors = byRelay.get(relay) ?? [];
      if (!authors.includes(pk)) authors.push(pk);
      byRelay.set(relay, authors);
    }
  }
  if (byRelay.size) {
    const union = [...byRelay.keys()].slice(0, 64);
    const authors = [...new Set(union.flatMap((r) => byRelay.get(r) ?? []))].filter((pk) => !found.has(pk));
    if (authors.length) await queryMetadata(union, authors, 2600);
    const stillMissing = missing.filter((pk) => !found.has(pk) && declared.has(pk));
    await Promise.all(stillMissing.slice(0, 8).map((pk) => queryMetadata(declared.get(pk)!, [pk], 2000)));
  }
  return found;
}

export interface BlockedProfileContext {
  blocked: Set<string>;
  profiles: Map<string, Profile>;
  requests: Set<string>;
  missing: Map<string, number>;
  relays: () => string[];
  isAlive: () => boolean;
  onProfile: (profile: Profile) => boolean;
}

/** Fetch missing blocked-user profiles in batches and apply results when the session is current. */
export async function refreshBlockedProfiles(
  pool: RelayPool,
  ctx: BlockedProfileContext,
  force: boolean,
): Promise<{ changed: boolean; fetched: boolean }> {
  const now = Date.now();
  const missing = [...ctx.blocked].filter(
    (pk) =>
      !ctx.profiles.has(pk) &&
      !ctx.requests.has(pk) &&
      (force || !ctx.missing.has(pk) || now - ctx.missing.get(pk)! >= 20_000),
  );
  if (!missing.length) return { changed: false, fetched: false };
  let changed = false;
  for (let i = 0; i < missing.length; i += DEFAULTS.profileBatch) {
    if (!ctx.isAlive()) return { changed, fetched: true };
    const batch = missing.slice(i, i + DEFAULTS.profileBatch);
    for (const pk of batch) ctx.requests.add(pk);
    let found = new Map<string, Profile>();
    try {
      found = await fetchProfilesForPubkeys(pool, batch, { primaryRelays: ctx.relays() });
    } catch {
      found = new Map();
    }
    if (!ctx.isAlive()) return { changed, fetched: true };
    for (const pk of batch) {
      ctx.requests.delete(pk);
      if (!ctx.blocked.has(pk)) continue;
      const profile = found.get(pk);
      if (profile) {
        if (ctx.onProfile(profile)) changed = true;
        ctx.missing.delete(pk);
      } else {
        ctx.missing.set(pk, Date.now());
      }
    }
  }
  return { changed, fetched: true };
}
