import { getEventHash, verifyEvent, type Event, type UnsignedEvent } from 'nostr-tools/pure';
import { DEFAULTS, KINDS } from '../config';
import type { Profile } from '../types';
import {
  countGraphemes,
  isHttpsUrl,
  isPlausibleRumorTime,
  isProbablyFuture,
  isValidPubkeyHex,
  parsePubkeyInput,
  safeJsonParse,
  stripControlChars,
  utf8Len,
  utf8Bytes,
} from '../utils';

const HEX64 = /^[0-9a-f]{64}$/;
const HEX128 = /^[0-9a-f]{128}$/;
export const GEOHASH_RE = /^[0123456789bcdefghjkmnpqrstuvwxyz]{1,12}$/;

export interface ValidateOptions {
  maxContentChars?: number;
  maxContentBytes?: number;
  checkFuture?: boolean;
  maxTags?: number;
  maxTagLength?: number;
}

export function normalizeGeohash(input: string): string | null {
  const g = input.trim().toLowerCase();
  return GEOHASH_RE.test(g) ? g : null;
}

export function isValidGeohash(input: string): boolean {
  return normalizeGeohash(input) !== null;
}

export function validateEventShape(raw: unknown, opts: ValidateOptions = {}): Event | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== 'string' || !HEX64.test(r.id)) return null;
  if (typeof r.pubkey !== 'string' || !HEX64.test(r.pubkey)) return null;
  if (typeof r.sig !== 'string' || !HEX128.test(r.sig)) return null;
  if (typeof r.kind !== 'number' || !Number.isInteger(r.kind) || r.kind < 0 || r.kind > 65535) return null;
  if (typeof r.created_at !== 'number' || !Number.isInteger(r.created_at) || r.created_at <= 0) return null;
  if (typeof r.content !== 'string') return null;
  if (!Array.isArray(r.tags)) return null;
  const maxTags = opts.maxTags ?? DEFAULTS.maxTags;
  const maxTagLen = opts.maxTagLength ?? DEFAULTS.maxTagLength;
  if (r.tags.length > maxTags) return null;
  const tags: string[][] = [];
  for (const tag of r.tags) {
    if (!Array.isArray(tag) || tag.length > 16) return null;
    const out: string[] = [];
    for (const item of tag) {
      if (typeof item !== 'string' || item.length > maxTagLen) return null;
      out.push(item);
    }
    tags.push(out);
  }
  const maxChars = opts.maxContentChars ?? DEFAULTS.maxPublicContent;
  const maxBytes = opts.maxContentBytes ?? DEFAULTS.maxPublicContentBytes;
  if (r.content.length > maxChars && utf8Len(r.content) > maxBytes) return null;
  if (utf8Len(r.content) > maxBytes) return null;
  if ((opts.checkFuture ?? true) && isProbablyFuture(r.created_at)) return null;
  const event: Event = {
    id: r.id,
    pubkey: r.pubkey,
    created_at: r.created_at,
    kind: r.kind,
    tags,
    content: r.content,
    sig: r.sig,
  };
  try {
    if (!verifyEvent(event)) return null;
  } catch {
    return null;
  }
  return event;
}

export function validateSignedEventForTemplate(
  raw: unknown,
  template: { kind: number; created_at: number; tags: string[][]; content: string },
  pubkey: string,
): Event | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (r.kind !== template.kind || r.created_at !== template.created_at) return null;
  if (r.content !== template.content) return null;
  if (r.pubkey !== pubkey) return null;
  if (!Array.isArray(r.tags)) return null;
  const tags = r.tags;
  if (tags.length !== template.tags.length) return null;
  for (let i = 0; i < tags.length; i++) {
    const a = tags[i];
    const b = template.tags[i]!;
    if (!Array.isArray(a) || a.length !== b.length) return null;
    for (let j = 0; j < a.length; j++) if (a[j] !== b[j]) return null;
  }
  const event = validateEventShape(r, { checkFuture: false, maxContentChars: 200_000, maxContentBytes: 200_000, maxTags: 256, maxTagLength: 10_000 });
  return event && event.pubkey === pubkey ? event : null;
}

export function tagValues(tags: string[][], name: string): string[] {
  const out: string[] = [];
  for (const t of tags) if (t[0] === name && typeof t[1] === 'string') out.push(t[1]);
  return out;
}

export function firstTag(tags: string[][], name: string): string | undefined {
  for (const t of tags) if (t[0] === name && typeof t[1] === 'string') return t[1];
  return undefined;
}

export function geohashesOf(tags: string[][]): string[] {
  const out: string[] = [];
  for (const t of tags) {
    if (t[0] === 'g' && typeof t[1] === 'string') {
      const g = normalizeGeohash(t[1]);
      if (g && !out.includes(g)) out.push(g);
    }
  }
  return out.slice(0, 12);
}

export function extractReplyRef(tags: string[][], target?: string): { eId?: string; rootId?: string } {
  const eTags = tags.filter((t) => t[0] === 'e' && typeof t[1] === 'string' && /^[0-9a-f]{64}$/.test(t[1]));
  if (!eTags.length) return {};
  if (target) {
    const desc = eTags.find((t) => t[1] === target);
    if (desc) return { eId: desc[1] };
  }
  const reply = eTags.find((t) => t[3] === 'reply');
  if (reply) return { eId: reply[1], rootId: eTags.find((t) => t[3] === 'root')?.[1] };
  const root = eTags.find((t) => t[3] === 'root');
  if (root && eTags.length === 1) return { eId: root[1], rootId: root[1] };
  // NIP-10 deprecated positional + NIP-17 unmarked e tags: last e is direct parent.
  return { eId: eTags[eTags.length - 1]![1], rootId: eTags[0]?.[1] };
}

export function extractMentionPubkeys(content: string, tags: string[][]): string[] {
  const out: string[] = [];
  const re = /nostr:(npub1[023456789acdefghjklmnpqrstuvwxyz]+|nprofile1[023456789acdefghjklmnpqrstuvwxyz]+)/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(content))) {
    const pk = parsePubkeyInput(m[1]!);
    if (pk && !out.includes(pk)) out.push(pk);
  }
  for (const p of tagValues(tags, 'p')) if (isValidPubkeyHex(p) && !out.includes(p)) out.push(p);
  return out;
}

export function validateReactionContent(content: string): string | null {
  if (typeof content !== 'string') return null;
  const trimmed = content.trim();
  if (!trimmed) return null;
  if (utf8Len(trimmed) > DEFAULTS.maxReactionBytes) return null;
  if (countGraphemes(trimmed) > DEFAULTS.maxReactionCodepoints) return null;
  // Reject control chars, bidi overrides, HTML-ish or whitespace runs; allow emoji/short text.
  if (stripControlChars(trimmed, false) !== trimmed) return null;
  if (/[\u202a-\u202e\u2066-\u2069]/.test(trimmed)) return null;
  if (trimmed.length === 0) return null;
  return trimmed;
}

export function normalizeIncomingReactionContent(content: string): string | null {
  if (content === '' || content === '+') return '👍';
  if (content === '-') return '👎';
  const valid = validateReactionContent(content);
  if (!valid) return null;
  return valid;
}

export function extractImeta(tags: string[][]): Map<string, { m?: string; alt?: string; dim?: string; fallback: string[] }> {
  const map = new Map<string, { m?: string; alt?: string; dim?: string; fallback: string[] }>();
  for (const tag of tags) {
    if (tag[0] !== 'imeta' || tag.length < 3) continue;
    let url: string | undefined;
    let m: string | undefined;
    let alt: string | undefined;
    let dim: string | undefined;
    const fallback: string[] = [];
    for (let i = 1; i < tag.length; i++) {
      const entry = tag[i]!;
      const sp = entry.indexOf(' ');
      if (sp <= 0) continue;
      const key = entry.slice(0, sp);
      const val = entry.slice(sp + 1).trim();
      if (!val) continue;
      if (key === 'url') url = val;
      else if (key === 'm') m = val.slice(0, 100).toLowerCase();
      else if (key === 'alt') alt = stripControlChars(val, true).slice(0, 300);
      else if (key === 'dim') dim = val.slice(0, 32);
      else if (key === 'fallback' && fallback.length < 3) fallback.push(val);
    }
    if (url && url.length <= 2000 && isHttpsUrl(url) && !map.has(url)) map.set(url, { m, alt, dim, fallback: fallback.filter((u) => isHttpsUrl(u)) });
  }
  return map;
}

export function parseProfileEvent(event: Event): Profile | null {
  if (event.kind !== KINDS.metadata) return null;
  if (utf8Len(event.content) > DEFAULTS.maxProfileBytes) return null;
  const raw = safeJsonParse(event.content);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const str = (k: string, max: number): string | undefined => {
    const v = obj[k];
    if (typeof v !== 'string') return undefined;
    const clean = stripControlChars(v, k === 'about').trim().slice(0, max);
    return clean || undefined;
  };
  const picture = str('picture', 1000);
  const banner = str('banner', 1000);
  const website = str('website', 500);
  const profile: Profile = {
    pubkey: event.pubkey,
    eventId: event.id,
    created_at: event.created_at,
    raw: obj,
    tags: event.tags,
    fetchedAt: Date.now(),
  };
  const name = str('name', 64);
  const display = str('display_name', 64);
  const about = str('about', 2000);
  const nip05 = str('nip05', 200);
  const lud16 = str('lud16', 200);
  const lud06 = str('lud06', 1000);
  if (name) profile.name = name;
  if (display) profile.display_name = display;
  if (about) profile.about = about;
  if (picture && isHttpsUrl(picture)) profile.picture = picture;
  if (banner && isHttpsUrl(banner)) profile.banner = banner;
  if (nip05) profile.nip05 = nip05;
  if (website && isHttpsUrl(website)) profile.website = website;
  if (lud16) profile.lud16 = lud16;
  if (lud06) profile.lud06 = lud06;
  return profile;
}

export function pickNewestMetadata(events: Event[]): Event | null {
  let best: Event | null = null;
  for (const e of events) {
    if (e.kind !== KINDS.metadata) continue;
    if (!best || e.created_at > best.created_at || (e.created_at === best.created_at && e.id < best.id)) best = e;
  }
  return best;
}

/** Validate unsigned kind-14 rumor from NIP-59 after decryption. */
export function validateRumorObject(raw: unknown): { rumor: UnsignedEvent & { id: string }; tags: string[][] } | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.pubkey !== 'string' || !HEX64.test(r.pubkey)) return null;
  if (typeof r.created_at !== 'number' || !Number.isInteger(r.created_at)) return null;
  if (typeof r.kind !== 'number' || !Number.isInteger(r.kind)) return null;
  if (typeof r.content !== 'string') return null;
  if (r.sig !== undefined && r.sig !== null) return null; // rumors are unsigned
  if (!Array.isArray(r.tags) || r.tags.length > DEFAULTS.maxTags) return null;
  const tags: string[][] = [];
  for (const tag of r.tags) {
    if (!Array.isArray(tag) || tag.length > 16) return null;
    const out: string[] = [];
    for (const item of tag) {
      if (typeof item !== 'string' || item.length > DEFAULTS.maxTagLength) return null;
      out.push(item);
    }
    tags.push(out);
  }
  const unsigned: UnsignedEvent = {
    pubkey: r.pubkey,
    created_at: r.created_at,
    kind: r.kind,
    tags,
    content: r.content,
  };
  let computed: string;
  try {
    computed = getEventHash(unsigned);
  } catch {
    return null;
  }
  // Some standard clients omit the optional rumor id; validate it only when present.
  if (r.id !== undefined && r.id !== null && r.id !== '' && r.id !== computed) return null;
  return { rumor: { ...unsigned, id: computed }, tags };
}

export function utf8ByteLength(s: string): number {
  return utf8Bytes(s).length;
}

export { isPlausibleRumorTime };
