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

/** One-shot query that finishes shortly after the first relay EOSE so dead relays cannot stall profiles. */
function queryWithGrace(
  pool: RelayPool,
  relayUrls: string[],
  filter: Record<string, unknown>,
  timeoutMs: number,
): Promise<{ event: unknown; relay: string }[]> {
  const urls = uniqueRelays(relayUrls);
  if (!urls.length) return Promise.resolve([]);
  return new Promise((resolve) => {
    const events: { event: unknown; relay: string }[] = [];
    let done = false;
    let sub: PoolSub | null = null;
    let graceTimer: number | null = null;
    const finish = () => {
      if (done) return;
      done = true;
      window.clearTimeout(timer);
      if (graceTimer !== null) window.clearTimeout(graceTimer);
      sub?.close();
      resolve(events);
    };
    const timer = window.setTimeout(finish, timeoutMs);
    sub = pool.subscribe(urls, [filter], {
      onevent: (raw, relay) => {
        if (!done) events.push({ event: raw, relay });
      },
      oneose: () => {
        if (graceTimer === null && !done) graceTimer = window.setTimeout(finish, 150);
      },
    });
  });
}

/**
 * Query kind-0 profiles in stages: primary relays, then other already-connected
 * relays (the Home geo collector holds the near relay directory open), then each
 * missing author's NIP-65 relay list. Returns the verified newest profile found per pubkey.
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
  const timeout = opts.timeoutMs ?? 3500;

  const queryMetadata = async (relays: string[], authors: string[], ms: number): Promise<void> => {
    if (!relays.length || !authors.length) return;
    const wantedSet = new Set(authors);
    let raw: { event: unknown }[] = [];
    try {
      raw = await queryWithGrace(pool, relays, { kinds: [KINDS.metadata], authors }, ms);
    } catch {
      return;
    }
    const grouped = new Map<string, { event: unknown }[]>();
    for (const item of raw) {
      const ev = item.event as { kind?: unknown; pubkey?: unknown } | null;
      if (!ev || ev.kind !== KINDS.metadata || typeof ev.pubkey !== 'string' || !wantedSet.has(ev.pubkey)) continue;
      const list = grouped.get(ev.pubkey) ?? [];
      list.push(item);
      grouped.set(ev.pubkey, list);
    }
    for (const pk of authors) {
      const items = grouped.get(pk);
      if (!items) continue;
      const profile = profileFromRawEvents(items, pk);
      if (profile) found.set(pk, profile);
    }
  };

  await queryMetadata(primary, wanted, timeout);
  const missing = wanted.filter((pk) => !found.has(pk));
  if (!missing.length) return found;

  // Fallback: fetch each missing author's NIP-65 relay list, then query their declared write relays.
  let rawLists: { event: unknown }[] = [];
  try {
    rawLists = await queryWithGrace(pool, primary, { kinds: [KINDS.relayList], authors: missing }, 2200);
  } catch {
    rawLists = [];
  }
  const listGroups = new Map<string, { event: unknown }[]>();
  const missingSet = new Set(missing);
  for (const item of rawLists) {
    const ev = item.event as { kind?: unknown; pubkey?: unknown } | null;
    if (!ev || ev.kind !== KINDS.relayList || typeof ev.pubkey !== 'string' || !missingSet.has(ev.pubkey)) continue;
    const list = listGroups.get(ev.pubkey) ?? [];
    list.push(item);
    listGroups.set(ev.pubkey, list);
  }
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
    if (authors.length) await queryMetadata(union, authors, 3000);
    const stillMissing = missing.filter((pk) => !found.has(pk) && declared.has(pk));
    await Promise.all(stillMissing.slice(0, 8).map((pk) => queryMetadata(declared.get(pk)!, [pk], 2200)));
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
