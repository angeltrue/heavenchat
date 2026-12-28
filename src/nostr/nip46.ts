import { BunkerSigner, createNostrConnectURI } from 'nostr-tools/nip46';
import { generateSecretKey, getPublicKey, type Event } from 'nostr-tools/pure';
import { NIP46_PERMS } from '../config';
import type { Signer, SignerKind } from '../types';
import { validateSignedEventForTemplate } from './validate';
import { bytesToBase64Url, isHttpsUrl, isValidPubkeyHex, normalizeRelayUrl, randomBytes, utf8Len } from '../utils';

interface EventTemplateLike {
  kind: number;
  created_at: number;
  tags: string[][];
  content: string;
}

export interface BunkerToken {
  remotePubkey: string;
  relays: string[];
  secret: string | null;
}

export function parseBunkerToken(token: string): BunkerToken | null {
  const t = token.trim();
  if (!t || t.length > 4000) return null;
  let u: URL;
  try {
    u = new URL(t);
  } catch {
    return null;
  }
  if (u.protocol !== 'bunker:') return null;
  const remotePubkey = u.hostname.toLowerCase();
  if (!isValidPubkeyHex(remotePubkey)) return null;
  const relays: string[] = [];
  for (const raw of u.searchParams.getAll('relay')) {
    const n = normalizeRelayUrl(raw, false);
    if (n && !relays.includes(n)) relays.push(n);
  }
  if (!relays.length || relays.length > 8) return null;
  const secret = u.searchParams.get('secret');
  return { remotePubkey, relays, secret: secret && secret.length <= 500 ? secret : null };
}

function authCallback(onAuthUrl: ((url: string) => void) | undefined): (url: string) => void {
  return (url: string) => {
    if (typeof url !== 'string') return;
    if (isHttpsUrl(url, false)) onAuthUrl?.(url);
  };
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => window.setTimeout(resolve, ms));

export class Nip46Signer implements Signer {
  readonly kind: SignerKind = 'nip46';
  private closed = false;

  constructor(
    private inner: BunkerSigner,
    private clientSecretKey: Uint8Array,
    private userPubkey: string,
  ) {}

  async getPublicKey(): Promise<string> {
    if (this.closed) throw new Error('Remote signer session is closed.');
    return this.userPubkey;
  }

  async signEvent(template: EventTemplateLike): Promise<Event> {
    if (this.closed) throw new Error('Remote signer session is closed.');
    let raw: unknown;
    try {
      raw = await this.inner.signEvent(template);
    } catch {
      throw new Error('Remote signer did not sign the event (rejected, cancelled, or timed out).');
    }
    const valid = validateSignedEventForTemplate(raw, template, this.userPubkey);
    if (!valid) throw new Error('Remote signer returned an invalid or altered event. Rejected.');
    return valid;
  }

  async nip44Encrypt(peerPubkey: string, plaintext: string): Promise<string> {
    if (this.closed) throw new Error('Remote signer session is closed.');
    let out: unknown;
    try {
      out = await this.inner.nip44Encrypt(peerPubkey, plaintext);
    } catch {
      throw new Error('Remote signer could not encrypt (NIP-44 unavailable or denied).');
    }
    if (typeof out !== 'string' || !out || out.length > 120_000) throw new Error('Remote signer returned invalid encryption.');
    return out;
  }

  async nip44Decrypt(peerPubkey: string, ciphertext: string): Promise<string> {
    if (this.closed) throw new Error('Remote signer session is closed.');
    if (utf8Len(ciphertext) > 120_000) throw new Error('Ciphertext too large');
    let out: unknown;
    try {
      out = await this.inner.nip44Decrypt(peerPubkey, ciphertext);
    } catch {
      throw new Error('Remote signer could not decrypt (NIP-44 unavailable or denied).');
    }
    if (typeof out !== 'string' || utf8Len(out) > 200_000) throw new Error('Remote signer returned invalid decryption.');
    return out;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.clientSecretKey.fill(0);
    try {
      await Promise.race([this.inner.logout().catch(() => undefined), wait(800)]);
    } catch {
      // best effort
    }
    try {
      await this.inner.close();
    } catch {
      // ignore
    }
  }
}

function friendly(stage: string): string {
  if (stage === 'token') return 'That does not look like a valid bunker:// token. Paste the full token from your signer.';
  if (stage === 'timeout') return 'The remote signer did not respond in time. Check that it is online and try again.';
  return 'Remote signer connection failed. Check the token/extension, approve the request, and try again.';
}

export async function createBunkerNip46(
  token: string,
  onAuthUrl?: (url: string) => void,
): Promise<Nip46Signer> {
  const parsed = parseBunkerToken(token);
  if (!parsed) throw new Error(friendly('token'));
  const clientSecretKey = generateSecretKey();
  try {
    const signer = BunkerSigner.fromBunker(
      clientSecretKey,
      { pubkey: parsed.remotePubkey, relays: parsed.relays, secret: parsed.secret },
      { timeout: 120_000, authTimeout: 180_000, onauth: authCallback(onAuthUrl) },
    );
    try {
      await signer.connect({ name: 'heaven' }, NIP46_PERMS);
    } catch (err) {
      try {
        await signer.close();
      } catch {
        // ignore
      }
      if (err instanceof Error && /timeout|timed out/i.test(err.message)) throw new Error(friendly('timeout'));
      throw err;
    }
    try {
      await signer.switchRelays();
    } catch {
      // optional optimization
    }
    let pubkey: string;
    try {
      pubkey = await signer.getPublicKey();
    } catch {
      try {
        await signer.close();
      } catch {
        // ignore
      }
      throw new Error('Remote signer connected but did not reveal a user public key.');
    }
    if (!isValidPubkeyHex(pubkey)) {
      try {
        await signer.close();
      } catch {
        // ignore
      }
      throw new Error('Remote signer returned an invalid user public key.');
    }
    return new Nip46Signer(signer, clientSecretKey, pubkey);
  } catch (err) {
    clientSecretKey.fill(0);
    if (err instanceof Error && (err.message.startsWith('That does not look') || err.message.startsWith('The remote') || err.message.startsWith('Remote signer'))) throw err;
    throw new Error(friendly('connect'));
  }
}

export interface NostrConnectSession {
  uri: string;
  wait(onAuthUrl: (url: string) => void, signal?: AbortSignal): Promise<Nip46Signer>;
  destroy(): void;
}

export function createNostrConnectSession(relaysInput: string[]): NostrConnectSession {
  const relays: string[] = [];
  for (const raw of relaysInput) {
    const n = normalizeRelayUrl(raw, false);
    if (n && !relays.includes(n)) relays.push(n);
  }
  if (!relays.length) throw new Error('Add at least one relay in Settings before creating a remote-signer request.');
  const clientSecretKey = generateSecretKey();
  const secret = bytesToBase64Url(randomBytes(16));
  const clientPubkey = getPublicKey(clientSecretKey);
  const uri = createNostrConnectURI({
    clientPubkey,
    relays,
    secret,
    perms: NIP46_PERMS,
    name: 'heaven',
  });
  let destroyed = false;
  return {
    uri,
    destroy() {
      destroyed = true;
      clientSecretKey.fill(0);
    },
    async wait(onAuthUrl, signal) {
      if (destroyed) throw new Error('Connection request was cancelled.');
      try {
        const timeoutSignal = AbortSignal.timeout(120_000);
        const combined = signal && typeof AbortSignal.any === 'function' ? AbortSignal.any([signal, timeoutSignal]) : (signal ?? timeoutSignal);
        const signer = await BunkerSigner.fromURI(
          clientSecretKey,
          uri,
          { timeout: 120_000, authTimeout: 180_000, onauth: authCallback(onAuthUrl) },
          combined,
        );
        try {
          await signer.switchRelays();
        } catch {
          // optional
        }
        let pubkey: string;
        try {
          pubkey = await signer.getPublicKey();
        } catch {
          try {
            await signer.close();
          } catch {
            // ignore
          }
          throw new Error('Remote signer connected but did not reveal a user public key.');
        }
        if (!isValidPubkeyHex(pubkey)) {
          try {
            await signer.close();
          } catch {
            // ignore
          }
          throw new Error('Remote signer returned an invalid user public key.');
        }
        return new Nip46Signer(signer, clientSecretKey, pubkey);
      } catch (err) {
        if (err instanceof Error && err.message.startsWith('Remote signer')) throw err;
        if (signal?.aborted) throw new Error('Connection request was cancelled.');
        if (err instanceof Error && /timeout|timed out|abort/i.test(err.message)) throw new Error(friendly('timeout'));
        throw new Error(friendly('connect'));
      }
    },
  };
}

export function decodeNostrConnectSecret(uri: string): string | null {
  try {
    const u = new URL(uri);
    if (u.protocol !== 'nostrconnect:') return null;
    return u.searchParams.get('secret');
  } catch {
    return null;
  }
}
