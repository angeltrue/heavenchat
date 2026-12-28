import { finalizeEvent, generateSecretKey, getEventHash, getPublicKey, verifyEvent, type Event, type UnsignedEvent } from 'nostr-tools/pure';
import * as nip44 from 'nostr-tools/nip44';
import { DEFAULTS, KINDS } from '../config';
import type { LegacyEncryptCapable, LegacyDecryptCapable, Signer } from '../types';
import { isValidPubkeyHex, randomPastTimestamp, safeJsonParse, utf8Len } from '../utils';
import { validateEventShape, validateRumorObject, tagValues } from './validate';
import { minePowTag, MiningCancelledError } from './powCore';

export interface Rumor extends UnsignedEvent {
  id: string;
}

export interface BuiltWraps {
  rumor: Rumor;
  peerWrap: Event;
  selfWrap: Event;
}

export function buildRumor(me: string, kind: number, tags: string[][], content: string, createdAt = Math.floor(Date.now() / 1000)): Rumor {
  const base: UnsignedEvent = { pubkey: me, created_at: createdAt, kind, tags, content };
  const id = getEventHash(base);
  return { ...base, id };
}

function localEncrypt(secretKey: Uint8Array, peerPubkey: string, plaintext: string): string {
  const key = nip44.v2.utils.getConversationKey(secretKey, peerPubkey);
  try {
    return nip44.v2.encrypt(plaintext, key);
  } finally {
    key.fill(0);
  }
}

export async function createSealFor(rumor: Rumor, signer: Signer, recipientWrapPubkey: string): Promise<Event> {
  const content = await signer.nip44Encrypt(recipientWrapPubkey, JSON.stringify(rumor));
  const template = {
    kind: KINDS.seal,
    created_at: randomPastTimestamp(DEFAULTS.dmTimestampSkewSecs),
    tags: [] as string[][],
    content,
  };
  return signer.signEvent(template);
}

/** Mine and sign a kind-1059 wrap around an existing kind-13 seal. Only the one-time wrap key and ciphertext touch PoW mining. */
export async function wrapSeal(seal: Event, recipientPubkey: string, powBits: number): Promise<Event> {
  const wrapKey = generateSecretKey();
  try {
    const wrapPubkey = getPublicKey(wrapKey);
    const content = localEncrypt(wrapKey, recipientPubkey, JSON.stringify(seal));
    const createdAt = randomPastTimestamp(DEFAULTS.dmTimestampSkewSecs);
    // Strict two-element p tag: several deployed NIP-17 clients validate the outer wrap
    // as [["p", recipient]] and reject optional relay hints / extra elements.
    const baseTags: string[][] = [['p', recipientPubkey]];
    let nonceTag: string[] | null = null;
    if (powBits > 0) {
      const handle = minePowTag(
        { pubkey: wrapPubkey, created_at: createdAt, kind: KINDS.giftWrap, tags: baseTags, content },
        powBits,
      );
      try {
        nonceTag = await handle.promise;
      } catch (err) {
        if (err instanceof MiningCancelledError) throw err;
        throw new Error('Proof-of-work mining failed for the gift wrap.');
      }
    }
    const tags = nonceTag ? [...baseTags, nonceTag] : baseTags;
    return finalizeEvent({ kind: KINDS.giftWrap, created_at: createdAt, tags, content }, wrapKey) as Event;
  } finally {
    wrapKey.fill(0);
  }
}

/** Build the peer and self NIP-17 wraps for a single rumor. */
export async function buildWrapsForRumor(
  rumor: Rumor,
  signer: Signer,
  me: string,
  peer: string,
  powBits: number,
): Promise<BuiltWraps> {
  const peerSeal = await createSealFor(rumor, signer, peer);
  const selfSeal = await createSealFor(rumor, signer, me);
  const peerWrap = await wrapSeal(peerSeal, peer, powBits);
  const selfWrap = await wrapSeal(selfSeal, me, powBits);
  return { rumor, peerWrap, selfWrap };
}

/**
 * Build the Bitchat/glub-compatible legacy v2 peer wrap for a kind-14 text DM.
 * Deployed glub.chat and older Bitchat geohash-DM clients only decrypt legacy `v2:` envelopes
 * whose rumor content is an embedded `bitchat1:` packet with empty inner tags. The embedded TLV
 * message id is the standard NIP-44 rumor id, so clients that accept both formats dedupe them.
 * Only local keys can derive the XChaCha ECDH key; remote signers skip this wrap.
 */
export async function buildBitchatLegacyPeerWrap(rumor: Rumor, signer: Signer, me: string, peer: string): Promise<Event | null> {
  if (rumor.kind !== KINDS.dm) return null;
  if (utf8Len(rumor.content) > 255) return null;
  const legacySigner = signer as Partial<LegacyEncryptCapable>;
  if (typeof legacySigner.encryptLegacyV2 !== 'function') return null;
  let embedded: string | null;
  try {
    const embeddedMod = await import('./embedded');
    embedded = embeddedMod.encodeBitchatEmbedded(rumor.content, { messageId: rumor.id, timestampMs: rumor.created_at * 1000 });
  } catch {
    return null;
  }
  if (!embedded) return null;
  const legacyRumor = buildRumor(me, KINDS.dm, [], embedded, rumor.created_at);
  const sealContent = await legacySigner.encryptLegacyV2(peer, JSON.stringify(legacyRumor));
  const seal = await signer.signEvent({
    kind: KINDS.seal,
    created_at: randomPastTimestamp(DEFAULTS.dmTimestampSkewSecs),
    tags: [],
    content: sealContent,
  });
  const legacyMod = await import('./legacyV2');
  const wrapKey = generateSecretKey();
  try {
    const wrapContent = legacyMod.encryptLegacyV2(wrapKey, peer, JSON.stringify(seal));
    // Legacy v2 wraps must contain exactly one two-element p tag (Bitchat checks exact equality).
    return finalizeEvent(
      {
        kind: KINDS.giftWrap,
        created_at: randomPastTimestamp(DEFAULTS.dmTimestampSkewSecs),
        tags: [['p', peer]],
        content: wrapContent,
      },
      wrapKey,
    ) as Event;
  } finally {
    wrapKey.fill(0);
  }
}

/** Decrypt the standard NIP-17 layers and validate wrapper, seal and rumor authentication. */
export async function unwrapStandardWrap(wrap: Event, signer: Signer, me: string): Promise<{ rumor: Rumor; seal: Event }> {
  if (wrap.kind !== KINDS.giftWrap) throw new Error('Not a gift wrap');
  if (wrap.content.startsWith('v2:')) throw new Error('Legacy v2 envelope is not standard NIP-17');
  const pTags = tagValues(wrap.tags, 'p');
  if (!pTags.length || pTags.some((p) => p !== me)) throw new Error('Gift wrap is not addressed exclusively to this identity');
  if (utf8Len(wrap.content) > 100_000) throw new Error('Gift wrap ciphertext too large');
  let sealRaw: unknown;
  try {
    sealRaw = safeJsonParse(await signer.nip44Decrypt(wrap.pubkey, wrap.content));
  } catch {
    throw new Error('Could not decrypt gift wrap');
  }
  const seal = validateEventShape(sealRaw, {
    maxContentChars: 100_000,
    maxContentBytes: 100_000,
    checkFuture: false,
    maxTags: 4,
    maxTagLength: 10,
  });
  if (!seal || seal.kind !== KINDS.seal || seal.tags.length !== 0) throw new Error('Invalid seal');
  if (utf8Len(seal.content) > 100_000) throw new Error('Seal ciphertext too large');
  let rumorRaw: unknown;
  try {
    rumorRaw = safeJsonParse(await signer.nip44Decrypt(seal.pubkey, seal.content));
  } catch {
    throw new Error('Could not decrypt seal');
  }
  const parsed = validateRumorObject(rumorRaw);
  if (!parsed) throw new Error('Invalid rumor');
  const { rumor } = parsed;
  if (seal.pubkey !== rumor.pubkey) throw new Error('Seal signer does not match rumor author');
  return { rumor, seal };
}

/**
 * Decrypt a legacy v2 envelope read-only. Only local keys can do this;
 * remote signers (NIP-46/NIP-07) cannot and the message is ignored.
 */
export async function unwrapLegacyWrap(wrap: Event, signer: Signer, me: string): Promise<{ rumor: Rumor; seal: Event }> {
  const legacy = signer as Partial<LegacyDecryptCapable>;
  if (typeof legacy.decryptLegacyV2 !== 'function') throw new Error('Legacy envelopes need a local key');
  if (wrap.kind !== KINDS.giftWrap || !wrap.content.startsWith('v2:')) throw new Error('Not a legacy envelope');
  if (wrap.tags.length !== 1 || wrap.tags[0]![0] !== 'p' || wrap.tags[0]![1] !== me || wrap.tags[0]!.length !== 2) {
    throw new Error('Legacy gift wrap must have exactly one p tag for the recipient');
  }
  if (!verifyEvent(wrap)) throw new Error('Invalid legacy wrap signature');
  let sealRaw: unknown;
  try {
    sealRaw = safeJsonParse(await legacy.decryptLegacyV2(wrap.pubkey, wrap.content));
  } catch {
    throw new Error('Could not decrypt legacy wrap');
  }
  const seal = validateEventShape(sealRaw, {
    maxContentChars: 100_000,
    maxContentBytes: 100_000,
    checkFuture: false,
    maxTags: 2,
    maxTagLength: 10,
  });
  if (!seal || seal.kind !== KINDS.seal || seal.tags.length !== 0 || !seal.content.startsWith('v2:')) throw new Error('Invalid legacy seal');
  let rumorRaw: unknown;
  try {
    rumorRaw = safeJsonParse(await legacy.decryptLegacyV2(seal.pubkey, seal.content));
  } catch {
    throw new Error('Could not decrypt legacy seal');
  }
  const parsed = validateRumorObject(rumorRaw);
  if (!parsed) throw new Error('Invalid legacy rumor');
  const { rumor } = parsed;
  if (seal.pubkey !== rumor.pubkey) throw new Error('Seal signer does not match rumor author');
  // Legacy inner tags are either empty or exactly [["p", recipient]].
  const tags = rumor.tags;
  if (!(tags.length === 0 || (tags.length === 1 && tags[0]!.length === 2 && tags[0]![0] === 'p' && tags[0]![1] === me))) {
    throw new Error('Unsupported legacy inner tags');
  }
  return { rumor, seal };
}

export interface ParticipantInfo {
  peer: string;
  selfCopy: boolean;
}

/**
 * 1:1 participant rules, tolerant of empty inner tags for non-self messages.
 * - Self-copy: exactly one other p-tagged peer.
 * - Remote message: p tags optional; if present must include self and no third party.
 */
export function participantForRumor(rumor: Rumor, me: string): ParticipantInfo | null {
  const rawPTags = rumor.tags.filter((t) => t[0] === 'p');
  const pTags: string[] = [];
  for (const t of rawPTags) {
    if (typeof t[1] !== 'string' || !isValidPubkeyHex(t[1])) return null;
    if (!pTags.includes(t[1])) pTags.push(t[1]);
  }
  if (rumor.pubkey === me) {
    const others = pTags.filter((p) => p !== me);
    if (others.length !== 1) return null;
    return { peer: others[0]!, selfCopy: true };
  }
  if (pTags.length > 0) {
    if (!pTags.includes(me)) return null;
    const thirdParties = pTags.filter((p) => p !== me && p !== rumor.pubkey);
    if (thirdParties.length > 0) return null;
  }
  return { peer: rumor.pubkey, selfCopy: false };
}

export function wrapTimingSanity(createdAt: number): boolean {
  return Number.isInteger(createdAt) && createdAt > 0 && createdAt <= Math.floor(Date.now() / 1000) + 900;
}
