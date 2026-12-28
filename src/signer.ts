import { finalizeEvent, generateSecretKey, getPublicKey, type Event } from 'nostr-tools/pure';
import * as nip19 from 'nostr-tools/nip19';
import * as nip44 from 'nostr-tools/nip44';
import type { LegacyDecryptCapable, LegacyEncryptCapable, Signer, SignerKind } from './types';
import { DEFAULTS } from './config';
import { validateSignedEventForTemplate } from './nostr/validate';
import { deriveGeohashIdentity } from './nostr/geohashChat';
import { hexToUint8, isValidPubkeyHex, nowSec, utf8Len } from './utils';

interface EventTemplateLike {
  kind: number;
  created_at: number;
  tags: string[][];
  content: string;
}

export interface ParsedSecretKey {
  secretKey: Uint8Array;
  pubkey: string;
  npub: string;
  nsec: string;
}

export function parseSecretKey(input: string): ParsedSecretKey | null {
  const s = input.trim();
  if (!s) return null;
  let bytes: Uint8Array | null = null;
  if (/^[0-9a-fA-F]{64}$/.test(s)) {
    try {
      bytes = hexToUint8(s.toLowerCase());
    } catch {
      return null;
    }
  } else if (s.startsWith('nsec1')) {
    try {
      const decoded = nip19.decode(s as `nsec1${string}`);
      if (decoded.type === 'nsec' && decoded.data instanceof Uint8Array && decoded.data.length === 32) bytes = new Uint8Array(decoded.data);
    } catch {
      return null;
    }
  }
  if (!bytes || bytes.length !== 32) return null;
  // Reject zero/out-of-range keys: getPublicKey throws for invalid scalars.
  let pubkey: string;
  try {
    pubkey = getPublicKey(bytes);
  } catch {
    bytes.fill(0);
    return null;
  }
  if (!isValidPubkeyHex(pubkey)) {
    bytes.fill(0);
    return null;
  }
  return { secretKey: bytes, pubkey, npub: nip19.npubEncode(pubkey), nsec: nip19.nsecEncode(bytes) };
}

export function generateKeyBundle(): ParsedSecretKey {
  const secretKey = generateSecretKey();
  const pubkey = getPublicKey(secretKey);
  return { secretKey, pubkey, npub: nip19.npubEncode(pubkey), nsec: nip19.nsecEncode(secretKey) };
}

export interface SecretExportable {
  /** Re-derive the nsec only when the user explicitly asks to reveal/copy it in Settings. */
  exportNsec(): string;
}

export function canExportSecret(signer: Signer): signer is Signer & SecretExportable {
  return typeof (signer as unknown as Partial<SecretExportable>).exportNsec === 'function';
}

export class LocalSigner implements Signer, LegacyDecryptCapable, LegacyEncryptCapable {
  readonly kind: SignerKind;
  private secretKey: Uint8Array | null;
  private readonly publicKey: string;
  private convKeys = new Map<string, Uint8Array>();

  constructor(secretKey: Uint8Array, kind: 'local' | 'generated' = 'local') {
    if (secretKey.length !== 32) throw new Error('Invalid secret key');
    this.secretKey = new Uint8Array(secretKey);
    this.publicKey = getPublicKey(this.secretKey);
    this.kind = kind;
  }

  private key(): Uint8Array {
    if (!this.secretKey) throw new Error('Signer is locked');
    return this.secretKey;
  }

  async getPublicKey(): Promise<string> {
    this.key();
    return this.publicKey;
  }

  get pubkeyHex(): string {
    return this.publicKey;
  }

  /** Synchronous signing for locally-held keys (used by geohash chat). */
  signEventSync(template: EventTemplateLike): Event {
    const signed = finalizeEvent(template, this.key()) as Event;
    const valid = validateSignedEventForTemplate(signed, template, this.publicKey);
    if (!valid) throw new Error('Local signing failed validation');
    return valid;
  }

  async signEvent(template: EventTemplateLike): Promise<Event> {
    return this.signEventSync(template);
  }

  private conversationKey(peerPubkey: string): Uint8Array {
    if (!isValidPubkeyHex(peerPubkey)) throw new Error('Invalid peer public key');
    const cached = this.convKeys.get(peerPubkey);
    if (cached) {
      this.convKeys.delete(peerPubkey);
      this.convKeys.set(peerPubkey, cached);
      return cached;
    }
    const key = nip44.v2.utils.getConversationKey(this.key(), peerPubkey);
    if (this.convKeys.size >= 64) {
      const first = this.convKeys.keys().next();
      if (!first.done) {
        const old = this.convKeys.get(first.value);
        old?.fill(0);
        this.convKeys.delete(first.value);
      }
    }
    this.convKeys.set(peerPubkey, key);
    return key;
  }

  async nip44Encrypt(peerPubkey: string, plaintext: string): Promise<string> {
    const key = this.conversationKey(peerPubkey);
    return nip44.v2.encrypt(plaintext, key);
  }

  async nip44Decrypt(peerPubkey: string, ciphertext: string): Promise<string> {
    if (ciphertext.length > 120_000) throw new Error('Ciphertext too large');
    const key = this.conversationKey(peerPubkey);
    return nip44.v2.decrypt(ciphertext, key);
  }

  async decryptLegacyV2(peerXOnlyPubkey: string, legacyCiphertext: string): Promise<string> {
    const mod = await import('./nostr/legacyV2');
    return mod.decryptLegacyV2(this.key(), peerXOnlyPubkey, legacyCiphertext);
  }

  async encryptLegacyV2(peerXOnlyPubkey: string, plaintext: string): Promise<string> {
    const mod = await import('./nostr/legacyV2');
    return mod.encryptLegacyV2(this.key(), peerXOnlyPubkey, plaintext);
  }

  exportNsec(): string {
    return nip19.nsecEncode(this.key());
  }

  /** Derive a deterministic local signer from this secret key. */
  deriveGeohashSigner(geohash: string): LocalSigner {
    const derived = deriveGeohashIdentity(this.key(), geohash);
    return new LocalSigner(derived.secretKey, 'local');
  }

  async close(): Promise<void> {
    for (const key of this.convKeys.values()) key.fill(0);
    this.convKeys.clear();
    this.secretKey?.fill(0);
    this.secretKey = null;
  }
}

export interface Nip07Provider {
  getPublicKey(): Promise<string>;
  signEvent(template: EventTemplateLike): Promise<unknown>;
  nip44?: {
    encrypt(pubkey: string, plaintext: string): Promise<string>;
    decrypt(pubkey: string, ciphertext: string): Promise<string>;
  };
}

export function getNip07Provider(): Nip07Provider | null {
  try {
    const w = window as unknown as { nostr?: Nip07Provider };
    if (w.nostr && typeof w.nostr.getPublicKey === 'function' && typeof w.nostr.signEvent === 'function') return w.nostr;
  } catch {
    // ignore
  }
  return null;
}

export function nip07HasNip44(): boolean {
  const p = getNip07Provider();
  return !!(p?.nip44 && typeof p.nip44.encrypt === 'function' && typeof p.nip44.decrypt === 'function');
}

export class Nip07Signer implements Signer {
  readonly kind: SignerKind = 'nip07';
  private pubkey: string | null = null;
  constructor(private provider: Nip07Provider) {}

  async getPublicKey(): Promise<string> {
    if (this.pubkey) return this.pubkey;
    let pk: unknown;
    try {
      pk = await this.provider.getPublicKey();
    } catch {
      throw new Error('Extension refused to share your public key. Unlock it and try again.');
    }
    if (typeof pk !== 'string' || !isValidPubkeyHex(pk)) throw new Error('Extension returned an invalid public key.');
    this.pubkey = pk;
    return pk;
  }

  async signEvent(template: EventTemplateLike): Promise<Event> {
    const pubkey = await this.getPublicKey();
    let raw: unknown;
    try {
      raw = await this.provider.signEvent(template);
    } catch {
      throw new Error('Extension rejected the signature request.');
    }
    const valid = validateSignedEventForTemplate(raw, template, pubkey);
    if (!valid) throw new Error('Extension returned an invalid signed event.');
    return valid;
  }

  private nip44Api(): NonNullable<Nip07Provider['nip44']> {
    const api = this.provider.nip44;
    if (!api) throw new Error('This NIP-07 extension does not support NIP-44 encryption, so DMs are disabled.');
    return api;
  }

  async nip44Encrypt(peerPubkey: string, plaintext: string): Promise<string> {
    const out = await this.nip44Api().encrypt(peerPubkey, plaintext);
    if (typeof out !== 'string' || !out) throw new Error('Extension returned invalid encrypted data.');
    return out;
  }

  async nip44Decrypt(peerPubkey: string, ciphertext: string): Promise<string> {
    if (utf8Len(ciphertext) > 120_000) throw new Error('Ciphertext too large');
    const out = await this.nip44Api().decrypt(peerPubkey, ciphertext);
    if (typeof out !== 'string') throw new Error('Extension returned invalid decrypted data.');
    return out;
  }

  async close(): Promise<void> {
    this.pubkey = null;
  }
}

/** Build an unsiged template with current time. */
export function eventTemplate(kind: number, tags: string[][], content: string, createdAt = nowSec()): EventTemplateLike {
  return { kind, created_at: createdAt, tags, content };
}

/** Zeroize range (best effort). */
export function wipeBytes(bytes: Uint8Array | null): void {
  if (bytes) bytes.fill(0);
}

/** Exposed for tests and UI copy: default PoW is 12 bits. */
export const DEFAULT_POW_BITS = DEFAULTS.pow.publicMine;
