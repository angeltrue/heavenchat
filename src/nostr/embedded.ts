import type { BitchatMediaDescriptor } from '../types';
import { DEFAULTS } from '../config';
import {
  base64UrlToBytes,
  bytesToBase64Url,
  bytesToHexString,
  decodeUtf8,
  randomBytes,
  sha256Hex,
  utf8Len,
} from '../utils';

const PACKET_MAX = 64 * 1024;
const DECOMPRESSED_MAX = 32_768;
const BITCHAT_MEDIA_MAX = 2 * 1024 * 1024;

interface ParsedPacket {
  version: number;
  type: number;
  payload: Uint8Array;
}

function readU32(bytes: Uint8Array, offset: number): number {
  return ((bytes[offset]! << 24) | (bytes[offset + 1]! << 16) | (bytes[offset + 2]! << 8) | bytes[offset + 3]!) >>> 0;
}

function readU16(bytes: Uint8Array, offset: number): number {
  return (bytes[offset]! << 8) | bytes[offset + 1]!;
}

async function inflateLimited(data: Uint8Array, format: 'deflate' | 'deflate-raw', limit: number): Promise<Uint8Array> {
  const DS = (globalThis as unknown as { DecompressionStream?: new (format: string) => TransformStream<Uint8Array, Uint8Array> }).DecompressionStream;
  if (!DS) throw new Error('Decompression unavailable');
  const source = new Blob([data.slice().buffer]).stream();
  const stream = source.pipeThrough(new DS(format));
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        total += value.length;
        if (total > limit) {
          await reader.cancel().catch(() => undefined);
          throw new Error('Decompressed payload too large');
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

async function maybeDecompress(raw: Uint8Array, compressed: boolean, originalSize: number): Promise<Uint8Array> {
  if (!compressed) return raw;
  if (originalSize <= 0 || originalSize > DECOMPRESSED_MAX) throw new Error('Invalid decompressed size');
  let first: Uint8Array;
  try {
    first = await inflateLimited(raw, 'deflate', originalSize);
  } catch {
    first = await inflateLimited(raw, 'deflate-raw', originalSize);
  }
  if (first.length !== originalSize) throw new Error('Decompression size mismatch');
  return first;
}

/**
 * Parse the prefix of an embedded binary packet and return its payload.
 * Supports versions 1 and 2, optional recipient/route fields, compression, and trailing padding.
 * Unknown/unsupported layouts are rejected rather than guessed.
 */
export async function parseBitchatPacket(bytes: Uint8Array): Promise<ParsedPacket | null> {
  if (bytes.length < 22 || bytes.length > PACKET_MAX) return null;
  const version = bytes[0]!;
  if (version !== 1 && version !== 2) return null;
  const type = bytes[1]!;
  const flags = bytes[11]!;
  const headerSize = version === 2 ? 16 : 14;
  const lenField = version === 2 ? 4 : 2;
  if (bytes.length < headerSize + 8) return null;
  const payloadLength = version === 2 ? readU32(bytes, 12) : readU16(bytes, 12);
  if (payloadLength < 0 || payloadLength > PACKET_MAX - headerSize) return null;
  const hasRecipient = (flags & 0x01) !== 0;
  const isCompressed = (flags & 0x04) !== 0;
  const hasRoute = version >= 2 && (flags & 0x08) !== 0;
  let offset = headerSize + 8; // senderID
  if (hasRecipient) {
    if (offset + 8 > bytes.length) return null;
    offset += 8;
  }
  if (hasRoute) {
    if (offset >= bytes.length) return null;
    const hops = bytes[offset]!;
    offset += 1 + hops * 8;
    if (offset > bytes.length) return null;
  }
  if (isCompressed) {
    if (payloadLength < lenField) return null;
    if (offset + lenField > bytes.length) return null;
    const originalSize = version === 2 ? readU32(bytes, offset) : readU16(bytes, offset);
    offset += lenField;
    const compLen = payloadLength - lenField;
    if (offset + compLen > bytes.length) return null;
    const compressed = bytes.slice(offset, offset + compLen);
    const payload = await maybeDecompress(compressed, true, originalSize);
    return { version, type, payload };
  }
  if (offset + payloadLength > bytes.length) return null;
  const payload = bytes.slice(offset, offset + payloadLength);
  return { version, type, payload };
}

export interface ParsedPrivateMessageTlv {
  messageId: string;
  content: string;
}

/** Parse private-message TLV fields: [0x00 id len1][0x01 content len1] or [0x02 content len2]. */
export function parsePrivateMessageTlvFields(data: Uint8Array): ParsedPrivateMessageTlv | null {
  let cursor = 0;
  let messageId: string | null = null;
  let content: string | null = null;
  while (cursor < data.length) {
    if (data.length - cursor < 2) break; // legacy: lone trailing byte tolerated
    const type = data[cursor++]!;
    let len = 0;
    if (type === 0x00 || type === 0x01) {
      len = data[cursor++]!;
    } else if (type === 0x02) {
      if (data.length - cursor < 2) return null;
      len = (data[cursor]! << 8) | data[cursor + 1]!;
      cursor += 2;
      if (len > 16_000) return null;
    } else {
      return null;
    }
    if (cursor + len > data.length) return null;
    const val = data.slice(cursor, cursor + len);
    cursor += len;
    try {
      if (type === 0x00) {
        if (messageId !== null) return null;
        const s = decodeUtf8(val);
        if (!s) return null;
        messageId = s;
      } else {
        if (content !== null) return null;
        content = decodeUtf8(val);
      }
    } catch {
      return null;
    }
  }
  if (messageId === null || content === null) return null;
  return { messageId, content };
}

/** Parse private-message packet TLV content and return only the message text. */
export function parsePrivateMessageTlv(data: Uint8Array): string | null {
  return parsePrivateMessageTlvFields(data)?.content ?? null;
}

export interface DecodedBitchatEmbedded {
  content: string;
  /** Bitchat TLV message id (glub/Bitchat use this as the DM message id). */
  messageId: string;
}

/**
 * Decode an embedded packet into its private message text and TLV message id.
 * Returns null for unsupported packet/noise types, groups, receipts, or malformed data.
 */
export async function decodeBitchatEmbeddedPacket(content: string): Promise<DecodedBitchatEmbedded | null> {
  if (!content.startsWith('bitchat1:') || content.length > 100_000) return null;
  const bytes = base64UrlToBytes(content.slice('bitchat1:'.length));
  if (!bytes) return null;
  const packet = await parseBitchatPacket(bytes);
  if (!packet) return null;
  if (packet.type !== 0x11) return null; // MessageType.noiseEncrypted
  const payload = packet.payload;
  if (payload.length < 3 || payload[0] !== 0x01) return null; // NoisePayloadType.privateMessage
  const fields = parsePrivateMessageTlvFields(payload.slice(1));
  if (!fields || utf8Len(fields.content) > DEFAULTS.maxDmReceiveBytes) return null;
  return fields;
}

/**
 * Decode an embedded packet into its private message text.
 * Returns null for unsupported packet/noise types, groups, receipts, or malformed data.
 */
export async function decodeBitchatEmbedded(content: string): Promise<string | null> {
  return (await decodeBitchatEmbeddedPacket(content))?.content ?? null;
}

import { bitchatMediaKind, parseBitchatMediaMarker } from './mediaMarker';
export { bitchatMediaKind, parseBitchatMediaMarker, bitchatMediaMarker } from './mediaMarker';

const BITCHAT_PLAIN_MAX = 255;
const BITCHAT_EXTENDED_MAX = 16_000;
const BITCHAT_PADDING_BLOCKS = [256, 512, 768, 1024, 1280, 1536, 1792, 2048];

/**
 * Whether content fits a Bitchat `bitchat1:` private-message packet.
 * Plain text uses the legacy 255-byte TLV; standalone encrypted media markers
 * use the extended 2-byte TLV (up to 16,000 bytes), matching Bitchat.
 */
export function bitchatEmbeddedFits(content: string): boolean {
  const n = utf8Len(content);
  if (n === 0) return false;
  if (n <= BITCHAT_PLAIN_MAX) return true;
  return n <= BITCHAT_EXTENDED_MAX && parseBitchatMediaMarker(content) !== null;
}

/**
 * Encode a private-message packet as `bitchat1:` + base64url(binary packet),
 * matching Bitchat's Nostr embedded representation (v1, type 0x11, TTL 7,
 * millisecond timestamp, random 8-byte sender ID, no recipient, 256-byte
 * PKCS#7-style padding buckets up to 2048 bytes).
 */
export function encodeBitchatEmbedded(
  content: string,
  opts: { messageId?: string; timestampMs?: number } = {},
): string | null {
  if (!content || !bitchatEmbeddedFits(content)) return null;
  const contentBytes = new TextEncoder().encode(content);
  const messageId = opts.messageId ?? bytesToHexString(randomBytes(16));
  const idBytes = new TextEncoder().encode(messageId);
  if (!idBytes.length || idBytes.length > 255) return null;
  const extended = contentBytes.length > BITCHAT_PLAIN_MAX;
  const payload = new Uint8Array(1 + 2 + idBytes.length + (extended ? 3 : 2) + contentBytes.length);
  let off = 0;
  payload[off++] = 0x01; // NoisePayloadType.privateMessage
  payload[off++] = 0x00; // TLV messageID
  payload[off++] = idBytes.length;
  payload.set(idBytes, off);
  off += idBytes.length;
  if (extended) {
    payload[off++] = 0x02; // TLV extendedContent (2-byte length)
    payload[off++] = (contentBytes.length >> 8) & 0xff;
    payload[off++] = contentBytes.length & 0xff;
  } else {
    payload[off++] = 0x01; // TLV content
    payload[off++] = contentBytes.length;
  }
  payload.set(contentBytes, off);

  const raw = new Uint8Array(14 + 8 + payload.length);
  raw[0] = 1; // version 1
  raw[1] = 0x11; // type: noiseEncrypted
  raw[2] = 7; // ttl
  new DataView(raw.buffer).setBigUint64(3, BigInt(Math.max(0, Math.floor(opts.timestampMs ?? Date.now()))), false);
  raw[11] = 0x00; // no recipient, no signature, no compression
  raw[12] = (payload.length >> 8) & 0xff;
  raw[13] = payload.length & 0xff;
  raw.set(randomBytes(8), 14); // unlinkable sender ID
  raw.set(payload, 22);

  let encoded = raw;
  for (const block of BITCHAT_PADDING_BLOCKS) {
    if (raw.length <= block) {
      const pad = block - raw.length;
      if (pad > 0 && pad <= 255) {
        encoded = new Uint8Array(block);
        encoded.set(raw, 0);
        encoded.fill(pad, raw.length);
      }
      break;
    }
  }
  return 'bitchat1:' + bytesToBase64Url(encoded);
}

/**
 * Fetch, verify and AES-256-GCM decrypt an encrypted media blob.
 * Called only from an explicit click. Ciphertext SHA-256, plaintext length and
 * plaintext SHA-256 must all match the authenticated descriptor.
 */
export async function decryptBitchatMedia(
  descriptor: BitchatMediaDescriptor,
  fetchImpl: typeof fetch = fetch,
): Promise<Uint8Array> {
  if (!bitchatMediaKind(descriptor)) throw new Error('Unsupported media type');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 20_000);
  let bytes: Uint8Array;
  try {
    const res = await fetchImpl(descriptor.u, {
      method: 'GET',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      signal: ctrl.signal,
    });
    if (!res.ok) throw new Error(`Media server returned HTTP ${res.status}`);
    const buf = await res.arrayBuffer();
    if (buf.byteLength > BITCHAT_MEDIA_MAX + 64) throw new Error('Encrypted media is too large');
    bytes = new Uint8Array(buf);
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') throw new Error('Media download timed out');
    throw err;
  } finally {
    clearTimeout(timer);
  }
  if (bytes.length < 12 + 16 + 1) throw new Error('Encrypted media is truncated');
  if (sha256Hex(bytes) !== descriptor.h) throw new Error('Encrypted media failed its integrity check');
  const keyBytes = base64UrlToBytes(descriptor.k);
  if (!keyBytes || keyBytes.length !== 32) throw new Error('Invalid media key');
  let plain: Uint8Array;
  try {
    const key = await crypto.subtle.importKey('raw', keyBytes.slice(), 'AES-GCM', false, ['decrypt']);
    const nonce = bytes.slice(0, 12);
    const cipherAndTag = bytes.slice(12);
    const out = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce, tagLength: 128 }, key, cipherAndTag);
    plain = new Uint8Array(out);
  } catch {
    throw new Error('Encrypted media could not be decrypted');
  }
  if (plain.length !== descriptor.s) throw new Error('Media length mismatch');
  if (sha256Hex(plain) !== descriptor.p) throw new Error('Media failed its integrity check');
  return plain;
}

/** Test-only encryption helper for encrypted remote media blobs. */
export async function encryptBitchatMediaForTests(plain: Uint8Array, meta: { u: string; m: string; n: string; key?: Uint8Array }): Promise<{ blob: Uint8Array; descriptor: BitchatMediaDescriptor }> {
  const keyBytes = meta.key ?? crypto.getRandomValues(new Uint8Array(32));
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const key = await crypto.subtle.importKey('raw', keyBytes.slice(), 'AES-GCM', false, ['encrypt']);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, tagLength: 128 }, key, plain.slice()));
  const blob = new Uint8Array(12 + ct.length);
  blob.set(nonce, 0);
  blob.set(ct, 12);
  let kb = '';
  for (const b of keyBytes) kb += String.fromCharCode(b);
  const k = btoa(kb).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return {
    blob,
    descriptor: {
      v: 1,
      u: meta.u,
      k,
      h: sha256Hex(blob),
      p: sha256Hex(plain),
      m: meta.m,
      n: meta.n,
      s: plain.length,
    },
  };
}

export { bytesToHexString as bytesToHex };
