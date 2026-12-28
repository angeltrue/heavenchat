import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { base64UrlToBytes, bytesToBase64Url, bytesToHexString, decodeUtf8, hexToUint8, randomBytes, utf8Bytes } from '../utils';

/**
 * Bitchat legacy v2 private-envelope cipher (Bitchat / glub.chat DM compatibility).
 *
 * Format: "v2:" + base64url(nonce24 || ciphertext || tag16), XChaCha20-Poly1305.
 * Key:    HKDF-SHA256(ikm = secp256k1 ECDH compressed point, salt = empty, info = "nip44-v2", len = 32).
 * X-only peer keys try both Y parities on decrypt. This is NOT NIP-44 or NIP-17.
 * Deployed Bitchat/glub DM clients cannot decrypt NIP-44; heaven therefore emits a legacy v2 wrap
 * (with an embedded bitchat1 packet carrying the same message id) alongside the standard NIP-44
 * plaintext wrap for every DM. This module is loaded lazily.
 */

const INFO = utf8Bytes('nip44-v2');
const EMPTY = new Uint8Array(0);

export function legacyKeysForPeer(privateKey: Uint8Array, peerXOnlyHex: string): Uint8Array[] {
  if (privateKey.length !== 32) throw new Error('Invalid private key');
  if (!/^[0-9a-f]{64}$/i.test(peerXOnlyHex)) throw new Error('Invalid peer key');
  const x = hexToUint8(peerXOnlyHex.toLowerCase());
  const keys: Uint8Array[] = [];
  for (const prefix of [0x02, 0x03]) {
    const pub = new Uint8Array(33);
    pub[0] = prefix;
    pub.set(x, 1);
    try {
      const shared = secp256k1.getSharedSecret(privateKey, pub, true);
      const key = hkdf(sha256, shared, EMPTY, INFO, 32);
      keys.push(key);
    } catch {
      // Invalid parity point; try the other one.
    }
  }
  if (!keys.length) throw new Error('Invalid peer key');
  return keys;
}

export function decryptLegacyV2WithKeys(keys: Uint8Array[], content: string): string {
  if (!content.startsWith('v2:')) throw new Error('Not a legacy v2 envelope');
  const raw = base64UrlToBytes(content.slice(3));
  if (!raw || raw.length < 24 + 16 + 1) throw new Error('Malformed legacy envelope');
  const nonce = raw.slice(0, 24);
  const ciphertext = raw.slice(24);
  for (const key of keys) {
    try {
      const plain = xchacha20poly1305(key, nonce).decrypt(ciphertext);
      return decodeUtf8(plain);
    } catch {
      // try next parity
    }
  }
  throw new Error('Legacy envelope authentication failed');
}

export function decryptLegacyV2(privateKey: Uint8Array, peerXOnlyHex: string, content: string): string {
  return decryptLegacyV2WithKeys(legacyKeysForPeer(privateKey, peerXOnlyHex), content);
}

/** Encrypt with the native Bitchat legacy v2 framing (even-Y peer parity, matching native encrypt). */
export function encryptLegacyV2(privateKey: Uint8Array, peerXOnlyHex: string, plaintext: string): string {
  const keys = legacyKeysForPeer(privateKey, peerXOnlyHex);
  const key = keys[0]!;
  const nonce = randomBytes(24);
  const encrypted = xchacha20poly1305(key, nonce).encrypt(utf8Bytes(plaintext));
  const combined = new Uint8Array(24 + encrypted.length);
  combined.set(nonce, 0);
  combined.set(encrypted, 24);
  return `v2:${bytesToBase64Url(combined)}`;
}

/** Backwards-compatible test alias. */
export const encryptLegacyV2ForTests = encryptLegacyV2;

export function testOnlyHex(bytes: Uint8Array): string {
  return bytesToHexString(bytes);
}
