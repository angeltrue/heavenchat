import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, hexToBytes as nobleHexToBytes } from '@noble/hashes/utils.js';
import type { Event } from 'nostr-tools/pure';
import * as nip19 from 'nostr-tools/nip19';
import { DEFAULTS, LEGACY_THEME_IDS, STORAGE_KEYS, THEMES, USER_COLOR_COUNT } from './config';
import type { Settings, ThemeId } from './types';

export const nowSec = (): number => Math.floor(Date.now() / 1000);

export function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, n));
}

/** Display/sort time: never let a future timestamp pin a message to the top forever. */
export function displayTime(createdAt: number): number {
  return Math.min(createdAt, nowSec() + 300);
}

export function isPlausibleRumorTime(createdAt: number): boolean {
  return Number.isInteger(createdAt) && createdAt > 0 && createdAt <= nowSec() + 900;
}

export function isProbablyFuture(createdAt: number): boolean {
  return createdAt > nowSec() + 900;
}

export function utf8Len(s: string): number {
  return new TextEncoder().encode(s).length;
}

export function utf8Bytes(s: string): Uint8Array {
  return new TextEncoder().encode(s);
}

export function decodeUtf8(b: Uint8Array): string {
  return new TextDecoder('utf-8', { fatal: true }).decode(b);
}

export function hexToUint8(hex: string): Uint8Array {
  return nobleHexToBytes(hex);
}

export function uint8ToHex(bytes: Uint8Array): string {
  return bytesToHex(bytes);
}

export function bytesToBase64Url(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function base64UrlToBytes(s: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) return null;
  try {
    const pad = s.length % 4 === 0 ? '' : '='.repeat(4 - (s.length % 4));
    const b64 = s.replace(/-/g, '+').replace(/_/g, '/') + pad;
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

export function bytesToBase64(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

export function base64ToBytes(s: string): Uint8Array | null {
  try {
    const bin = atob(s);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

export function sha256Hex(bytes: Uint8Array): string {
  return bytesToHex(sha256(bytes));
}

export function shaLegacy(data: Uint8Array): Uint8Array {
  // Separate name used in tests that assert legacy hash vectors.
  return sha256(data);
}

export function randomBytes(n: number): Uint8Array {
  const b = new Uint8Array(n);
  crypto.getRandomValues(b);
  return b;
}

/** Uniform random integer in [0, maxExclusive) from CSPRNG, rejecting modulo bias. */
export function randomInt(maxExclusive: number): number {
  if (maxExclusive <= 1) return 0;
  const limit = Math.floor(0x1_0000_0000 / maxExclusive) * maxExclusive;
  const buf = new Uint32Array(1);
  for (;;) {
    crypto.getRandomValues(buf);
    if (buf[0]! < limit) return buf[0]! % maxExclusive;
  }
}

/** Default throwaway handle for a fresh random identity: "angel" followed by 4 random digits. */
export function generateAngelName(): string {
  return `angel${String(randomInt(10_000)).padStart(4, '0')}`;
}

/** NIP-59 randomized timestamp in the recent past. */
export function randomPastTimestamp(maxSeconds = 2 * 86_400): number {
  return nowSec() - randomInt(maxSeconds + 1);
}

export function isValidRelayUrl(input: string, allowLocalWs = false): boolean {
  const s = input.trim();
  if (!s || s.length > 300) return false;
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return false;
  }
  if (u.username || u.password || u.hash) return false;
  if (u.protocol === 'wss:') return true;
  if (u.protocol === 'ws:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1') && allowLocalWs) return true;
  return false;
}

export function normalizeRelayUrl(input: string, allowLocalWs = false): string | null {
  const s = input.trim();
  if (!isValidRelayUrl(s, allowLocalWs)) return null;
  try {
    const u = new URL(s);
    u.hash = '';
    let out = u.toString();
    if (out.endsWith('/')) out = out.slice(0, -1);
    return out;
  } catch {
    return null;
  }
}

export function isHttpsUrl(input: string, allowLocalWs = false): boolean {
  const s = input.trim();
  if (!s || s.length > 2000) return false;
  try {
    const u = new URL(s);
    if (u.username || u.password) return false;
    if (u.protocol === 'https:') return true;
    return allowLocalWs && u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1');
  } catch {
    return false;
  }
}

export function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return 'unknown host';
  }
}

/** Strip C0/C1 control chars and bidi overrides for display. Keeps newlines/tabs optionally. */
export function stripControlChars(input: string, keepWhitespace = false): string {
  let out = '';
  for (const ch of input) {
    const cp = ch.codePointAt(0)!;
    const bidi = cp >= 0x202a && cp <= 0x202e || cp >= 0x2066 && cp <= 0x2069 || cp === 0x200e || cp === 0x200f || cp === 0x061c;
    if (bidi) continue;
    if (keepWhitespace && (cp === 0x0a || cp === 0x09)) {
      out += cp === 0x09 ? ' ' : '\n';
      continue;
    }
    if (cp < 0x20 || cp === 0x7f || (cp >= 0x80 && cp <= 0x9f)) continue;
    out += ch;
  }
  return out;
}

export function normalizeForFilter(input: string): string {
  return stripControlChars(input.normalize('NFKC').toLowerCase(), false).replace(/[\u200b-\u200f\u2060\ufeff\u00ad]/g, '');
}

export function firstLine(input: string, max = 80): string {
  const s = input.replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, Math.max(0, max - 3))}...` : s;
}

export function truncateMiddle(s: string, head = 10, tail = 6): string {
  if (s.length <= head + tail + 1) return s;
  return `${s.slice(0, head)}...${s.slice(-tail)}`;
}

export function shortNpub(npub: string): string {
  return truncateMiddle(npub, 10, 6);
}

export function pubkeyToNpub(pubkey: string): string {
  try {
    return nip19.npubEncode(pubkey);
  } catch {
    return pubkey;
  }
}

export function npubToHex(input: string): string | null {
  const s = input.trim();
  if (/^[0-9a-fA-F]{64}$/.test(s)) return s.toLowerCase();
  try {
    const d = nip19.decode(s);
    if (d.type === 'npub') return d.data as string;
    if (d.type === 'nprofile') return (d.data as { pubkey: string }).pubkey;
  } catch {
    return null;
  }
  return null;
}

export function isValidPubkeyHex(s: string): boolean {
  return /^[0-9a-f]{64}$/.test(s);
}

export type NoteTarget =
  | { kind: 'pubkey'; pubkey: string }
  | { kind: 'nprofile'; pubkey: string; relays?: string[] }
  | { kind: 'npub'; pubkey: string };

/** Parse npub/nprofile/hex only. Deliberately does not resolve display names. */
export function parsePubkeyInput(input: string): string | null {
  const s = input.trim();
  if (!s) return null;
  if (/^[0-9a-fA-F]{64}$/.test(s)) return s.toLowerCase();
  try {
    const d = nip19.decode(s);
    if (d.type === 'npub') return d.data as string;
    if (d.type === 'nprofile') return (d.data as { pubkey: string }).pubkey;
  } catch {
    return null;
  }
  return null;
}

export function formatClock(createdAt: number): string {
  const d = new Date(createdAt * 1000);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** Row timestamp: HH:MM for today, full local date + HH:MM for older messages. */
export function formatStamp(createdAt: number, now = nowSec()): string {
  const clock = formatClock(createdAt);
  return dayKey(createdAt) === dayKey(now) ? clock : `${dayKey(createdAt)} ${clock}`;
}

let fullTimeFmt: Intl.DateTimeFormat | null = null;
export function formatFullTime(createdAt: number): string {
  try {
    fullTimeFmt ??= new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'medium' });
    return fullTimeFmt.format(new Date(createdAt * 1000));
  } catch {
    return new Date(createdAt * 1000).toISOString();
  }
}

export function dayKey(createdAt: number): string {
  const d = new Date(createdAt * 1000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

let dayFmt: Intl.DateTimeFormat | null = null;
export function dayLabel(createdAt: number): string {
  try {
    dayFmt ??= new Intl.DateTimeFormat(undefined, { weekday: 'short', year: 'numeric', month: 'short', day: 'numeric' });
    return dayFmt.format(new Date(createdAt * 1000));
  } catch {
    return dayKey(createdAt);
  }
}

export function userColorIndex(pubkey: string): number {
  // Deterministic FNV-1a over the pubkey; stable per user.
  let h = 0x811c9dc5;
  for (let i = 0; i < pubkey.length; i++) {
    h ^= pubkey.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h % USER_COLOR_COUNT;
}

const THEME_IDS = new Set<string>(THEMES.map((t) => t.id));

function resolveTheme(value: unknown): ThemeId {
  if (typeof value !== 'string') return 'neuromancer';
  if (THEME_IDS.has(value)) return value as ThemeId;
  return LEGACY_THEME_IDS[value] ?? 'neuromancer';
}

/**
 * Settings are intentionally small: outgoing PoW bits, incoming PoW minimums,
 * visual effects and a colour scheme. The relay list is fixed and never read from storage.
 */
export function parseSettings(raw: unknown): Settings {
  const fallback: Settings = {
    relays: [...DEFAULTS.relays],
    pow: { ...DEFAULTS.pow },
    crtEffects: true,
    theme: 'neuromancer',
    hideTimestamps: false,
    hideFiltered: false,
  };
  if (!raw || typeof raw !== 'object') return fallback;
  const r = raw as Record<string, unknown>;
  const bit = (v: unknown, fb: number): number => (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 32 ? v : fb);
  const legacyPow = (r.pow && typeof r.pow === 'object' ? r.pow : {}) as Record<string, unknown>;
  const bits = bit(r.powBits, bit(legacyPow.publicMine, bit(legacyPow.dmMine, DEFAULTS.pow.publicMine)));
  const publicMin = bit(r.powPublicMin, bit(legacyPow.publicMin, 0));
  const dmMin = bit(r.powDmMin, bit(legacyPow.dmMin, 0));
  const effects = typeof r.effects === 'boolean' ? r.effects : typeof r.crtEffects === 'boolean' ? r.crtEffects : true;
  const hideTimestamps = typeof r.hideTimestamps === 'boolean' ? r.hideTimestamps : false;
  const hideFiltered = typeof r.hideFiltered === 'boolean' ? r.hideFiltered : false;
  return {
    relays: [...DEFAULTS.relays],
    pow: { publicMine: bits, dmMine: bits, publicMin, dmMin },
    crtEffects: effects,
    theme: resolveTheme(r.theme),
    hideTimestamps,
    hideFiltered,
  };
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  clear(): void;
}

export interface StorageResult {
  ok: boolean;
  value?: string;
  error?: 'unavailable' | 'missing' | 'corrupt';
}

export function storageGet(storage: StorageLike | null, key: string): StorageResult {
  if (!storage) return { ok: false, error: 'unavailable' };
  try {
    const value = storage.getItem(key);
    if (value === null) return { ok: false, error: 'missing' };
    return { ok: true, value };
  } catch {
    return { ok: false, error: 'unavailable' };
  }
}

export function storageSet(storage: StorageLike | null, key: string, value: string): boolean {
  if (!storage) return false;
  try {
    storage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

export function storageRemove(storage: StorageLike | null, key: string): void {
  if (!storage) return;
  try {
    storage.removeItem(key);
  } catch {
    // ignore
  }
}

export function safeJsonParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

export function safeClipboardCopy(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      return navigator.clipboard.writeText(text).then(() => true).catch(() => false);
    }
  } catch {
    // fall through
  }
  return Promise.resolve(false);
}

export interface ParsedUrl {
  url: string;
  start: number;
  end: number;
  display: string;
}

const URL_RE = /\bhttps?:\/\/[^\s<>"']+/gi;

/** Extract http(s) URLs from plain text with trailing punctuation trimmed. */
export function extractUrls(text: string): ParsedUrl[] {
  const out: ParsedUrl[] = [];
  URL_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = URL_RE.exec(text))) {
    let url = m[0];
    while (/[),.;:!?\]}]$/.test(url)) url = url.slice(0, -1);
    if (!url) continue;
    const end = m.index + url.length;
    out.push({ url, start: m.index, end, display: url });
    if (out.length >= 12) break;
  }
  return out;
}

/** Strip a leading/trailing char for URL extraction in tests. */
export function truncateEllipsis(s: string, max: number): string {
  if (s.length <= max) return s;
  return `${s.slice(0, Math.max(0, max - 3))}...`;
}

export function estimatePowTime(bits: number): string {
  // Hashes per second is unknown; report expected attempts (2^bits).
  if (bits <= 0) return 'off';
  const attempts = 2 ** bits;
  if (attempts < 1000) return `~${Math.round(attempts)} hashes`;
  if (attempts < 1_000_000) return `~${Math.round(attempts / 1000)}k hashes`;
  return `~${(attempts / 1_000_000).toFixed(1)}M hashes`;
}

export function hexToBytes(s: string): Uint8Array {
  return hexToUint8(s);
}

export function bytesToHexString(bytes: Uint8Array): string {
  return bytesToHex(bytes);
}

export function bytesToHexLower(b: Uint8Array): string {
  return bytesToHex(b).toLowerCase();
}

export function countGraphemes(s: string): number {
  try {
    const Seg = (Intl as unknown as { Segmenter?: new (locale?: string, opts?: { granularity: string }) => { segment(input: string): Iterable<{ segment: string }> } }).Segmenter;
    if (Seg) return Array.from(new Seg(undefined, { granularity: 'grapheme' }).segment(s)).length;
  } catch {
    // fall through
  }
  return Array.from(s).length;
}

export function isEmojiLike(s: string): boolean {
  return /\p{Extended_Pictographic}|\p{Emoji_Presentation}/u.test(s);
}

/** Test helper: would a storage object be writable? */
export function getLocalStorage(): StorageLike | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function getSessionStorage(): StorageLike | null {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

export type { Event };
export const STORAGE = STORAGE_KEYS;
