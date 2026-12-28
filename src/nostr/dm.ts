import { finalizeEvent, generateSecretKey, getEventHash, getPublicKey, verifyEvent, type Event, type UnsignedEvent } from 'nostr-tools/pure';
import * as nip44 from 'nostr-tools/nip44';
import { DEFAULTS, KINDS } from '../config';
import type { DmConversation, DmMessage, LegacyEncryptCapable, LegacyDecryptCapable, Signer } from '../types';
import { bytesToHexString, isValidPubkeyHex, randomBytes, randomPastTimestamp, safeJsonParse, utf8Len } from '../utils';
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

async function buildBitchatLegacyEmbeddedPeerWrap(
  embeddedText: string,
  tlvMessageId: string,
  createdAt: number,
  signer: Signer,
  me: string,
  peer: string,
): Promise<Event | null> {
  if (!embeddedText || !tlvMessageId) return null;
  const legacySigner = signer as Partial<LegacyEncryptCapable>;
  if (typeof legacySigner.encryptLegacyV2 !== 'function') return null;
  let embedded: string | null;
  try {
    const embeddedMod = await import('./embedded');
    embedded = embeddedMod.encodeBitchatEmbedded(embeddedText, { messageId: tlvMessageId, timestampMs: createdAt * 1000 });
  } catch {
    return null;
  }
  if (!embedded) return null;
  const legacyRumor = buildRumor(me, KINDS.dm, [], embedded, createdAt);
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

/**
 * Build the Bitchat/glub-compatible legacy v2 peer wrap for a kind-14 text DM.
 * Deployed glub.chat and older Bitchat geohash-DM clients only decrypt legacy `v2:` envelopes
 * whose rumor content is an embedded `bitchat1:` packet with empty inner tags. The embedded TLV
 * message id matches the shared standard message alias (x tag / standard rumor id) so clients
 * that accept both formats reference the same id for reactions. Only local keys can derive the
 * XChaCha ECDH key; remote signers skip this wrap.
 */
export async function buildBitchatLegacyPeerWrap(
  rumor: Rumor,
  signer: Signer,
  me: string,
  peer: string,
  opts: { messageId?: string } = {},
): Promise<Event | null> {
  if (rumor.kind !== KINDS.dm) return null;
  if (utf8Len(rumor.content) > 255) return null;
  return buildBitchatLegacyEmbeddedPeerWrap(rumor.content, opts.messageId ?? rumor.id, rumor.created_at, signer, me, peer);
}

/**
 * Build the Bitchat/glub/NYM legacy v2 peer wrap for a compact `[react:<id8>:<emoji>]`
 * control message. glub and Bitchat treat DM reactions as ordinary text controls; NYM
 * accepts them from verified Bitchat-format envelopes as a toggle as well.
 */
export async function buildBitchatLegacyControlPeerWrap(
  controlText: string,
  messageId: string,
  signer: Signer,
  me: string,
  peer: string,
  createdAt = Math.floor(Date.now() / 1000),
): Promise<Event | null> {
  if (utf8Len(controlText) > 255) return null;
  return buildBitchatLegacyEmbeddedPeerWrap(controlText, messageId, createdAt, signer, me, peer);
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
    // Target-author `p` tags on DM reactions can name only the sender (for example a
    // reaction to one's own message), so accept any p tags restricted to me + author.
    const thirdParties = pTags.filter((p) => p !== me && p !== rumor.pubkey);
    if (thirdParties.length > 0) return null;
  }
  return { peer: rumor.pubkey, selfCopy: false };
}

export function wrapTimingSanity(createdAt: number): boolean {
  return Number.isInteger(createdAt) && createdAt > 0 && createdAt <= Math.floor(Date.now() / 1000) + 900;
}

/** Decode a Bitchat embedded DM payload, preserving its TLV message id. */
export async function decodeEmbeddedDmPayload(content: string): Promise<{ content: string; messageId?: string } | null> {
  if (!content.startsWith('bitchat1:')) return { content };
  try {
    const embedded = await import('./embedded');
    const decoded = await embedded.decodeBitchatEmbeddedPacket(content);
    if (!decoded) return null;
    return { content: decoded.content, messageId: decoded.messageId };
  } catch {
    return null;
  }
}

// ───────────────────────────── DM reaction interop state ─────────────────────────────

export interface DmReactionTrack {
  /** Compact `[react:...]` control message ids (odd count = active toggle). */
  compactIds: Set<string>;
  /** Latest explicit NIP-25 kind-7 reaction state, which takes precedence when present. */
  standardAction?: 'add' | 'remove';
  standardTs?: number;
  standardId?: string;
}

export interface DmPendingReactionOp {
  peer: string;
  target: string;
  mode: 'standard' | 'compact';
  sender: string;
  emoji: string;
  id: string;
  action?: 'add' | 'remove';
  created_at: number;
}

/**
 * Tracks cross-client DM reactions: NYM explicit kind-7 add/remove reactions (targeted
 * by x/NYM id or rumor id), Bitchat/glub compact toggles (targeted by message-id prefix,
 * usually their TLV id), dual copies from the same actor, and controls that arrive before
 * their target message. Kept in the lazy DM chunk to stay out of the initial bundle.
 */
export class DmReactionStore {
  private tracks = new WeakMap<DmMessage, Map<string, DmReactionTrack>>();
  private pending: DmPendingReactionOp[] = [];

  constructor(
    private readonly onChange: (peer: string, msg: DmMessage, sender: string, emoji: string, active: boolean) => void,
  ) {}

  reset(): void {
    this.tracks = new WeakMap();
    this.pending = [];
  }

  private key(sender: string, emoji: string): string {
    return `${sender.toLowerCase()}|${emoji}`;
  }

  private trackFor(msg: DmMessage, sender: string, emoji: string): DmReactionTrack {
    let tracks = this.tracks.get(msg);
    if (!tracks) {
      tracks = new Map();
      this.tracks.set(msg, tracks);
    }
    const key = this.key(sender, emoji);
    let track = tracks.get(key);
    if (!track) {
      track = { compactIds: new Set() };
      tracks.set(key, track);
    }
    return track;
  }

  aliases(msg: DmMessage): string[] {
    const out = new Set<string>();
    const add = (value: string | undefined): void => {
      const v = value?.trim().toLowerCase();
      if (v) out.add(v);
    };
    add(msg.id);
    add(msg.nymMessageId);
    add(msg.bitchatMessageId);
    for (const a of msg.aliases ?? []) add(a);
    return [...out];
  }

  matchesTarget(msg: DmMessage, target: string, mode: 'exact' | 'prefix'): boolean {
    const t = target.trim().toLowerCase();
    if (!t) return false;
    for (const alias of this.aliases(msg)) {
      if (mode === 'prefix' ? alias.startsWith(t) : alias === t) return true;
    }
    return false;
  }

  findMessage(conv: DmConversation, target: string, mode: 'exact' | 'prefix'): DmMessage | null {
    const t = target.trim().toLowerCase();
    if (!t) return null;
    let prefixMatch: DmMessage | null = null;
    for (const id of conv.order) {
      const msg = conv.messages.get(id);
      if (!msg) continue;
      for (const alias of this.aliases(msg)) {
        if (mode === 'prefix') {
          if (alias.startsWith(t)) {
            if (!prefixMatch || msg.created_at > prefixMatch.created_at) prefixMatch = msg;
            break;
          }
        } else if (alias === t) {
          return msg;
        }
      }
    }
    return mode === 'prefix' ? prefixMatch : null;
  }

  private setPresence(msg: DmMessage, sender: string, emoji: string, reactionId: string | null): void {
    const pk = sender.toLowerCase();
    let map = msg.reactions.byContent.get(emoji);
    if (reactionId === null) {
      if (!map) return;
      const prev = map.get(pk);
      if (prev === undefined) return;
      map.delete(pk);
      msg.reactions.eventIds.delete(prev);
      if (!map.size) msg.reactions.byContent.delete(emoji);
      return;
    }
    if (!map) {
      map = new Map();
      msg.reactions.byContent.set(emoji, map);
    }
    const prev = map.get(pk);
    if (prev && prev !== reactionId) msg.reactions.eventIds.delete(prev);
    map.set(pk, reactionId);
    msg.reactions.eventIds.add(reactionId);
  }

  private sync(peer: string, msg: DmMessage, sender: string, emoji: string, track: DmReactionTrack): void {
    const pk = sender.toLowerCase();
    const active = track.standardAction !== undefined ? track.standardAction === 'add' : track.compactIds.size % 2 === 1;
    let reactionId: string | null = null;
    if (active) {
      if (track.standardAction === 'add' && track.standardId) {
        reactionId = track.standardId;
      } else {
        const ids = [...track.compactIds];
        reactionId = ids[ids.length - 1] ?? track.standardId ?? `${msg.id}:${pk}:${emoji}`;
      }
    }
    this.setPresence(msg, pk, emoji, reactionId);
    this.onChange(peer, msg, pk, emoji, active);
  }

  private queue(op: DmPendingReactionOp): void {
    if (this.pending.some((p) => p.peer === op.peer && p.mode === op.mode && p.id === op.id)) return;
    if (this.pending.length >= DEFAULTS.maxPendingReactions) return;
    this.pending.push(op);
  }

  applyStandard(
    conv: DmConversation | undefined,
    peer: string,
    targetId: string,
    emoji: string,
    sender: string,
    reactionId: string,
    action: 'add' | 'remove',
    createdAt: number,
  ): void {
    const msg = conv ? this.findMessage(conv, targetId, 'exact') : null;
    if (!msg) {
      this.queue({ peer, target: targetId, mode: 'standard', sender, emoji, id: reactionId, action, created_at: createdAt });
      return;
    }
    this.applyStandardMessage(peer, msg, emoji, sender, reactionId, action, createdAt);
  }

  private applyStandardMessage(
    peer: string,
    msg: DmMessage,
    emoji: string,
    sender: string,
    reactionId: string,
    action: 'add' | 'remove',
    createdAt: number,
  ): void {
    const pk = sender.toLowerCase();
    const track = this.trackFor(msg, pk, emoji);
    if (track.standardTs !== undefined && createdAt < track.standardTs) return;
    if (track.standardTs === createdAt && action === 'add' && track.standardAction === 'remove') return;
    track.standardTs = createdAt;
    track.standardAction = action;
    track.standardId = reactionId;
    this.sync(peer, msg, pk, emoji, track);
  }

  applyCompact(
    conv: DmConversation | undefined,
    peer: string,
    targetPrefix: string,
    emoji: string,
    sender: string,
    controlId: string,
    createdAt: number,
  ): void {
    const msg = conv ? this.findMessage(conv, targetPrefix, 'prefix') : null;
    if (!msg) {
      this.queue({ peer, target: targetPrefix, mode: 'compact', sender, emoji, id: controlId, created_at: createdAt });
      return;
    }
    this.applyCompactMessage(peer, msg, emoji, sender, controlId);
  }

  private applyCompactMessage(peer: string, msg: DmMessage, emoji: string, sender: string, controlId: string): void {
    const pk = sender.toLowerCase();
    const track = this.trackFor(msg, pk, emoji);
    if (track.compactIds.has(controlId)) return;
    if (track.compactIds.size >= 1024) return; // preserve parity; bounded per message/emoji/sender
    track.compactIds.add(controlId);
    this.sync(peer, msg, pk, emoji, track);
  }

  standardTimestamp(msg: DmMessage, sender: string, emoji: string): number | undefined {
    return this.tracks.get(msg)?.get(this.key(sender, emoji))?.standardTs;
  }

  /** Apply a locally-sent reaction state after its standard wrap was accepted. */
  applyOwnReaction(peer: string, msg: DmMessage, sender: string, emoji: string, on: boolean, reactionId: string, createdAt: number): void {
    this.applyStandardMessage(peer, msg, emoji, sender, reactionId, on ? 'add' : 'remove', createdAt);
  }

  removeByReactionId(peer: string, reactionId: string, sender: string, conv: DmConversation | undefined): void {
    if (!conv) return;
    const pk = sender.toLowerCase();
    for (const msg of conv.messages.values()) {
      const tracks = this.tracks.get(msg);
      if (tracks) {
        for (const [key, track] of tracks) {
          if (!key.startsWith(`${pk}|`)) continue;
          if (track.standardId !== reactionId) continue;
          const emoji = key.slice(pk.length + 1);
          track.standardAction = 'remove';
          this.sync(peer, msg, pk, emoji, track);
          return;
        }
      }
      for (const [emoji, map] of [...msg.reactions.byContent]) {
        if (map.get(pk) !== reactionId) continue;
        const track = tracks?.get(this.key(pk, emoji));
        if (track) {
          track.standardAction = 'remove';
          track.standardId = reactionId;
          this.sync(peer, msg, pk, emoji, track);
        } else {
          this.setPresence(msg, pk, emoji, null);
          this.onChange(peer, msg, pk, emoji, false);
        }
        return;
      }
    }
  }

  findExistingForText(
    conv: DmConversation,
    p: { id: string; sender: string; fromMe: boolean; created_at: number; content: string; nymMessageId?: string; bitchatMessageId?: string },
    aliases: string[],
  ): DmMessage | null {
    for (const alias of aliases) {
      const existing = this.findMessage(conv, alias, 'exact');
      if (existing) return existing;
    }
    if (!p.content || (!p.nymMessageId && !p.bitchatMessageId)) return null;
    // NYM dual-sends a standard `x`-tagged copy and a legacy bitchat copy for Bitchat peers.
    for (const msg of conv.messages.values()) {
      if (msg.fromMe !== p.fromMe || msg.sender !== p.sender || msg.content !== p.content) continue;
      if (Math.abs(msg.created_at - p.created_at) > 2) continue;
      if ((msg.nymMessageId && p.bitchatMessageId) || (msg.bitchatMessageId && p.nymMessageId)) return msg;
    }
    return null;
  }

  resolveForMessage(peer: string, msg: DmMessage): void {
    if (!this.pending.length) return;
    const rest: DmPendingReactionOp[] = [];
    for (const op of this.pending) {
      if (op.peer === peer && this.matchesTarget(msg, op.target, op.mode === 'compact' ? 'prefix' : 'exact')) {
        if (op.mode === 'compact') this.applyCompactMessage(peer, msg, op.emoji, op.sender, op.id);
        else this.applyStandardMessage(peer, msg, op.emoji, op.sender, op.id, op.action ?? 'add', op.created_at);
      } else {
        rest.push(op);
      }
    }
    this.pending = rest;
  }

  mergeAliases(msg: DmMessage, aliases: string[], nymMessageId?: string, bitchatMessageId?: string): void {
    const set = new Set(msg.aliases ?? []);
    for (const a of aliases) if (a) set.add(a);
    set.delete(msg.id);
    msg.aliases = [...set];
    if (nymMessageId && !msg.nymMessageId) msg.nymMessageId = nymMessageId;
    if (bitchatMessageId && !msg.bitchatMessageId) msg.bitchatMessageId = bitchatMessageId;
  }

  addAliases(msg: DmMessage, aliases: (string | undefined)[]): void {
    const set = new Set(msg.aliases ?? []);
    for (const a of aliases) if (a) set.add(a);
    set.delete(msg.id);
    msg.aliases = [...set];
  }
}

export interface DmReactionPlan {
  /** Target id for NIP-17 kind-7 reactions (NYM renders x-tagged messages by x id). */
  target: string;
  /** Compact `[react:<short>:<emoji>]` control text for Bitchat/glub. */
  compactText: string;
  /** Whether the legacy compact control should accompany the kind-7 reaction. */
  compactAllowed: boolean;
}

export function dmReactionPlan(conv: DmConversation | undefined, msg: DmMessage, emoji: string): DmReactionPlan {
  const target = msg.nymMessageId ?? msg.id;
  const compactTarget = msg.nymMessageId ?? msg.bitchatMessageId ?? msg.id;
  const peerNym = [...(conv?.messages.values() ?? [])].some((m) => !m.fromMe && m.sender === msg.peer && !!m.nymMessageId);
  return {
    target,
    compactText: `[react:${compactTarget.slice(0, 8)}:${emoji}]`,
    // NYM's standard kind-7 already works on x-tagged messages; a parallel compact
    // toggle would desync NYM's Bitchat parity marker. Keep compact for legacy-only
    // targets and for non-NYM/unknown peers.
    compactAllowed: !peerNym || !msg.nymMessageId,
  };
}

export function buildDmReactionRumor(
  me: string,
  target: string,
  targetAuthor: string,
  emoji: string,
  remove: boolean,
  createdAt: number,
): Rumor {
  const tags: string[][] = [['e', target], ['p', targetAuthor], ['k', String(KINDS.giftWrap)]];
  if (remove) tags.push(['action', 'remove']);
  tags.push(['client', 'heaven']);
  return buildRumor(me, KINDS.reaction, tags, emoji, createdAt);
}

export function buildDmReactionDeleteRumor(me: string, reactionId: string, peer: string, createdAt: number): Rumor {
  return buildRumor(me, KINDS.delete, [['e', reactionId], ['p', peer], ['client', 'heaven']], '', createdAt);
}

/** Bitchat/glub-style uppercase UUID message/control id. */
export function randomUuidUpper(): string {
  const b = randomBytes(16);
  b[6] = (b[6]! & 0x0f) | 0x40;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const hex = bytesToHexString(b).toUpperCase();
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
