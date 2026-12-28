import type { BitchatMediaDescriptor } from '../types';
import { extractUrls, isHttpsUrl } from '../utils';
import { parseBitchatMediaMarker } from './mediaMarker';
import { extractImeta } from './validate';

export type MediaKind = 'image' | 'audio' | 'video' | 'file' | 'bitchat';

export interface MediaAttachment {
  id: string;
  url: string;
  kind: MediaKind;
  mime?: string;
  alt?: string;
  dim?: string;
  fallback: string[];
  host: string;
  filename?: string;
  bitchat?: BitchatMediaDescriptor;
  bitchatKind?: 'image' | 'audio';
}

const IMAGE_EXT = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'avif']);
const AUDIO_EXT = new Set(['mp3', 'ogg', 'oga', 'opus', 'wav', 'm4a', 'aac', 'flac']);
const VIDEO_EXT = new Set(['mp4', 'webm', 'mov', 'm4v', 'ogv']);
const FILE_EXT = new Set([
  'pdf', 'zip', 'gz', 'tgz', 'tar', 'txt', 'csv', 'json', 'md', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'rtf', '7z', 'rar', 'epub',
]);
const IMAGE_MIME = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/avif']);
const AUDIO_MIME = new Set([
  'audio/mpeg', 'audio/mp3', 'audio/ogg', 'audio/opus', 'audio/wav', 'audio/x-wav', 'audio/mp4', 'audio/m4a', 'audio/x-m4a', 'audio/aac', 'audio/flac', 'audio/webm',
]);
const VIDEO_MIME = new Set(['video/mp4', 'video/webm', 'video/quicktime', 'video/ogg']);
const FILE_MIME_HINTS = ['application/pdf', 'application/zip', 'application/gzip', 'application/json', 'text/plain', 'text/csv', 'application/msword', 'application/vnd.', 'application/octet-stream', 'application/epub'];

export function classifyMedia(mime?: string, url?: string): Exclude<MediaKind, 'bitchat'> | null {
  const m = mime?.split(';')[0]?.trim().toLowerCase();
  if (m && m !== 'application/octet-stream') {
    if (m === 'text/html' || m === 'application/xhtml+xml' || m === 'image/svg+xml') return null;
    if (IMAGE_MIME.has(m)) return 'image';
    if (AUDIO_MIME.has(m)) return 'audio';
    if (VIDEO_MIME.has(m)) return 'video';
    if (m.startsWith('image/') && m !== 'image/svg+xml') return null; // unsupported image type, don't guess
    if (FILE_MIME_HINTS.some((p) => m.startsWith(p))) return 'file';
    if (m.startsWith('text/') || m.startsWith('audio/') || m.startsWith('video/')) {
      // Unknown audio/video/text codec: show as a card, never feed the browser blindly.
      return 'file';
    }
  }
  if (!url) return null;
  let path = '';
  try {
    path = decodeURIComponent(new URL(url).pathname);
  } catch {
    return null;
  }
  const base = path.split('/').pop() ?? '';
  const ext = base.includes('.') ? base.split('.').pop()!.toLowerCase() : '';
  if (IMAGE_EXT.has(ext)) return 'image';
  if (AUDIO_EXT.has(ext)) return 'audio';
  if (VIDEO_EXT.has(ext)) return 'video';
  if (FILE_EXT.has(ext)) return 'file';
  return null;
}

export function filenameOf(url: string): string | undefined {
  try {
    const base = decodeURIComponent(new URL(url).pathname.split('/').pop() ?? '');
    return base && base.length <= 128 ? base : undefined;
  } catch {
    return undefined;
  }
}

export function mediaTypeLabel(a: MediaAttachment): string {
  if (a.kind === 'image') return 'image';
  if (a.kind === 'audio') return 'audio';
  if (a.kind === 'video') return 'video';
  if (a.kind === 'bitchat') return a.bitchatKind === 'audio' ? 'encrypted audio' : 'encrypted image';
  return a.mime ? `file · ${a.mime}` : 'file';
}

export function isStandaloneMediaMarker(content: string): boolean {
  return parseBitchatMediaMarker(content) !== null;
}

/**
 * Extract previewable media from authenticated message text + tags.
 * Never fetches anything; all loads are gated behind explicit UI clicks.
 */
export function extractMedia(content: string, tags: string[][]): MediaAttachment[] {
  const out: MediaAttachment[] = [];
  const seen = new Set<string>();
  const bitchat = parseBitchatMediaMarker(content);
  if (bitchat) {
    const k = bitchat.m.startsWith('audio/') ? 'audio' : bitchat.m.startsWith('image/') ? 'image' : null;
    if (k) {
      out.push({
        id: `bc:${bitchat.h}`,
        url: bitchat.u,
        kind: 'bitchat',
        mime: bitchat.m,
        host: new URL(bitchat.u).host,
        filename: bitchat.n,
        fallback: [],
        bitchat,
        bitchatKind: k,
      });
    }
    return out;
  }
  if (!/https?:\/\//i.test(content)) return out; // fast path: no URLs to classify
  const imeta = extractImeta(tags);
  for (const u of extractUrls(content)) {
    if (out.length >= 8) break;
    if (!isHttpsUrl(u.url) || seen.has(u.url)) continue;
    const meta = imeta.get(u.url);
    const kind = classifyMedia(meta?.m, u.url);
    if (!kind) continue;
    seen.add(u.url);
    let host = '';
    try {
      host = new URL(u.url).host;
    } catch {
      continue;
    }
    out.push({
      id: `url:${u.url}`,
      url: u.url,
      kind,
      mime: meta?.m,
      alt: meta?.alt,
      dim: meta?.dim,
      fallback: (meta?.fallback ?? []).filter((f) => isHttpsUrl(f)).slice(0, 3),
      host,
      filename: filenameOf(u.url),
    });
  }
  return out;
}
