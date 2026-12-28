import { describe, expect, it } from 'vitest';
import { createHmac } from 'node:crypto';
import { finalizeEvent, getPublicKey, type Event } from 'nostr-tools/pure';
import { DEFAULTS, KINDS } from '../../src/config';
import {
  GEO_RELAYS,
  UPSTREAM_GEO_RELAYS,
  closestGeoRelays,
  closestGlubGeoRelays,
  closestUpstreamGeoRelays,
  geohashPublishRelays,
  decodeGeohashCenter,
} from '../../src/nostr/geoRelays';
import {
  buildGeohashChatTemplate,
  deriveGeohashIdentity,
  formatLastActive,
  GEO_CHAT_HISTORY_MAX_PER_CHANNEL,
  GEO_CHAT_IDENTITY_LABEL,
  GEO_CHAT_RETENTION_SECS,
  geohashDisplayName,
  nicknameFromTags,
  normalizeNickname,
  parseGeohashChatEvent,
  parseReactionControl,
  pruneStoredChatMessages,
} from '../../src/nostr/geohashChat';
import { minePowCore } from '../../src/nostr/powCore';
import { LocalSigner } from '../../src/signer';

const SEED = new Uint8Array(32).fill(0x2a);

function sign(sk: Uint8Array, tpl: { kind: number; created_at: number; tags: string[][]; content: string }): Event {
  return finalizeEvent(tpl, sk) as Event;
}

describe('Geohash chat protocol', () => {
  it('derives per-geohash identities exactly like HMAC(seed, geohash || uint32be(i))', () => {
    const g = 'u4pruy';
    const derived = deriveGeohashIdentity(SEED, g);
    // Independent computation using Node's HMAC implementation.
    const msg = Buffer.from(g, 'utf8');
    let expectedSk: Uint8Array | null = null;
    for (let i = 0; i < 10; i++) {
      const iter = Buffer.alloc(4);
      iter.writeUInt32BE(i, 0);
      const candidate = new Uint8Array(createHmac('sha256', Buffer.from(SEED)).update(Buffer.concat([msg, iter])).digest());
      try {
        getPublicKey(candidate);
        expectedSk = candidate;
        break;
      } catch {
        // next iteration
      }
    }
    expect(expectedSk).not.toBeNull();
    expect(Array.from(derived.secretKey)).toEqual(Array.from(expectedSk!));
    expect(derived.pubkey).toBe(getPublicKey(expectedSk!));
    // Case-insensitive geohash and a different geohash gives a different unlinkable identity.
    expect(deriveGeohashIdentity(SEED, 'U4PRUY').pubkey).toBe(derived.pubkey);
    expect(deriveGeohashIdentity(SEED, 'dr5reg').pubkey).not.toBe(derived.pubkey);
    expect(new LocalSigner(derived.secretKey, 'local').pubkeyHex).toBe(derived.pubkey);
  });

  it('normalizes nicknames and formats display names with the last 4 hex characters', () => {
    expect(normalizeNickname('  cafe\u0301  ')).toBe('caf\u00e9');
    expect(normalizeNickname('ali\u202ece')).toBe('alice');
    expect(normalizeNickname('a\n\tb')).toBe('a b');
    expect(normalizeNickname('')).toBe('');
    const long = normalizeNickname('x'.repeat(400));
    expect(new TextEncoder().encode(long).length).toBeLessThanOrEqual(255);
    const pk = 'A'.repeat(60) + 'B1c2';
    expect(geohashDisplayName('alice', pk)).toBe('alice#b1c2');
    expect(geohashDisplayName('', pk)).toBe('anon#b1c2');
    expect(geohashDisplayName(undefined, pk)).toBe('anon#b1c2');
    expect(nicknameFromTags([['g', 'u4pruy'], ['n', ' bob ']])).toBe('bob');
    expect(nicknameFromTags([['g', 'u4pruy']])).toBeUndefined();
  });

  it('builds kind-20000 templates with g/n/client tags and no teleport tag', () => {
    const tpl = buildGeohashChatTemplate({ content: 'hello', geohash: 'U4PRUY', nickname: ' angel1234 ', createdAt: 1234 });
    expect(tpl).toEqual({
      kind: 20000,
      created_at: 1234,
      tags: [['g', 'u4pruy'], ['n', 'angel1234'], ['ms', '1234000'], ['client', 'heaven']],
      content: 'hello',
    });
    const plain = buildGeohashChatTemplate({ content: 'hi', geohash: 'u4pruy', nickname: '', createdAt: 1, createdAtMs: 1_700_000_000_123 });
    expect(plain.tags).toEqual([['g', 'u4pruy'], ['ms', '1700000000123'], ['client', 'heaven']]);
    expect(plain.tags.find((t) => t[0] === 'ms')?.[1]).toMatch(/^[1-9][0-9]{0,15}$/);
    expect(plain.tags.some((t) => t[0] === 't')).toBe(false);
    expect(KINDS.ephemeral).toBe(20000);
    expect(KINDS.geohashPresence).toBe(20001);
  });

  it('derives one consistent chat identity label across geohash channels', () => {
    const a = deriveGeohashIdentity(SEED, GEO_CHAT_IDENTITY_LABEL);
    const b = deriveGeohashIdentity(SEED, GEO_CHAT_IDENTITY_LABEL);
    expect(a.pubkey).toBe(b.pubkey);
    expect(a.pubkey).not.toBe(deriveGeohashIdentity(SEED, 'u4pruy').pubkey);
    expect(a.pubkey).not.toBe(new LocalSigner(SEED, 'local').pubkeyHex);
  });

  it('prunes stored geohash chat history to 3 days, validates shape and caps per-channel size', () => {
    const now = 2_000_000;
    expect(GEO_CHAT_RETENTION_SECS).toBe(3 * 24 * 60 * 60);
    const validId = (n: number): string => n.toString(16).padStart(64, '0');
    const stored = [
      { id: validId(1), pubkey: validId(9), created_at: now - GEO_CHAT_RETENTION_SECS - 5, content: 'too old' },
      { id: validId(2), pubkey: validId(9), created_at: now - 60, content: 'fresh', nickname: ' Alice ', tags: [['imeta', 'url https://x.test/a.png', 'm image/png', 'evil ignored', 'alt ' + 'a'.repeat(3000)], ['p', 'ignored'], ['g', 'ignored']] },
      { id: validId(3), pubkey: validId(9), created_at: now - 10, content: 'newer' },
      { id: validId(2), pubkey: validId(9), created_at: now - 60, content: 'duplicate' },
      { id: 'bad', pubkey: validId(9), created_at: now - 5, content: 'bad id' },
      { id: validId(4), pubkey: 'bad', created_at: now - 5, content: 'bad pubkey' },
      { id: validId(5), pubkey: validId(9), created_at: now - 5, content: '   ' },
    ];
    const pruned = pruneStoredChatMessages(stored, now);
    expect(pruned.map((m) => m.content)).toEqual(['fresh', 'newer']);
    expect(pruned[0]?.nickname).toBe('Alice');
    expect(pruned[0]?.tags).toEqual([['imeta', 'url https://x.test/a.png', 'm image/png']]);
    expect(pruneStoredChatMessages(stored, now, 1).map((m) => m.content)).toEqual(['newer']);
    expect(pruneStoredChatMessages('nope', now)).toEqual([]);
    const many = Array.from({ length: GEO_CHAT_HISTORY_MAX_PER_CHANNEL + 10 }, (_, i) => ({
      id: validId(i + 100),
      pubkey: validId(9),
      created_at: now - 5000 + i,
      content: `m${i}`,
    }));
    const capped = pruneStoredChatMessages(many, now);
    expect(capped).toHaveLength(GEO_CHAT_HISTORY_MAX_PER_CHANNEL);
    expect(capped[capped.length - 1]?.content).toBe(`m${many.length - 1}`);
  });

  it('parses compact [react:<id8>:<emoji>] control messages strictly', () => {
    expect(parseReactionControl('[react:000076d5:😂]')).toEqual({ target: '000076d5', emoji: '😂' });
    expect(parseReactionControl('  [react:ABCDEF12:❤️] ')).toEqual({ target: 'abcdef12', emoji: '❤️' });
    expect(parseReactionControl('hello [react:000076d5:😂]')).toBeNull();
    expect(parseReactionControl('[react:000076d5:]')).toBeNull();
    expect(parseReactionControl('[react:000076d5:@me]')).toBeNull();
    expect(parseReactionControl('[react:000076d5:👍 👍]')).toBeNull();
    expect(parseReactionControl('[react:000076d5:👍👍👍👍👍]')).toBeNull();
    expect(parseReactionControl('[react:000076d5:😂] trailing')).toBeNull();
    expect(parseReactionControl('[react:' + 'a'.repeat(17) + ':😂]')).toBeNull();
  });

  it('formats last-active times for the geohash user list', () => {
    const now = 1_000_000;
    expect(formatLastActive(now - 10, now)).toBe('active now');
    expect(formatLastActive(now - 59, now)).toBe('active now');
    expect(formatLastActive(now - 120, now)).toBe('active 2m ago');
    expect(formatLastActive(now - 7200, now)).toBe('active 2h ago');
    expect(formatLastActive(now - 2 * 86400, now)).toBe('active 2d ago');
  });

  it('validates inbound kind 20000/20001 events, signatures, geohash, content and nickname', () => {
    const sk = SEED;
    const pk = getPublicKey(sk);
    const msg = sign(sk, { kind: 20000, created_at: 1000, tags: [['g', 'u4pruy'], ['n', 'alice'], ['t', 'teleport']], content: 'hello chat' });
    const parsed = parseGeohashChatEvent(msg, { geohash: 'u4pruy', publicMinBits: 0 });
    expect(parsed).toMatchObject({ kind: 'message', id: msg.id, pubkey: pk, content: 'hello chat', nickname: 'alice', teleported: true });
    // Wrong channel / wrong kind / bad signature / blocked / empty content are rejected.
    expect(parseGeohashChatEvent(msg, { geohash: 'dr5reg', publicMinBits: 0 })).toBeNull();
    expect(parseGeohashChatEvent(sign(sk, { kind: 1, created_at: 1000, tags: [['g', 'u4pruy'], ['n', 'alice']], content: 'kind 1 note' }), { geohash: 'u4pruy', publicMinBits: 0 })).toBeNull();
    expect(parseGeohashChatEvent({ ...msg, content: 'tampered' }, { geohash: 'u4pruy', publicMinBits: 0 })).toBeNull();
    expect(parseGeohashChatEvent(msg, { geohash: 'u4pruy', publicMinBits: 0, blocked: new Set([pk]) })).toBeNull();
    expect(parseGeohashChatEvent(sign(sk, { kind: 20000, created_at: 1000, tags: [['g', 'u4pruy']], content: '   ' }), { geohash: 'u4pruy', publicMinBits: 0 })).toBeNull();
    // Presence heartbeat: empty content accepted, non-empty content rejected.
    const presence = sign(sk, { kind: 20001, created_at: 1000, tags: [['g', 'u4pruy']], content: '' });
    expect(parseGeohashChatEvent(presence, { geohash: 'u4pruy', publicMinBits: 0 })).toMatchObject({ kind: 'presence', pubkey: pk });
    const badPresence = sign(sk, { kind: 20001, created_at: 1000, tags: [['g', 'u4pruy']], content: 'not empty' });
    expect(parseGeohashChatEvent(badPresence, { geohash: 'u4pruy', publicMinBits: 0 })).toBeNull();
  });

  it('applies the optional incoming NIP-13 minimum to geohash chat events', () => {
    const sk = SEED;
    const base = buildGeohashChatTemplate({ content: 'pow chat', geohash: 'u4pruy', nickname: 'alice', createdAt: 5000 });
    const unsigned = { pubkey: getPublicKey(sk), created_at: base.created_at, kind: base.kind, tags: base.tags, content: base.content };
    const plain = sign(sk, unsigned);
    expect(parseGeohashChatEvent(plain, { geohash: 'u4pruy', publicMinBits: 8 })).toBeNull();
    expect(parseGeohashChatEvent(plain, { geohash: 'u4pruy', publicMinBits: 0 })).not.toBeNull();
    const mined = minePowCore(unsigned, 8);
    expect(mined).not.toBeNull();
    const minedEvent = sign(sk, { ...unsigned, tags: [...unsigned.tags, ['nonce', mined!.nonce, mined!.target]] });
    expect(parseGeohashChatEvent(minedEvent, { geohash: 'u4pruy', publicMinBits: 8 })).not.toBeNull();
    expect(parseGeohashChatEvent(minedEvent, { geohash: 'u4pruy', publicMinBits: 9 })).toBeNull();
  });

  it('uses geo relay directory and closest-relay ranking', () => {
    expect(GEO_RELAYS.length).toBeGreaterThanOrEqual(300);
    expect(UPSTREAM_GEO_RELAYS.length).toBeGreaterThanOrEqual(300);
    expect(GEO_RELAYS.some((r) => r.host === 'offchain.pub')).toBe(true);
    expect(UPSTREAM_GEO_RELAYS.some((r) => r.host === '2-25-5-92.sslip.io')).toBe(true);
    const center = decodeGeohashCenter('u4pruy');
    expect(center).not.toBeNull();
    expect(center!.lat).toBeCloseTo(57.648, 2);
    expect(center!.lon).toBeCloseTo(10.41, 2);
    expect(decodeGeohashCenter('not a geohash')).toBeNull();
    expect(closestGeoRelays('bad!', 5)).toEqual([]);
    expect(closestGeoRelays('u4pruy', 5)).toEqual([
      'wss://relay.routstr.com',
      'wss://nostr.nodesmap.com',
      'wss://relay.95.111.207.130.sslip.io',
      'wss://relay.crovaxon.de',
      'wss://nostr-sweden.duckdns.org',
    ]);
    expect(closestGeoRelays('u4pruy', 1)).toHaveLength(1);
    expect(closestGlubGeoRelays('dr5reg', 5)).toEqual([
      'wss://relay.chatbett.de',
      'wss://nostr.tail67ca90.ts.net',
      'wss://relay.plebdevs.com',
      'wss://relay2.orangesync.tech',
      'wss://budabit.nostr1.com',
    ]);
    expect(closestUpstreamGeoRelays('u4pruy', 5)).toEqual([
      'wss://relay.crovaxon.de',
      'wss://nostr-sweden.duckdns.org',
      'wss://blossom.circum.space',
      'wss://nostrelay.circum.space',
      'wss://relay.circum.space',
    ]);
    expect(DEFAULTS.geoRelayCount).toBe(5);
    expect(DEFAULTS.geoLookbackSecs).toBe(3600);
  });

  it('publishes geohash events only to NYM-allowed near or glub-rank-safe relays', () => {
    const pubs = geohashPublishRelays('u4pruy');
    expect(pubs).toEqual([
      'wss://relay.routstr.com',
      'wss://nostr.nodesmap.com',
      'wss://relay.95.111.207.130.sslip.io',
      'wss://relay.crovaxon.de',
      'wss://nostr-sweden.duckdns.org',
      'wss://blossom.circum.space',
      'wss://nostrelay.circum.space',
      'wss://relay.circum.space',
    ]);
    // Far built-in relays are blocked by NYM's geohash origin allow-list and/or glub's rank ceiling.
    for (const far of ['wss://relay.damus.io', 'wss://nos.lol', 'wss://relay.primal.net', 'wss://relay.nostr.band']) {
      expect(pubs).not.toContain(far);
    }
    const nymAllow = new Set([...closestGeoRelays('u4pruy', 5), ...closestUpstreamGeoRelays('u4pruy', 5)]);
    expect(pubs.some((u) => nymAllow.has(u))).toBe(true);
    const dr5 = geohashPublishRelays('dr5reg');
    // Covers glub's CSV-order tie-break top five and NYM's allow-list top pick while
    // skipping the far host-tie relay armada... (rank 108 in glub's vetted ordering).
    expect(dr5).toContain('wss://budabit.nostr1.com');
    expect(dr5).toContain('wss://auth.nostr1.com');
    expect(dr5).not.toContain('wss://armada.sharegap.net');
    const dr5Allow = new Set([...closestGeoRelays('dr5reg', 5), ...closestUpstreamGeoRelays('dr5reg', 5)]);
    expect(dr5.some((u) => dr5Allow.has(u))).toBe(true);
    expect(geohashPublishRelays('bad!')).toEqual([]);
  });
});
