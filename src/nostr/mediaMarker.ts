import type { BitchatMediaDescriptor } from '../types';
import { base64UrlToBytes, decodeUtf8, isHttpsUrl, safeJsonParse, stripControlChars } from '../utils';

const BITCHAT_MEDIA_MAX = 2 * 1024 * 1024;

const ALLOWED_MEDIA_MIME: Record<string, 'image' | 'audio'> = {
  'image/jpeg': 'image',
  'image/png': 'image',
  'image/webp': 'image',
  'audio/mp4': 'audio',
  'audio/m4a': 'audio',
  'audio/x-m4a': 'audio',
  'audio/aac': 'audio',
  'audio/mpeg': 'audio',
  'audio/mp3': 'audio',
  'audio/ogg': 'audio',
  'audio/opus': 'audio',
  'audio/wav': 'audio',
  'audio/x-wav': 'audio',
  'audio/flac': 'audio',
};

export function bitchatMediaKind(descriptor: BitchatMediaDescriptor): 'image' | 'audio' | null {
  const kind = ALLOWED_MEDIA_MIME[descriptor.m.toLowerCase()];
  return kind ?? null;
}

/** Parse standalone `[bitchat-media:v1:<base64url-json>]` marker. */
export function parseBitchatMediaMarker(input: string): BitchatMediaDescriptor | null {
  const trimmed = input.trim();
  const prefix = '[bitchat-media:v1:';
  if (!trimmed.startsWith(prefix) || !trimmed.endsWith(']') || trimmed.length > 4096) return null;
  const payload = trimmed.slice(prefix.length, -1);
  const bytes = base64UrlToBytes(payload);
  if (!bytes || bytes.length > 2048) return null;
  let obj: unknown;
  try {
    obj = safeJsonParse(decodeUtf8(bytes));
  } catch {
    return null;
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const r = obj as Record<string, unknown>;
  if (r.v !== 1) return null;
  if (typeof r.u !== 'string' || !isHttpsUrl(r.u) || r.u.length > 1000) return null;
  if (typeof r.k !== 'string') return null;
  const kb = base64UrlToBytes(r.k);
  if (!kb || kb.length !== 32) return null;
  if (typeof r.h !== 'string' || !/^[0-9a-f]{64}$/i.test(r.h)) return null;
  if (typeof r.p !== 'string' || !/^[0-9a-f]{64}$/i.test(r.p)) return null;
  if (typeof r.s !== 'number' || !Number.isInteger(r.s) || r.s < 1 || r.s > BITCHAT_MEDIA_MAX) return null;
  if (typeof r.m !== 'string' || !ALLOWED_MEDIA_MIME[r.m.toLowerCase()]) return null;
  if (typeof r.n !== 'string' || !r.n || r.n.length > 128) return null;
  const cleanName = stripControlChars(r.n, false).replace(/[\\/]/g, '_').trim();
  if (!cleanName) return null;
  return {
    v: 1,
    u: r.u,
    k: r.k,
    h: r.h.toLowerCase(),
    p: r.p.toLowerCase(),
    m: r.m.toLowerCase(),
    n: cleanName,
    s: r.s,
  };
}

export function bitchatMediaMarker(descriptor: BitchatMediaDescriptor): string {
  // Deterministic sorted-key JSON.
  const json = JSON.stringify({ v: 1, u: descriptor.u, k: descriptor.k, h: descriptor.h, p: descriptor.p, m: descriptor.m, n: descriptor.n, s: descriptor.s });
  const bytes = new TextEncoder().encode(json);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  const b64 = btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `[bitchat-media:v1:${b64}]`;
}

