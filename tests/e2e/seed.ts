import { finalizeEvent, generateSecretKey, getEventHash, getPublicKey, type Event, type UnsignedEvent } from 'nostr-tools/pure';
import * as nip19 from 'nostr-tools/nip19';
import * as nip44 from 'nostr-tools/nip44';
import { hexToBytes } from '@noble/hashes/utils.js';
import { minePowCore } from '../../src/nostr/powCore';
import { decryptLegacyV2, encryptLegacyV2 } from '../../src/nostr/legacyV2';
import { encodeBitchatEmbedded } from '../../src/nostr/embedded';

export interface SeedIdentity {
  sk: Uint8Array;
  pk: string;
  npub: string;
  nsec: string;
  hexSk: string;
}

function identity(hexByte: string): SeedIdentity {
  const hex = hexByte.repeat(64).slice(0, 64);
  const sk = hexToBytes(hex);
  const pk = getPublicKey(sk);
  return { sk, pk, npub: nip19.npubEncode(pk), nsec: nip19.nsecEncode(sk), hexSk: hex };
}

export function makeIdentities(): { me: SeedIdentity; alice: SeedIdentity; bob: SeedIdentity; carol: SeedIdentity } {
  return {
    me: identity('11'),
    alice: identity('22'),
    bob: identity('33'),
    carol: identity('44'),
  };
}

export function makeEvent(identity: SeedIdentity, kind: number, tags: string[][], content: string, createdAt = Math.floor(Date.now() / 1000) - 60): Event {
  return finalizeEvent({ kind, created_at: createdAt, tags, content }, identity.sk) as Event;
}

export function makeKind10050(identity: SeedIdentity, relays: string[], createdAt = Math.floor(Date.now() / 1000) - 3600): Event {
  return makeEvent(identity, 10050, relays.map((r) => ['relay', r]), '', createdAt);
}

export function profileEvent(identity: SeedIdentity, fields: Record<string, string>, createdAt = Math.floor(Date.now() / 1000) - 7200): Event {
  return makeEvent(identity, 0, [], JSON.stringify(fields), createdAt);
}

export interface BuiltDm {
  wrap: Event;
  rumor: UnsignedEvent & { id: string };
}

export function unwrapDmWrap(wrap: Event, recipientSk: Uint8Array): { rumor: UnsignedEvent & { id: string }; seal: any } {
  const recipientPk = getPublicKey(recipientSk);
  const wrapKey = nip44.v2.utils.getConversationKey(recipientSk, wrap.pubkey);
  const seal = JSON.parse(nip44.v2.decrypt(wrap.content, wrapKey));
  const sealKey = nip44.v2.utils.getConversationKey(recipientSk, seal.pubkey);
  const rumor = JSON.parse(nip44.v2.decrypt(seal.content, sealKey));
  void recipientPk;
  return { rumor, seal };
}

/** Decrypt a Bitchat/glub legacy v2 gift wrap (XChaCha20 layers, not NIP-44). */
export function unwrapLegacyDmWrap(wrap: Event, recipientSk: Uint8Array): { rumor: UnsignedEvent & { id: string }; seal: any } {
  const seal = JSON.parse(decryptLegacyV2(recipientSk, wrap.pubkey, wrap.content));
  const rumor = JSON.parse(decryptLegacyV2(recipientSk, seal.pubkey, seal.content));
  return { rumor, seal };
}

export function makeDmWrap(
  sender: SeedIdentity,
  recipientPubkey: string,
  content: string,
  opts: { kind?: number; tags?: string[][]; createdAt?: number; rumorIdNonce?: string; powBits?: number } = {},
): BuiltDm {
  const now = Math.floor(Date.now() / 1000);
  const createdAt = opts.createdAt ?? now - 20;
  const kind = opts.kind ?? 14;
  const tags = opts.tags ?? [['p', recipientPubkey]];
  const base: UnsignedEvent = { pubkey: sender.pk, created_at: createdAt, kind, tags, content };
  const rumor = { ...base, id: getEventHash(base) };
  const sealKey = nip44.v2.utils.getConversationKey(sender.sk, recipientPubkey);
  const seal = finalizeEvent(
    {
      kind: 13,
      created_at: now - 1000 - Math.floor(Math.random() * 2000),
      tags: [],
      content: nip44.v2.encrypt(JSON.stringify(rumor), sealKey),
    },
    sender.sk,
  ) as Event;
  const wrapSk = generateSecretKey();
  const wrapKey = nip44.v2.utils.getConversationKey(wrapSk, recipientPubkey);
  const wrapTemplate = {
    kind: 1059,
    created_at: now - 500 - Math.floor(Math.random() * 4000),
    tags: [['p', recipientPubkey]],
    content: nip44.v2.encrypt(JSON.stringify(seal), wrapKey),
  };
  let wrapTags = wrapTemplate.tags;
  if (opts.powBits && opts.powBits > 0) {
    const mined = minePowCore({ pubkey: getPublicKey(wrapSk), ...wrapTemplate }, opts.powBits);
    if (mined) wrapTags = [...wrapTags, ['nonce', mined.nonce, mined.target]];
  }
  const wrap = finalizeEvent({ ...wrapTemplate, tags: wrapTags }, wrapSk) as Event;
  return { wrap, rumor };
}

export function buildSeed(): {
  identities: ReturnType<typeof makeIdentities>;
  events: Event[];
  ids: Record<string, string>;
} {
  const ids = makeIdentities();
  const { me, alice, bob, carol } = ids;
  const now = Math.floor(Date.now() / 1000);
  const events: Event[] = [];
  const add = (e: Event): Event => {
    events.push(e);
    return e;
  };

  add(profileEvent(alice, { name: 'alice', display_name: 'Alice', about: 'Geohash wanderer & tea drinker.\nUsually near #u4pruy.', picture: 'https://media.test/alice.png', nip05: 'alice@example.com', website: 'https://alice.example', lud16: 'alice@example.com' }));
  add(profileEvent(bob, { name: 'bob', display_name: 'Bob', about: 'Here for the trout and the quiet channels.', picture: 'https://media.test/bob.png' }));
  add(makeEvent(me, 0, [['imeta', 'url https://media.test/me.png', 'm image/png']], JSON.stringify({ name: 'tester', display_name: 'Tester', about: 'Original about that must survive a rename.', picture: 'https://media.test/me.png' }), now - 7300));
  add(makeKind10050(me, ['wss://inbox.test']));
  add(makeKind10050(bob, ['wss://inbox.test']));

  const note1 = add(makeEvent(alice, 1, [['g', 'u4pruy'], ['n', 'alice'], ['t', 'coffee']], 'Morning from #u4pruy ☕ — anyone around?', now - 900));
  const note2 = add(makeEvent(bob, 1, [['g', 'dr5reg'], ['n', 'bob']], 'Hello from #dr5reg! The fog is thick today.', now - 820));
  const note3 = add(makeEvent(alice, 1, [['g', 'u4pruy'], ['g', 'dr5reg'], ['n', 'alice']], 'A note tagged with two rooms: #u4pruy and #dr5reg.', now - 760));
  add(makeEvent(carol, 1, [['g', 'u4pruy']], 'gm from a key with no profile.', now - 700));
  const note5 = add(
    makeEvent(
      bob,
      1,
      [
        ['g', 'u4pruy'],
        ['n', 'bob'],
        ['imeta', 'url https://media.test/photo.jpg', 'm image/jpeg', 'alt A test image', 'dim 640x480'],
        ['imeta', 'url https://media.test/audio.mp3', 'm audio/mpeg'],
      ],
      'Check out this image https://media.test/photo.jpg and audio https://media.test/audio.mp3',
      now - 620,
    ),
  );
  add(makeEvent(bob, 1, [['g', 'u4pruy'], ['n', 'bob']], '/me waves from the channel', now - 580));
  add(makeEvent(alice, 1, [['g', 'u4pruy'], ['n', 'alice']], `hey nostr:${bob.npub} check this out`, now - 540));
  const reply = add(
    makeEvent(
      bob,
      1,
      [
        ['g', 'u4pruy'],
        ['n', 'bob'],
        ['e', note1.id, '', 'root', alice.pk],
        ['p', alice.pk],
      ],
      'Count me in!',
      now - 500,
    ),
  );
  // Reactions (NIP-25)
  add(makeEvent(carol, 7, [['e', note1.id, '', alice.pk], ['p', alice.pk], ['k', '1']], '👍', now - 450));
  add(makeEvent(bob, 7, [['e', note2.id, '', bob.pk], ['p', bob.pk], ['k', '1']], '🔥', now - 430));
  add(makeEvent(alice, 7, [['e', note5.id, '', bob.pk], ['p', bob.pk], ['k', '1']], '❤️', now - 410));
  // A note in another channel
  add(makeEvent(carol, 1, [['g', '9q8yy']], 'Hello #9q8yy from the other coast.', now - 380));

  // Geohash chat (ephemeral kind 20000 + presence kind 20001).
  const chat1 = add(makeEvent(alice, 20000, [['g', 'u4pruy'], ['n', 'alice']], 'Morning from geohash chat!', now - 280));
  const chat2 = add(makeEvent(bob, 20000, [['g', 'u4pruy'], ['n', 'bob'], ['t', 'teleport']], 'hello from the geohash room', now - 260));
  const chatAnon = add(makeEvent(carol, 20000, [['g', 'u4pruy']], 'no nickname here', now - 240));
  add(makeEvent(alice, 20001, [['g', 'u4pruy']], '', now - 230));
  add(makeEvent(alice, 20000, [['g', 'dr5reg'], ['n', 'alice']], 'fog chat from dr5reg', now - 220));

  // An encrypted DM from Bob to us, delivered to wss://inbox.test
  const dm = makeDmWrap(bob, me.pk, 'Hey! This is Bob — an encrypted hello from NIP-17.', { tags: [['p', me.pk]], createdAt: now - 300 });
  add(dm.wrap);

  return { identities: ids, events, ids: { note1: note1.id, note2: note2.id, note3: note3.id, note5: note5.id, reply: reply.id, bobDmRumor: dm.rumor.id, chat1: chat1.id, chat2: chat2.id, chatAnon: chatAnon.id } };
}

/** Build a legacy v2 (Bitchat/glub) gift wrap from `sender` to `recipientPubkey`. */
export function makeLegacyDmWrap(
  sender: SeedIdentity,
  recipientPubkey: string,
  content: string,
  opts: { messageId?: string; createdAt?: number; embedded?: boolean } = {},
): Event {
  const now = Math.floor(Date.now() / 1000);
  const createdAt = opts.createdAt ?? now - 20;
  const messageId = opts.messageId ?? `MB-${Math.random().toString(36).slice(2, 12)}`.toUpperCase();
  const payload = opts.embedded === false ? content : encodeBitchatEmbedded(content, { messageId, timestampMs: createdAt * 1000 });
  if (!payload) throw new Error('Legacy DM payload does not fit');
  const legacyRumor: UnsignedEvent = { pubkey: sender.pk, created_at: createdAt, kind: 14, tags: [], content: payload };
  const sealContent = encryptLegacyV2(sender.sk, recipientPubkey, JSON.stringify(legacyRumor));
  const seal = finalizeEvent({ kind: 13, created_at: now - 500, tags: [], content: sealContent }, sender.sk) as Event;
  const wrapSk = generateSecretKey();
  const wrapContent = encryptLegacyV2(wrapSk, recipientPubkey, JSON.stringify(seal));
  return finalizeEvent({ kind: 1059, created_at: now - 900, tags: [['p', recipientPubkey]], content: wrapContent }, wrapSk) as Event;
}
