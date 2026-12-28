import { finalizeEvent, generateSecretKey, type Event } from 'nostr-tools/pure';
import type { BitchatMediaDescriptor } from '../types';
import {
  bytesToBase64,
  bytesToBase64Url,
  isHttpsUrl,
  nowSec,
  sha256Hex,
  stripControlChars,
  utf8Bytes,
  utf8Len,
} from '../utils';
import { bitchatMediaMarker, parseBitchatMediaMarker } from './mediaMarker';

/** Public BUD-02 Blossom servers verified to accept opaque AES-256-GCM ciphertext blobs. */
export const ENCRYPTED_BLOB_SERVERS = [
  'https://nostr.download',
  'https://blossom.ditto.pub',
  'https://blossom.data.haus',
  'https://blossom.primal.net',
] as const;

/** Public BUD-02 Blossom servers used for unencrypted profile pictures. */
export const PUBLIC_IMAGE_SERVERS = [
  'https://blossom.primal.net',
  'https://nostr.download',
  'https://blossom.ditto.pub',
  'https://blossom.yakihonne.com',
  'https://blossom.data.haus',
] as const;

/** Public BUD-02 Blossom servers for standard public chat/DM images. */
export const CHAT_IMAGE_SERVERS = [
  'https://nostr.download',
  'https://blossom.primal.net',
  'https://blossom.ditto.pub',
  'https://blossom.data.haus',
  'https://blossom.yakihonne.com',
] as const;

export const BLOSSOM_AUTH_KIND = 24242;
const AUTH_EXPIRY_SECS = 5 * 60;
const UPLOAD_TIMEOUT_MS = 45_000;
const RESPONSE_MAX_BYTES = 64 * 1024;
const BITCHAT_MEDIA_MAX = 2 * 1024 * 1024;
const IMAGE_INPUT_MAX_BYTES = 12 * 1024 * 1024;
const BITCHAT_EXTENDED_MAX = 16_000;
const ALLOWED_IMAGE_TYPES = new Set(['image/jpeg', 'image/jpg', 'image/png', 'image/webp', 'image/gif', 'image/bmp']);
const ALLOWED_IMAGE_EXT = /\.(jpe?g|png|webp|gif|bmp)$/i;

export interface UploadDeps {
  fetchImpl?: typeof fetch;
  servers?: readonly string[];
  now?: number;
  timeoutMs?: number;
  secretKey?: Uint8Array;
}

export interface ProcessedImage {
  bytes: Uint8Array;
  mime: 'image/jpeg';
  name: string;
  width: number;
  height: number;
}

export interface EncryptedUploadResult {
  marker: string;
  descriptor: BitchatMediaDescriptor;
}

/** BUD-02 kind-24242 upload authorization event, signed by a fresh ephemeral key. */
export function createBlossomAuthEvent(
  sha256Hash: string,
  opts: { now?: number; secretKey?: Uint8Array } = {},
): Event {
  const hash = sha256Hash.toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error('Invalid upload hash.');
  const now = Math.floor(opts.now ?? nowSec());
  const secret = opts.secretKey ?? generateSecretKey();
  try {
    return finalizeEvent(
      {
        kind: BLOSSOM_AUTH_KIND,
        created_at: now,
        tags: [
          ['t', 'upload'],
          ['x', hash],
          ['expiration', String(now + AUTH_EXPIRY_SECS)],
        ],
        content: 'Upload blob',
      },
      secret,
    ) as Event;
  } finally {
    if (!opts.secretKey) secret.fill(0);
  }
}

export function blossomAuthHeader(event: Event): string {
  return 'Nostr ' + bytesToBase64(utf8Bytes(JSON.stringify(event)));
}

async function readBoundedText(res: Response, limit: number): Promise<string> {
  const lengthHeader = res.headers.get('content-length');
  if (lengthHeader && Number(lengthHeader) > limit) throw new Error('server response too large');
  if (!res.body) {
    const text = await res.text();
    if (utf8Len(text) > limit) throw new Error('server response too large');
    return text;
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let text = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.length;
      if (total > limit) {
        await reader.cancel().catch(() => undefined);
        throw new Error('server response too large');
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return text;
  } finally {
    reader.releaseLock();
  }
}

/**
 * Upload a blob to the first working Blossom server (BUD-02 PUT /upload).
 * Each attempt is authorized with a kind-24242 event signed by a fresh
 * ephemeral key, so uploads are never linked to the user's Nostr identity.
 */
export async function uploadBlossomBlob(
  bytes: Uint8Array,
  contentType: string,
  sha256Hash: string,
  servers: readonly string[],
  deps: UploadDeps = {},
): Promise<string> {
  if (!bytes.length) throw new Error('Nothing to upload.');
  if (!/^[0-9a-f]{64}$/i.test(sha256Hash)) throw new Error('Invalid upload hash.');
  const hash = sha256Hash.toLowerCase();
  const fetchImpl = deps.fetchImpl ?? fetch;
  let lastError = 'no usable server';
  for (const base of servers) {
    const normalized = base.replace(/\/+$/, '');
    if (!isHttpsUrl(normalized) || normalized.length > 1000) continue;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), deps.timeoutMs ?? UPLOAD_TIMEOUT_MS);
    try {
      const auth = createBlossomAuthEvent(hash, { now: deps.now, secretKey: deps.secretKey });
      let host = 'server';
      try {
        host = new URL(normalized).host;
      } catch {
        // keep fallback label
      }
      const res = await fetchImpl(`${normalized}/upload`, {
        method: 'PUT',
        headers: {
          Authorization: blossomAuthHeader(auth),
          'Content-Type': contentType,
        },
        body: bytes.slice().buffer,
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        signal: ctrl.signal,
      });
      if (!res.ok) {
        lastError = `${host}: HTTP ${res.status}`;
        continue;
      }
      const text = await readBoundedText(res, RESPONSE_MAX_BYTES);
      let json: unknown;
      try {
        json = JSON.parse(text);
      } catch {
        lastError = `${host}: invalid response`;
        continue;
      }
      if (!json || typeof json !== 'object' || Array.isArray(json)) {
        lastError = `${host}: invalid response`;
        continue;
      }
      const obj = json as Record<string, unknown>;
      const url = typeof obj.url === 'string' ? obj.url.trim() : '';
      if (!url || url.length > 1000 || /[\r\n]/.test(url) || !isHttpsUrl(url)) {
        lastError = `${host}: invalid upload URL`;
        continue;
      }
      const returnedHash = typeof obj.sha256 === 'string' ? obj.sha256.toLowerCase() : hash;
      if (returnedHash !== hash) {
        lastError = `${host}: hash mismatch`;
        continue;
      }
      return url;
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') lastError = 'upload timed out';
      else lastError = err instanceof Error && err.message ? err.message : 'upload failed';
    } finally {
      clearTimeout(timer);
    }
  }
  throw new Error(`Image upload failed (${lastError}).`);
}

function cleanBaseName(rawName: string, fallback: string): string {
  let base = rawName.split(/[\\/]/).pop() ?? '';
  base = stripControlChars(base, false).replace(/[^A-Za-z0-9._ -]+/g, '_').replace(/\s+/g, ' ').trim();
  base = base.replace(/^\.+/, '').replace(/\.(jpe?g|png|webp|gif|bmp)$/i, '');
  if (!base) base = fallback;
  return base.slice(0, 96) || fallback;
}

function isAllowedImageName(name: string): boolean {
  return ALLOWED_IMAGE_EXT.test(name.trim());
}

export function isAllowedImageFile(file: { type: string; name: string; size: number }): boolean {
  if (!Number.isFinite(file.size) || file.size <= 0 || file.size > IMAGE_INPUT_MAX_BYTES) return false;
  const type = file.type.toLowerCase();
  if (type === 'image/svg+xml' || type === 'text/html' || type === 'application/xhtml+xml') return false;
  if (type) return ALLOWED_IMAGE_TYPES.has(type);
  return isAllowedImageName(file.name);
}

async function decodeImageFile(file: File): Promise<{ source: ImageBitmap | HTMLImageElement; width: number; height: number; release: () => void }> {
  let objectUrl: string | null = null;
  try {
    if (typeof createImageBitmap === 'function') {
      let bitmap: ImageBitmap;
      try {
        bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
      } catch {
        bitmap = await createImageBitmap(file);
      }
      return {
        source: bitmap,
        width: bitmap.width,
        height: bitmap.height,
        release: () => {
          try {
            bitmap.close();
          } catch {
            // ignore
          }
        },
      };
    }
    objectUrl = URL.createObjectURL(file);
    const img = new Image();
    img.decoding = 'async';
    img.src = objectUrl;
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error('Could not decode image.'));
    });
    const width = img.naturalWidth;
    const height = img.naturalHeight;
    const urlToRevoke = objectUrl;
    objectUrl = null;
    return {
      source: img,
      width,
      height,
      release: () => URL.revokeObjectURL(urlToRevoke),
    };
  } catch (err) {
    if (objectUrl) URL.revokeObjectURL(objectUrl);
    if (err instanceof Error && /decode/i.test(err.message)) throw err;
    throw new Error('Could not decode image. Use a JPEG, PNG, WebP, GIF or BMP file.');
  }
}

function canvasToJpeg(canvas: HTMLCanvasElement, quality: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (blob) resolve(blob);
        else reject(new Error('Could not encode image.'));
      },
      'image/jpeg',
      quality,
    );
  });
}

/**
 * Remove JPEG metadata segments (APP1 EXIF/XMP, APP2 ICC, APP13 IPTC, other
 * APPn, and COM comments) from an encoded JPEG. Canvas re-encoding already
 * discards source metadata; this is defense-in-depth so even encoder-added
 * metadata can never leave the device.
 */
export function stripJpegMetadata(bytes: Uint8Array): Uint8Array {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return bytes;
  const chunks: Uint8Array[] = [bytes.subarray(0, 2)];
  let stripped = false;
  let i = 2;
  while (i < bytes.length) {
    const markerStart = i;
    if (bytes[i] !== 0xff) return bytes;
    while (i < bytes.length && bytes[i] === 0xff) i++;
    if (i >= bytes.length) return bytes;
    const marker = bytes[i]!;
    i++;
    if (marker === 0xd9) {
      chunks.push(bytes.subarray(markerStart, i));
      break;
    }
    if (marker === 0xda) {
      chunks.push(bytes.subarray(markerStart));
      break;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      chunks.push(bytes.subarray(markerStart, i));
      continue;
    }
    if (i + 2 > bytes.length) return bytes;
    const segLen = (bytes[i]! << 8) | bytes[i + 1]!;
    if (segLen < 2 || i + segLen > bytes.length) return bytes;
    const end = i + segLen;
    const drop = (marker >= 0xe1 && marker <= 0xef) || marker === 0xfe;
    if (drop) stripped = true;
    else chunks.push(bytes.subarray(markerStart, end));
    i = end;
  }
  if (!stripped) return bytes;
  let total = 0;
  for (const chunk of chunks) total += chunk.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

/**
 * Validate, strip metadata and downsample an image file into a JPEG bounded by
 * maxDim/maxBytes (defaults match Bitchat's 1024 px / 512 KB upload limits).
 */
export async function processImageFile(
  file: File,
  opts: { maxDim?: number; maxBytes?: number; quality?: number; fallbackName?: string } = {},
): Promise<ProcessedImage> {
  if (!isAllowedImageFile(file)) {
    if (file.size > IMAGE_INPUT_MAX_BYTES) throw new Error('Image is too large (max 12 MB).');
    throw new Error('Unsupported image. Use a JPEG, PNG, WebP, GIF or BMP file.');
  }
  const maxDim = Math.max(32, Math.min(2048, opts.maxDim ?? 1024));
  const maxBytes = Math.max(8 * 1024, Math.min(BITCHAT_MEDIA_MAX, opts.maxBytes ?? 512 * 1024));
  const decoded = await decodeImageFile(file);
  let width = decoded.width;
  let height = decoded.height;
  try {
    if (!width || !height) throw new Error('Could not decode image.');
    let scale = Math.min(1, maxDim / Math.max(width, height));
    let best: Uint8Array | null = null;
    for (let round = 0; round < 4; round++) {
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(width * scale));
      canvas.height = Math.max(1, Math.round(height * scale));
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('Image processing is unavailable in this browser.');
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.fillStyle = '#000';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(decoded.source, 0, 0, canvas.width, canvas.height);
      let quality = Math.max(0.45, Math.min(0.92, opts.quality ?? 0.85));
      let blob: Blob | null = null;
      for (let q = 0; q < 5; q++) {
        blob = await canvasToJpeg(canvas, quality);
        if (blob.size <= maxBytes) break;
        quality -= 0.1;
      }
      if (blob && blob.size <= maxBytes) {
        best = stripJpegMetadata(new Uint8Array(await blob.arrayBuffer()));
        width = canvas.width;
        height = canvas.height;
        break;
      }
      if (blob && round < 3) {
        const shrink = Math.min(0.86, Math.sqrt(maxBytes / blob.size) * 0.95);
        scale *= Math.max(0.45, shrink);
      }
    }
    if (!best) throw new Error('Image could not be compressed under the upload limit.');
    const base = cleanBaseName(file.name, opts.fallbackName ?? 'photo');
    return { bytes: best, mime: 'image/jpeg', name: `${base}.jpg`, width, height };
  } finally {
    decoded.release();
  }
}

function sealPlaintextImage(plain: Uint8Array): Promise<{ blob: Uint8Array; keyBytes: Uint8Array; nonce: Uint8Array }> {
  return (async () => {
    const keyBytes = crypto.getRandomValues(new Uint8Array(32));
    const nonce = crypto.getRandomValues(new Uint8Array(12));
    const key = await crypto.subtle.importKey('raw', keyBytes.slice(), 'AES-GCM', false, ['encrypt']);
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, tagLength: 128 }, key, plain.slice()));
    const blob = new Uint8Array(12 + ct.length);
    blob.set(nonce, 0);
    blob.set(ct, 12);
    return { blob, keyBytes, nonce };
  })();
}

/**
 * Encrypt an image with AES-256-GCM (combined nonce||ciphertext||tag), upload the
 * ciphertext blob to Blossom, and return a Bitchat-compatible media marker
 * `[bitchat-media:v1:<base64url-json>]`.
 */
export async function encryptAndUploadImage(
  plain: Uint8Array,
  mime: string,
  name: string,
  deps: UploadDeps = {},
): Promise<EncryptedUploadResult> {
  if (!plain.length || plain.length > BITCHAT_MEDIA_MAX) throw new Error('Image is too large.');
  const normalizedMime = mime.toLowerCase();
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(normalizedMime)) throw new Error('Unsupported image type.');
  const { blob, keyBytes } = await sealPlaintextImage(plain);
  const h = sha256Hex(blob);
  const p = sha256Hex(plain);
  const k = bytesToBase64Url(keyBytes);
  keyBytes.fill(0);
  const u = await uploadBlossomBlob(blob, 'application/octet-stream', h, deps.servers ?? ENCRYPTED_BLOB_SERVERS, deps);
  const descriptor: BitchatMediaDescriptor = {
    v: 1,
    u,
    k,
    h,
    p,
    m: normalizedMime,
    n: `${cleanBaseName(name, 'photo')}.jpg`,
    s: plain.length,
  };
  const marker = bitchatMediaMarker(descriptor);
  if (utf8Len(marker) > BITCHAT_EXTENDED_MAX || parseBitchatMediaMarker(marker) === null) {
    throw new Error('Encrypted media descriptor is too large.');
  }
  return { marker, descriptor };
}

export interface PublicImageUploadResult {
  url: string;
  sha256: string;
}

/** Upload a metadata-stripped JPEG to Blossom as a public standard image; returns its URL and hash. */
export async function uploadPublicImage(image: ProcessedImage, deps: UploadDeps = {}): Promise<PublicImageUploadResult> {
  if (!image.bytes.length || image.bytes.length > BITCHAT_MEDIA_MAX) throw new Error('Image is too large.');
  const sha = sha256Hex(image.bytes);
  const url = await uploadBlossomBlob(image.bytes, image.mime, sha, deps.servers ?? CHAT_IMAGE_SERVERS, deps);
  if (!isHttpsUrl(url) || url.length > 1000) throw new Error('Upload returned an invalid image URL.');
  return { url, sha256: sha };
}

/** Upload a metadata-stripped JPEG as a public profile picture; returns its https URL. */
export async function uploadPublicProfilePicture(image: ProcessedImage, deps: UploadDeps = {}): Promise<string> {
  return (await uploadPublicImage(image, { ...deps, servers: deps.servers ?? PUBLIC_IMAGE_SERVERS })).url;
}
