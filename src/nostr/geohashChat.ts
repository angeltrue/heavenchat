import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { getPublicKey, type Event, type EventTemplate } from 'nostr-tools/pure';
import { DEFAULTS, KINDS } from '../config';
import { passesPowThreshold } from './powCore';
import { validateEventShape, validateReactionContent } from './validate';
import { countGraphemes, stripControlChars, utf8Bytes, utf8Len } from '../utils';

/**
 * Geohash-channel chat protocol (kind 20000 ephemeral messages,
 * kind 20001 presence heartbeats):
 *  - deriveGeohashIdentity() implements HMAC-SHA256(seed, geohash || uint32be(i));
 *    heaven uses one constant derivation label so the generated chat key is consistent
 *    across geohash channels (GEO_CHAT_IDENTITY_LABEL), an explicit brief override
 *  - outgoing tags: ["g", geohash], optional ["n", nickname], ["ms", <epoch ms>], ["client", "heaven"];
 *    outbound ["t", "teleport"] is intentionally omitted (incoming teleport tags parse)
 *  - relays: near vetted/upstream geo relays accepted by NYM and glub (see geoRelays.ts)
 *  - display names are `<nickname>#<last 4 hex of signing pubkey>` or `anon#<last4>`
 *  - helpers below persist public geohash chat messages locally
 */

export const MAX_GEO_CHAT_CHARS = 16_000;
export const MAX_NICKNAME_BYTES = 255;
export const GEO_CHAT_RETENTION_SECS = 3 * 24 * 60 * 60;
export const GEO_CHAT_STORAGE_KEY = 'heaven:geochat:v1';
/** Constant derivation label so the generated chat key is identical across geohash channels. */
export const GEO_CHAT_IDENTITY_LABEL = 'heaven-geochat-v1';
export const GEO_CHAT_HISTORY_MAX_PER_CHANNEL = 500;
/** Public geohash chat events need at least 16 committed PoW bits for NYM's first-message filter. */
export const GEOHASH_CHAT_MIN_POW = 16;

export interface GeohashIdentity {
  secretKey: Uint8Array;
  pubkey: string;
}

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

/**
 * Deterministic, unlinkable per-geohash identity, byte-for-byte compatible with
 * the deterministic HMAC identity derivation.
 */
export function deriveGeohashIdentity(seed: Uint8Array, rawGeohash: string): GeohashIdentity {
  if (seed.length !== 32) throw new Error('Invalid derivation seed');
  const geohash = rawGeohash.trim().toLowerCase();
  if (!geohash) throw new Error('Invalid geohash');
  const msg = utf8Bytes(geohash);
  for (let i = 0; i < 10; i++) {
    const input = new Uint8Array(msg.length + 4);
    input.set(msg, 0);
    new DataView(input.buffer).setUint32(msg.length, i, false);
    const candidate = hmac(sha256, seed, input);
    try {
      const pubkey = getPublicKey(candidate);
      return { secretKey: candidate, pubkey };
    } catch {
      // Not a valid secp256k1 scalar; try the next iteration.
    }
  }
  const fallback = sha256(concatBytes(seed, msg));
  return { secretKey: fallback, pubkey: getPublicKey(fallback) };
}

/** NFC-normalised, control/bidi-free nickname bounded to 255 UTF-8 bytes. */
export function normalizeNickname(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const s = stripControlChars(raw.normalize('NFC'), true).replace(/\s+/g, ' ').trim();
  if (!s) return '';
  if (utf8Len(s) <= MAX_NICKNAME_BYTES) return s;
  let out = '';
  let bytes = 0;
  for (const ch of s) {
    const n = utf8Len(ch);
    if (bytes + n > MAX_NICKNAME_BYTES) break;
    out += ch;
    bytes += n;
  }
  return out.trim();
}

/** Geohash display name: nickname (or "anon") plus # + last 4 hex of pubkey. */
export function geohashDisplayName(nickname: string | undefined | null, pubkeyHex: string): string {
  const suffix = pubkeyHex.slice(-4).toLowerCase();
  const nick = normalizeNickname(nickname ?? '');
  return `${nick || 'anon'}#${suffix}`;
}

export function buildGeohashChatTemplate(opts: {
  content: string;
  geohash: string;
  nickname: string;
  createdAt?: number;
  /** Millisecond ordering stamp carried as `ms`; defaults to createdAt*1000 or now. */
  createdAtMs?: number;
  extraTags?: string[][];
}): EventTemplate {
  const geohash = opts.geohash.trim().toLowerCase();
  const nick = normalizeNickname(opts.nickname);
  const nowMs = Date.now();
  const createdAt = opts.createdAt ?? Math.floor(nowMs / 1000);
  const rawMs = opts.createdAtMs ?? (opts.createdAt !== undefined ? opts.createdAt * 1000 : nowMs);
  const ms = Number.isFinite(rawMs) && rawMs >= 1 ? Math.floor(rawMs) : Math.max(1, nowMs);
  const tags: string[][] = [['g', geohash]];
  if (nick) tags.push(['n', nick]);
  tags.push(['ms', String(ms)]);
  tags.push(['client', 'heaven']);
  if (opts.extraTags?.length) tags.push(...opts.extraTags);
  return {
    kind: KINDS.ephemeral,
    created_at: createdAt,
    tags,
    content: opts.content,
  };
}

export interface StoredChatMessage {
  id: string;
  pubkey: string;
  created_at: number;
  content: string;
  nickname?: string;
  /** Media metadata (`imeta` tags) retained so previews survive reloads. */
  tags?: string[][];
}

function storedImetaTags(raw: unknown): string[][] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: string[][] = [];
  let budget = 2048;
  for (const t of raw) {
    if (!Array.isArray(t) || t[0] !== 'imeta' || t.length < 3 || out.length >= 4) continue;
    const tag = ['imeta'];
    for (const item of t.slice(1)) {
      if (tag.length >= 12) break;
      if (typeof item !== 'string' || item.length > 1000 || item.length + 1 > budget) continue;
      if (!/^(url|m|alt|dim|fallback) /.test(item)) continue;
      tag.push(item);
      budget -= item.length + 1;
    }
    if (tag.length >= 2) out.push(tag);
  }
  return out.length ? out : undefined;
}

/** Validate, age-prune (3 days) and cap persisted geohash chat history. */
export function pruneStoredChatMessages(raw: unknown, nowSec: number, max = GEO_CHAT_HISTORY_MAX_PER_CHANNEL): StoredChatMessage[] {
  if (!Array.isArray(raw)) return [];
  const cutoff = nowSec - GEO_CHAT_RETENTION_SECS;
  const out: StoredChatMessage[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    if (typeof r.id !== 'string' || !/^[0-9a-f]{64}$/.test(r.id) || seen.has(r.id)) continue;
    if (typeof r.pubkey !== 'string' || !/^[0-9a-f]{64}$/.test(r.pubkey)) continue;
    if (typeof r.created_at !== 'number' || !Number.isFinite(r.created_at) || r.created_at < cutoff) continue;
    if (typeof r.content !== 'string' || !r.content.trim() || r.content.length > MAX_GEO_CHAT_CHARS) continue;
    seen.add(r.id);
    const nick = normalizeNickname(r.nickname);
    const tags = storedImetaTags(r.tags);
    out.push({ id: r.id, pubkey: r.pubkey, created_at: Math.floor(r.created_at), content: r.content, ...(nick ? { nickname: nick } : {}), ...(tags ? { tags } : {}) });
  }
  out.sort((a, b) => a.created_at - b.created_at || a.id.localeCompare(b.id));
  return out.slice(-Math.max(1, max));
}

export function formatLastActive(lastSeenSec: number, nowSec: number): string {
  const delta = Math.max(0, Math.floor(nowSec - lastSeenSec));
  if (delta <= 60) return 'active now';
  if (delta < 3600) return `active ${Math.floor(delta / 60)}m ago`;
  if (delta < 86400) return `active ${Math.floor(delta / 3600)}h ago`;
  return `active ${Math.floor(delta / 86400)}d ago`;
}

export interface ParsedReactionControl {
  target: string;
  emoji: string;
}

/** Parse compact geohash-chat reaction controls: standalone `[react:<id8>:<emoji>]` messages. */
export function parseReactionControl(content: string): ParsedReactionControl | null {
  const m = /^\s*\[react:([^:\]\s@]{1,16}):([^\]\s@]{1,32})\]\s*$/u.exec(content);
  if (!m) return null;
  const emoji = validateReactionContent(m[2]);
  if (!emoji || countGraphemes(emoji) > 4) return null;
  return { target: m[1].toLowerCase(), emoji };
}

export function hasTeleportTag(tags: string[][]): boolean {
  return tags.some((t) => t.length >= 2 && t[0]?.toLowerCase() === 't' && t[1]?.toLowerCase() === 'teleport');
}

export function nicknameFromTags(tags: string[][]): string | undefined {
  const tag = tags.find((t) => t.length >= 2 && t[0]?.toLowerCase() === 'n');
  const nick = normalizeNickname(tag?.[1]);
  return nick || undefined;
}

export function geohashTagsOf(tags: string[][]): string[] {
  const out: string[] = [];
  for (const t of tags) {
    if (t.length >= 2 && t[0] === 'g' && typeof t[1] === 'string') {
      const g = t[1].trim().toLowerCase();
      if (/^[0123456789bcdefghjkmnpqrstuvwxyz]{1,12}$/.test(g) && !out.includes(g)) out.push(g);
    }
  }
  return out;
}

export interface ParsedGeohashChatEvent {
  kind: 'message' | 'presence';
  id: string;
  pubkey: string;
  created_at: number;
  content: string;
  nickname?: string;
  teleported: boolean;
  raw: Event;
}

export interface ParseGeohashChatOptions {
  geohash: string;
  publicMinBits: number;
  blocked?: Set<string>;
}

/**
 * Validate an inbound kind-20000/20001 event for a geohash channel.
 * Returns null for anything that does not belong to the channel, is blocked,
 * fails the optional incoming PoW filter, or fails signature validation.
 */
export function parseGeohashChatEvent(raw: unknown, opts: ParseGeohashChatOptions): ParsedGeohashChatEvent | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const kind = r.kind;
  if (kind !== KINDS.ephemeral && kind !== KINDS.geohashPresence) return null;
  if (typeof r.id !== 'string' || !/^[0-9a-f]{64}$/.test(r.id)) return null;
  if (typeof r.pubkey !== 'string' || !/^[0-9a-f]{64}$/.test(r.pubkey)) return null;
  if (opts.blocked?.has(r.pubkey.toLowerCase())) return null;
  if (!Array.isArray(r.tags) || !r.tags.every((t) => Array.isArray(t) && t.every((v) => typeof v === 'string'))) return null;
  const tags = r.tags as string[][];
  const geohash = opts.geohash.toLowerCase();
  if (!tags.some((t) => t.length >= 2 && t[0] === 'g' && typeof t[1] === 'string' && t[1].toLowerCase() === geohash)) return null;
  if (opts.publicMinBits > 0 && !passesPowThreshold({ id: r.id, tags }, opts.publicMinBits)) return null;
  if (kind === KINDS.geohashPresence) {
    // Presence heartbeats must have empty content and NO nickname tag.
    if (typeof r.content === 'string' && r.content.trim() !== '') return null;
  }
  const ev = validateEventShape(raw, {
    maxContentChars: MAX_GEO_CHAT_CHARS,
    maxContentBytes: MAX_GEO_CHAT_CHARS * 4,
    maxTags: 64,
    maxTagLength: 2048,
    checkFuture: false,
  });
  if (!ev || ev.kind !== kind) return null;
  if (kind === KINDS.geohashPresence) {
    return {
      kind: 'presence',
      id: ev.id,
      pubkey: ev.pubkey,
      created_at: ev.created_at,
      content: '',
      teleported: false,
      raw: ev,
    };
  }
  const content = ev.content;
  if (!content.trim()) return null;
  if (Array.from(content).length > MAX_GEO_CHAT_CHARS) return null;
  const nickname = nicknameFromTags(ev.tags);
  return {
    kind: 'message',
    id: ev.id,
    pubkey: ev.pubkey,
    created_at: ev.created_at,
    content,
    nickname,
    teleported: hasTeleportTag(ev.tags),
    raw: ev,
  };
}

export const GEO_CHAT_DEFAULTS = {
  relayCount: DEFAULTS.geoRelayCount,
  lookbackSecs: DEFAULTS.geoLookbackSecs,
  limit: DEFAULTS.geoLimit,
} as const;
