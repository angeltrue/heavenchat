import { describe, expect, it } from 'vitest';
import { deflateRawSync, deflateSync } from 'node:zlib';
import { finalizeEvent, generateSecretKey, getEventHash, getPublicKey, verifyEvent, type Event, type UnsignedEvent } from 'nostr-tools/pure';
import * as nip44 from 'nostr-tools/nip44';
import * as nip19 from 'nostr-tools/nip19';
import { unwrapEvent as unwrapNip17Event } from 'nostr-tools/nip17';
import { DEFAULTS } from '../../src/config';
import { canExportSecret, LocalSigner, Nip07Signer, parseSecretKey, type Nip07Provider } from '../../src/signer';
import { Nip46Signer, parseBunkerToken, createNostrConnectSession, decodeNostrConnectSecret } from '../../src/nostr/nip46';
import { leadingZeroBitsHex, validatedDifficulty, passesPowThreshold, minePowCore, hashPowTemplate } from '../../src/nostr/powCore';
import { buildRumor, buildWrapsForRumor, buildBitchatLegacyPeerWrap, buildBitchatLegacyControlPeerWrap, participantForRumor, unwrapStandardWrap, unwrapLegacyWrap, wrapSeal, createSealFor, type Rumor } from '../../src/nostr/dm';
import { encryptLegacyV2ForTests, decryptLegacyV2, decryptLegacyV2WithKeys, legacyKeysForPeer } from '../../src/nostr/legacyV2';
import { decodeBitchatEmbedded, decodeBitchatEmbeddedPacket, encodeBitchatEmbedded, bitchatEmbeddedFits, parsePrivateMessageTlv, parseBitchatPacket, parseBitchatMediaMarker, bitchatMediaMarker, encryptBitchatMediaForTests, decryptBitchatMedia, bitchatMediaKind } from '../../src/nostr/embedded';
import { base64UrlToBytes, bytesToBase64, bytesToHexString, bytesToBase64Url, randomBytes, utf8Bytes, nowSec, isPlausibleRumorTime } from '../../src/utils';

function identity(): { sk: Uint8Array; pk: string; signer: LocalSigner } {
  const sk = generateSecretKey();
  const pk = getPublicKey(sk);
  return { sk, pk, signer: new LocalSigner(sk) };
}

describe('NIP-13 proof of work', () => {
  it('counts leading zero bits correctly (NIP-13 examples)', () => {
    expect(leadingZeroBitsHex('0'.repeat(64))).toBe(256);
    expect(leadingZeroBitsHex('002f' + '0'.repeat(60))).toBe(10);
    expect(leadingZeroBitsHex('8' + '0'.repeat(63))).toBe(0);
    expect(leadingZeroBitsHex('4' + '0'.repeat(63))).toBe(1);
    expect(leadingZeroBitsHex('2' + '0'.repeat(63))).toBe(2);
    expect(leadingZeroBitsHex('1' + '0'.repeat(63))).toBe(3);
  });

  it('uses only the committed target and never credits lucky excess work', () => {
    const id = '00' + 'f'.repeat(62); // 8 leading zero bits
    expect(validatedDifficulty({ id, tags: [['nonce', '1', '8']] })).toBe(8);
    expect(validatedDifficulty({ id, tags: [['nonce', '1', '4']] })).toBe(4); // lucky work above committed target not credited
    expect(validatedDifficulty({ id, tags: [['nonce', '1', '9']] })).toBe(0); // claim above actual
    expect(validatedDifficulty({ id, tags: [['nonce', '1', '0']] })).toBe(0);
    expect(validatedDifficulty({ id, tags: [['nonce', '1', 'x']] })).toBe(0);
    expect(validatedDifficulty({ id, tags: [['nonce', '1']] })).toBe(0);
    expect(validatedDifficulty({ id, tags: [] })).toBe(0);
    expect(validatedDifficulty({ id, tags: [['nonce', '1', '4'], ['nonce', '2', '8']] })).toBe(8); // last nonce tag wins
    expect(passesPowThreshold({ id, tags: [['nonce', '1', '8']] }, 8)).toBe(true);
    expect(passesPowThreshold({ id, tags: [['nonce', '1', '8']] }, 9)).toBe(false);
    expect(passesPowThreshold({ id, tags: [] }, 0)).toBe(true);
  });

  it('mines valid nonces for 8 and 12 bits, and refuses invalid targets', () => {
    const sk = generateSecretKey();
    const template = { pubkey: getPublicKey(sk), created_at: nowSec(), kind: 1, tags: [['g', 'u4pruy']], content: 'pow test' };
    for (const bits of [8, 12]) {
      const res = minePowCore(template, bits);
      expect(res).not.toBeNull();
      expect(res!.target).toBe(String(bits));
      expect(leadingZeroBitsHex(res!.id)).toBeGreaterThanOrEqual(bits);
      const withNonce = { ...template, tags: [...template.tags, ['nonce', res!.nonce, res!.target]] };
      expect(hashPowTemplate(withNonce)).toBe(res!.id);
      const ev = finalizeEvent({ kind: 1, created_at: template.created_at, tags: withNonce.tags, content: template.content }, sk) as Event;
      expect(validatedDifficulty(ev)).toBe(bits);
    }
    expect(minePowCore(template, 0)).toBeNull();
    expect(() => minePowCore(template, 33)).toThrow();
    expect(() => minePowCore(template, -1)).toThrow();
    expect(DEFAULTS.pow.publicMine).toBe(12);
    expect(DEFAULTS.pow.dmMine).toBe(12);
  });
});

describe('local signer and NIP-44', () => {
  it('signs, encrypts/decrypts between peers, and locks thoroughly', async () => {
    const a = identity();
    const b = identity();
    const tpl = { kind: 1, created_at: nowSec() - 2, tags: [['g', 'u4pruy']], content: 'from local signer' };
    const signed = await a.signer.signEvent(tpl);
    expect(signed.pubkey).toBe(a.pk);
    expect(verifyEvent(signed)).toBe(true);
    const enc = await a.signer.nip44Encrypt(b.pk, 'secret message');
    expect(enc).not.toContain('secret message');
    expect(await b.signer.nip44Decrypt(a.pk, enc)).toBe('secret message');
    await expect(b.signer.nip44Decrypt(a.pk, enc.slice(0, -2) + 'xx')).rejects.toThrow();
    await a.signer.close();
    await expect(a.signer.getPublicKey()).rejects.toThrow();
    await expect(a.signer.signEvent(tpl)).rejects.toThrow();
    await expect(a.signer.nip44Encrypt(b.pk, 'x')).rejects.toThrow();
  });

  it('exports the nsec only on demand and marks only local signers exportable', async () => {
    const sk = generateSecretKey();
    const signer = new LocalSigner(sk, 'generated');
    const expected = nip19.nsecEncode(sk);
    expect(canExportSecret(signer)).toBe(true);
    expect(signer.exportNsec()).toBe(expected);
    expect(parseSecretKey(signer.exportNsec())?.pubkey).toBe(getPublicKey(sk));
    await signer.close();
    expect(() => signer.exportNsec()).toThrow();
    const ext = new Nip07Signer({ getPublicKey: async () => getPublicKey(sk), signEvent: async () => ({}) });
    expect(canExportSecret(ext)).toBe(false);
  });

  it('rejects invalid secret keys and validates remote signer outputs', async () => {
    expect(parseSecretKey('')).toBeNull();
    const b = identity();
    let mode: 'valid' | 'tamper' | 'reject' = 'valid';
    const nip44Mode: 'ok' | 'missing' | 'tamper' = 'ok';
    const provider: Nip07Provider = {
      async getPublicKey() { return b.pk; },
      async signEvent(t) {
        if (mode === 'reject') throw new Error('denied');
        const ev = finalizeEvent(t, b.sk);
        return mode === 'tamper' ? { ...ev, content: 'tampered' } : ev;
      },
      ...(nip44Mode === 'ok'
        ? { nip44: { async encrypt(pk: string, text: string) { return nip44.v2.encrypt(text, nip44.v2.utils.getConversationKey(b.sk, pk)); }, async decrypt(pk: string, ct: string) { return nip44.v2.decrypt(ct, nip44.v2.utils.getConversationKey(b.sk, pk)); } } }
        : {}),
    };
    const signer = new Nip07Signer(provider);
    const tpl = { kind: 1, created_at: nowSec(), tags: [], content: 'ok' };
    expect(verifyEvent(await signer.signEvent(tpl))).toBe(true);
    mode = 'tamper';
    await expect(signer.signEvent(tpl)).rejects.toThrow(/invalid|altered/i);
    mode = 'reject';
    await expect(signer.signEvent(tpl)).rejects.toThrow(/rejected/i);
    await expect(new Nip07Signer({ getPublicKey: async () => 'bad', signEvent: async () => ({}) }).getPublicKey()).rejects.toThrow();
    // missing NIP-44 surface
    const a = identity();
    const sk = generateSecretKey();
    const c = getPublicKey(sk);
    const no44 = new Nip07Signer({ getPublicKey: async () => c, signEvent: async (t) => finalizeEvent(t, sk) });
    await expect(no44.nip44Encrypt(a.pk, 'x')).rejects.toThrow(/NIP-44/);
    void a;
  });
});

describe('NIP-46 helpers', () => {
  it('parses only valid bunker tokens', () => {
    const remote = identity();
    const uri = `bunker://${remote.pk}?relay=wss%3A%2F%2Frelay.example.com&relay=wss%3A%2F%2Frelay.example.com%2F&relay=wss%3A%2F%2Frelay2.example.com&secret=abc`;
    const parsed = parseBunkerToken(uri);
    expect(parsed).toEqual({ remotePubkey: remote.pk, relays: ['wss://relay.example.com', 'wss://relay2.example.com'], secret: 'abc' });
    expect(parseBunkerToken(`https://${remote.pk}?relay=wss://relay.example.com`)).toBeNull();
    expect(parseBunkerToken(`bunker://${remote.pk}`)).toBeNull();
    expect(parseBunkerToken(`bunker://not-a-key?relay=wss://relay.example.com`)).toBeNull();
    expect(parseBunkerToken('bunker://' + remote.pk + '?relay=ws://localhost:1234')).toBeNull();
    expect(parseBunkerToken('')).toBeNull();
    expect(parseBunkerToken(`bunker://${remote.pk}?relay=wss://r.example.com&secret=${'s'.repeat(600)}`)?.secret).toBeNull();
  });

  it('builds nostrconnect sessions with secret, permissions, relays and cancellation', async () => {
    const session = createNostrConnectSession(['wss://relay.example.com/', 'not-a-relay', 'wss://relay.example.com']);
    const u = new URL(session.uri);
    expect(u.protocol).toBe('nostrconnect:');
    expect(u.searchParams.getAll('relay')).toEqual(['wss://relay.example.com']);
    const secret = decodeNostrConnectSecret(session.uri);
    expect(secret).toBeTruthy();
    expect(secret!.length).toBeGreaterThanOrEqual(16);
    expect(u.searchParams.get('name')).toBe('heaven');
    expect(u.searchParams.get('perms')).toContain('nip44_encrypt');
    expect(u.searchParams.get('perms')).toContain('sign_event:13');
    expect(() => createNostrConnectSession(['bad'])).toThrow();
    session.destroy();
    await expect(session.wait(() => undefined)).rejects.toThrow(/cancelled/i);
  });

  it('verifies events returned by a remote signer and logs out on close', async () => {
    const me = identity();
    let logoutCalled = 0;
    let closeCalled = 0;
    let tamper = false;
    const fakeInner = {
      async signEvent(t: any) {
        const ev = finalizeEvent(t, me.sk);
        return tamper ? { ...ev, content: 'evil' } : ev;
      },
      async nip44Encrypt(_pk: string, text: string) { return `enc:${text}`; },
      async nip44Decrypt(_pk: string, ct: string) { return `dec:${ct}`; },
      async logout() { logoutCalled++; },
      async close() { closeCalled++; },
    };
    const key = randomBytes(32);
    const signer = new Nip46Signer(fakeInner as any, key, me.pk);
    const tpl = { kind: 1, created_at: nowSec(), tags: [], content: 'remote' };
    const ev = await signer.signEvent(tpl);
    expect(ev.pubkey).toBe(me.pk);
    expect(verifyEvent(ev)).toBe(true);
    tamper = true;
    await expect(signer.signEvent(tpl)).rejects.toThrow(/invalid or altered/i);
    await expect(signer.nip44Encrypt(me.pk, 'hi')).resolves.toBe('enc:hi');
    await expect(signer.nip44Decrypt(me.pk, 'yo')).resolves.toBe('dec:yo');
    await signer.close();
    expect(logoutCalled).toBe(1);
    expect(closeCalled).toBe(1);
    expect(key.every((b) => b === 0)).toBe(true);
    await expect(signer.signEvent(tpl)).rejects.toThrow(/closed/i);
  });
});

function aliceRumor(pk: string, peer: string, content: string, kind = 14, extra: string[][] = []): Rumor {
  return buildRumor(pk, kind, [['p', peer], ...extra], content, nowSec());
}

async function manualWrapFromSeal(seal: Event, recipientPk: string, tags: string[][] = [['p', recipientPk]]): Promise<Event> {
  const wrapSk = generateSecretKey();
  const key = nip44.v2.utils.getConversationKey(wrapSk, recipientPk);
  return finalizeEvent({ kind: 1059, created_at: nowSec() - 10, tags, content: nip44.v2.encrypt(JSON.stringify(seal), key) }, wrapSk) as Event;
}

describe('NIP-17 wrapping and validation', () => {
  it('wraps for peer and self, randomizes timestamps, and unwraps with authentication', async () => {
    const alice = identity();
    const bob = identity();
    const rumor = aliceRumor(alice.pk, bob.pk, 'hello bob');
    const before = nowSec();
    const wraps = await buildWrapsForRumor(rumor, alice.signer, alice.pk, bob.pk, 0);
    expect(wraps.peerWrap.kind).toBe(1059);
    expect(wraps.peerWrap.tags).toEqual([['p', bob.pk]]);
    expect(wraps.selfWrap.tags).toEqual([['p', alice.pk]]);
    for (const w of [wraps.peerWrap, wraps.selfWrap]) {
      expect(verifyEvent(w)).toBe(true);
      expect(w.created_at).toBeLessThanOrEqual(nowSec() + 1);
      expect(w.created_at).toBeGreaterThanOrEqual(before - 2 * 86_400 - 5);
    }
    const peer = await unwrapStandardWrap(wraps.peerWrap, bob.signer, bob.pk);
    expect(peer.rumor.id).toBe(rumor.id);
    expect(peer.rumor.content).toBe('hello bob');
    expect(peer.seal.pubkey).toBe(alice.pk);
    const self = await unwrapStandardWrap(wraps.selfWrap, alice.signer, alice.pk);
    expect(self.rumor.id).toBe(rumor.id);
    // A standard NIP-17 implementation can unwrap the same gift wraps (cross-client compatibility).
    const extPeer = unwrapNip17Event(wraps.peerWrap, bob.sk) as unknown as { id: string; pubkey: string; kind: number; content: string; tags: string[][] };
    expect(extPeer.id).toBe(rumor.id);
    expect(extPeer.pubkey).toBe(alice.pk);
    expect(extPeer.kind).toBe(14);
    expect(extPeer.content).toBe('hello bob');
    expect(extPeer.tags).toEqual(expect.arrayContaining([['p', bob.pk]]));
    const extSelf = unwrapNip17Event(wraps.selfWrap, alice.sk) as unknown as { id: string; content: string };
    expect(extSelf.id).toBe(rumor.id);
    expect(extSelf.content).toBe('hello bob');
    // Wrap/seal timestamps stay within the short skew window so even short-lookback clients catch up.
    expect(wraps.peerWrap.created_at).toBeGreaterThanOrEqual(before - 65);
    // Peer wrap must not decrypt/validate for the wrong recipient or with wrong expected identity.
    await expect(unwrapStandardWrap(wraps.peerWrap, alice.signer, alice.pk)).rejects.toThrow();
    await expect(unwrapStandardWrap(wraps.peerWrap, bob.signer, alice.pk)).rejects.toThrow();
  });

  it('keeps outer wrap p tags strictly two-element for maximum client compatibility', async () => {
    const alice = identity();
    const bob = identity();
    const rumor = aliceRumor(alice.pk, bob.pk, 'hinted hello');
    const wraps = await buildWrapsForRumor(rumor, alice.signer, alice.pk, bob.pk, 0);
    expect(wraps.peerWrap.tags).toEqual([['p', bob.pk]]);
    expect(wraps.selfWrap.tags).toEqual([['p', alice.pk]]);
    expect(verifyEvent(wraps.peerWrap)).toBe(true);
    expect((await unwrapStandardWrap(wraps.peerWrap, bob.signer, bob.pk)).rumor.content).toBe('hinted hello');
    const ext = unwrapNip17Event(wraps.peerWrap, bob.sk) as unknown as { id: string; content: string };
    expect(ext.id).toBe(rumor.id);
    expect(ext.content).toBe('hinted hello');
    // Every outer p tag addresses only the recipient with no extra elements (strict deployed clients).
    for (const wrap of [wraps.peerWrap, wraps.selfWrap]) {
      const pTags = wrap.tags.filter((t) => t[0] === 'p');
      expect(pTags.every((t) => t.length === 2)).toBe(true);
    }
  });

  it('satisfies strict standard NIP-17 interoperability checks', async () => {
    const alice = identity();
    const bob = identity();
    const rumor = buildRumor(alice.pk, 14, [['p', bob.pk], ['client', 'heaven']], 'strict interop', nowSec());
    const { peerWrap } = await buildWrapsForRumor(rumor, alice.signer, alice.pk, bob.pk, 0);
    // Strict receivers accept extra outer tags (such as a mining nonce) as long as every p tag matches the recipient.
    const pTags = peerWrap.tags.filter((t) => t[0] === 'p');
    expect(pTags.length).toBeGreaterThan(0);
    expect(pTags.every((t) => t[1] === bob.pk)).toBe(true);
    expect(peerWrap.tags).toEqual([['p', bob.pk]]);
    expect(verifyEvent(peerWrap)).toBe(true);
    // Seal: kind 13, empty tags, signed by the rumor author, format matches the NIP-44 v2 outer layer.
    const wrapKey = nip44.v2.utils.getConversationKey(bob.sk, peerWrap.pubkey);
    const seal = JSON.parse(nip44.v2.decrypt(peerWrap.content, wrapKey));
    expect(seal.kind).toBe(13);
    expect(seal.tags).toEqual([]);
    expect(seal.pubkey).toBe(alice.pk);
    expect(verifyEvent(seal)).toBe(true);
    // Rumor: unsigned kind 14, canonical id, recipient p tag, plausible timestamp, <= 16 KiB plaintext.
    const sealKey = nip44.v2.utils.getConversationKey(bob.sk, seal.pubkey);
    const inner = JSON.parse(nip44.v2.decrypt(seal.content, sealKey));
    expect(inner.sig).toBeUndefined();
    expect(inner.kind).toBe(14);
    expect(inner.pubkey).toBe(alice.pk);
    const { id: innerId, ...unsigned } = inner;
    expect(innerId).toBe(getEventHash(unsigned));
    expect(inner.tags.some((t: string[]) => t[0] === 'p' && t[1] === bob.pk)).toBe(true);
    expect(Math.abs(Math.floor(Date.now() / 1000) - inner.created_at)).toBeLessThan(60);
    expect(utf8Bytes(inner.content).length).toBeLessThanOrEqual(16_384);
  });

  it('builds a Bitchat/glub legacy v2 peer wrap carrying bitchat1 with the standard rumor id', async () => {
    const alice = identity();
    const bob = identity();
    const rumor = buildRumor(alice.pk, 14, [['p', bob.pk], ['client', 'heaven']], 'legacy hello', nowSec());
    const wraps = await buildWrapsForRumor(rumor, alice.signer, alice.pk, bob.pk, 0);
    expect((await unwrapStandardWrap(wraps.peerWrap, bob.signer, bob.pk)).rumor.content).toBe('legacy hello');
    const legacyWrap = await buildBitchatLegacyPeerWrap(rumor, alice.signer, alice.pk, bob.pk);
    expect(legacyWrap).not.toBeNull();
    const wrap = legacyWrap!;
    expect(wrap.kind).toBe(1059);
    // Bitchat's legacy v2 validator requires exactly one two-element p tag, no nonce/extra tags.
    expect(wrap.tags).toEqual([['p', bob.pk]]);
    expect(wrap.content.startsWith('v2:')).toBe(true);
    expect(verifyEvent(wrap)).toBe(true);
    const seal = JSON.parse(decryptLegacyV2(bob.sk, wrap.pubkey, wrap.content));
    expect(seal.kind).toBe(13);
    expect(seal.tags).toEqual([]);
    expect(seal.pubkey).toBe(alice.pk);
    expect(verifyEvent(seal)).toBe(true);
    const legacyRumor = JSON.parse(decryptLegacyV2(bob.sk, seal.pubkey, seal.content));
    expect(legacyRumor.kind).toBe(14);
    expect(legacyRumor.pubkey).toBe(alice.pk);
    expect(legacyRumor.tags).toEqual([]);
    expect(legacyRumor.id).toBe(getEventHash({ pubkey: alice.pk, created_at: legacyRumor.created_at, kind: 14, tags: [], content: legacyRumor.content }));
    expect(legacyRumor.content.startsWith('bitchat1:')).toBe(true);
    expect(await decodeBitchatEmbedded(legacyRumor.content)).toBe('legacy hello');
    const raw = base64UrlToBytes(legacyRumor.content.slice('bitchat1:'.length))!;
    const packet = (await parseBitchatPacket(raw))!;
    expect(packet.type).toBe(0x11);
    expect(packet.payload[0]).toBe(0x01);
    const idLen = packet.payload[2]!;
    const tlvId = new TextDecoder().decode(packet.payload.slice(3, 3 + idLen));
    expect(tlvId).toBe(rumor.id);
    expect(parsePrivateMessageTlv(packet.payload.slice(1))).toBe('legacy hello');
    // Long text (>255 bytes) and non-DM kinds do not get a legacy wrap.
    expect(await buildBitchatLegacyPeerWrap(buildRumor(alice.pk, 14, [['p', bob.pk]], 'x'.repeat(256), nowSec()), alice.signer, alice.pk, bob.pk)).toBeNull();
    expect(await buildBitchatLegacyPeerWrap(buildRumor(alice.pk, 7, [['p', bob.pk]], '👍', nowSec()), alice.signer, alice.pk, bob.pk)).toBeNull();
  });

  it('builds legacy compact reaction control wraps with unique TLV ids', async () => {
    const alice = identity();
    const bob = identity();
    const wrap = await buildBitchatLegacyControlPeerWrap('[react:ab12cd34:🔥]', 'CTRL-1', alice.signer, alice.pk, bob.pk, nowSec());
    expect(wrap).not.toBeNull();
    expect(wrap!.kind).toBe(1059);
    expect(wrap!.tags).toEqual([['p', bob.pk]]);
    const seal = JSON.parse(decryptLegacyV2(bob.sk, wrap!.pubkey, wrap!.content));
    expect(seal.kind).toBe(13);
    expect(seal.pubkey).toBe(alice.pk);
    const legacyRumor = JSON.parse(decryptLegacyV2(bob.sk, seal.pubkey, seal.content));
    expect(legacyRumor.kind).toBe(14);
    expect(legacyRumor.tags).toEqual([]);
    const decoded = await decodeBitchatEmbeddedPacket(legacyRumor.content);
    expect(decoded).toEqual({ content: '[react:ab12cd34:🔥]', messageId: 'CTRL-1' });
    expect(await buildBitchatLegacyControlPeerWrap('x'.repeat(256), 'CTRL-2', alice.signer, alice.pk, bob.pk, nowSec())).toBeNull();
  });

  it('rejects tampered wrappers, invalid tags, wrong signer binding and malformed rumors', async () => {
    const alice = identity();
    const bob = identity();
    const carol = identity();
    const rumor = aliceRumor(alice.pk, bob.pk, 'integrity');
    const { peerWrap } = await buildWrapsForRumor(rumor, alice.signer, alice.pk, bob.pk, 0);
    await expect(unwrapStandardWrap({ ...peerWrap, content: peerWrap.content.slice(0, -2) + 'AA' }, bob.signer, bob.pk)).rejects.toThrow();
    await expect(unwrapStandardWrap({ ...peerWrap, tags: [['p', bob.pk], ['p', carol.pk]] }, bob.signer, bob.pk)).rejects.toThrow();
    await expect(unwrapStandardWrap({ ...peerWrap, kind: 1 }, bob.signer, bob.pk)).rejects.toThrow();

    // Seal pubkey mismatch (seal signed by carol, rumor claims alice)
    const rumorBase: UnsignedEvent = { pubkey: alice.pk, created_at: nowSec() - 40, kind: 14, tags: [['p', bob.pk]], content: 'spoofed' };
    const badRumor = { ...rumorBase, id: getEventHash(rumorBase) };
    const sealContent = nip44.v2.encrypt(JSON.stringify(badRumor), nip44.v2.utils.getConversationKey(carol.sk, bob.pk));
    const badSeal = finalizeEvent({ kind: 13, created_at: nowSec() - 30, tags: [], content: sealContent }, carol.sk) as Event;
    const badWrap = await manualWrapFromSeal(badSeal, bob.pk);
    await expect(unwrapStandardWrap(badWrap, bob.signer, bob.pk)).rejects.toThrow(/Seal signer/);

    // Rumor id mismatch
    const wrongId = { ...badRumor, id: 'f'.repeat(64) };
    const sealContent2 = nip44.v2.encrypt(JSON.stringify(wrongId), nip44.v2.utils.getConversationKey(alice.sk, bob.pk));
    const seal2 = finalizeEvent({ kind: 13, created_at: nowSec() - 30, tags: [], content: sealContent2 }, alice.sk) as Event;
    const wrap2 = await manualWrapFromSeal(seal2, bob.pk);
    await expect(unwrapStandardWrap(wrap2, bob.signer, bob.pk)).rejects.toThrow(/Invalid rumor/);

    // Seal with tags is invalid
    const goodSealContent = nip44.v2.encrypt(JSON.stringify(rumor), nip44.v2.utils.getConversationKey(alice.sk, bob.pk));
    const taggedSeal = finalizeEvent({ kind: 13, created_at: nowSec() - 30, tags: [['x', 'y']], content: goodSealContent }, alice.sk) as Event;
    const wrap3 = await manualWrapFromSeal(taggedSeal, bob.pk);
    await expect(unwrapStandardWrap(wrap3, bob.signer, bob.pk)).rejects.toThrow(/Invalid seal/);
  });

  it('applies 1:1 participant rules with empty-tag tolerance', () => {
    const alice = identity();
    const bob = identity();
    const carol = identity();
    const selfCopy = buildRumor(bob.pk, 14, [['p', bob.pk], ['p', alice.pk]], 'self copy', nowSec());
    expect(participantForRumor(selfCopy, bob.pk)).toEqual({ peer: alice.pk, selfCopy: true });
    expect(participantForRumor(buildRumor(bob.pk, 14, [['p', bob.pk]], 'no peer', nowSec()), bob.pk)).toBeNull();
    const normal = buildRumor(bob.pk, 14, [['p', alice.pk]], 'hi', nowSec());
    expect(participantForRumor(normal, alice.pk)).toEqual({ peer: bob.pk, selfCopy: false });
    const emptyTags = buildRumor(bob.pk, 14, [], 'legacy plain', nowSec());
    expect(participantForRumor(emptyTags, alice.pk)).toEqual({ peer: bob.pk, selfCopy: false });
    const withSenderP = buildRumor(bob.pk, 14, [['p', alice.pk], ['p', bob.pk]], 'hi', nowSec());
    expect(participantForRumor(withSenderP, alice.pk)).toEqual({ peer: bob.pk, selfCopy: false });
    // Reaction rumors may carry only the target author (the sender) as p tag.
    const authorOnly = buildRumor(bob.pk, 7, [['e', 'a'.repeat(64)], ['p', bob.pk], ['k', '1059']], '👍', nowSec());
    expect(participantForRumor(authorOnly, alice.pk)).toEqual({ peer: bob.pk, selfCopy: false });
    const noSelfP = buildRumor(bob.pk, 14, [['p', carol.pk]], 'not for alice', nowSec());
    expect(participantForRumor(noSelfP, alice.pk)).toBeNull();
    const group = buildRumor(bob.pk, 14, [['p', alice.pk], ['p', carol.pk]], 'group', nowSec());
    expect(participantForRumor(group, alice.pk)).toBeNull();
    const malformedP = buildRumor(bob.pk, 14, [['p', 'not-a-key']], 'bad tag', nowSec());
    expect(participantForRumor(malformedP, alice.pk)).toBeNull();
    // self-copy from carol's perspective: p tags include bob as peer, so valid peer is bob (not sender carol)
    expect(participantForRumor(selfCopy, carol.pk)).toBeNull();
  });

  it('carries encrypted reaction and deletion rumors through NIP-17 layers', async () => {
    const alice = identity();
    const bob = identity();
    const target = '1'.repeat(64);
    const reaction = buildRumor(alice.pk, 7, [['e', target], ['p', bob.pk], ['k', '14']], '👍', nowSec());
    const wraps = await buildWrapsForRumor(reaction, alice.signer, alice.pk, bob.pk, 0);
    const opened = await unwrapStandardWrap(wraps.peerWrap, bob.signer, bob.pk);
    expect(opened.rumor.kind).toBe(7);
    expect(opened.rumor.content).toBe('👍');
    const deletion = buildRumor(alice.pk, 5, [['e', reaction.id], ['p', bob.pk]], '', nowSec());
    const wraps2 = await buildWrapsForRumor(deletion, alice.signer, alice.pk, bob.pk, 0);
    expect((await unwrapStandardWrap(wraps2.selfWrap, alice.signer, alice.pk)).rumor.kind).toBe(5);
  });

  it('wrapSeal preserves a seal and produces a valid wrapper', async () => {
    const alice = identity();
    const bob = identity();
    const rumor = aliceRumor(alice.pk, bob.pk, 'reuse seal');
    const seal = await createSealFor(rumor, alice.signer, bob.pk);
    const wrap = await wrapSeal(seal, bob.pk, 0);
    expect(verifyEvent(wrap)).toBe(true);
    expect(wrap.tags).toEqual([['p', bob.pk]]);
    expect((await unwrapStandardWrap(wrap, bob.signer, bob.pk)).rumor.id).toBe(rumor.id);
  });
});

function outerWrapTags(wrap: Event, expected: string): boolean {
  return wrap.tags.length === 1 && wrap.tags[0]!.length === 2 && wrap.tags[0]![0] === 'p' && wrap.tags[0]![1] === expected;
}

describe('Legacy v2 inbound compatibility', () => {
  it('decrypts legacy v2 envelopes and rejects tampering or wrong recipients', async () => {
    const sender = identity();
    const recipient = identity();
    const other = identity();
    const plain = 'legacy secret hello';
    const ct = encryptLegacyV2ForTests(sender.sk, recipient.pk, plain);
    expect(ct.startsWith('v2:')).toBe(true);
    expect(decryptLegacyV2(recipient.sk, sender.pk, ct)).toBe(plain);
    expect(() => decryptLegacyV2(other.sk, sender.pk, ct)).toThrow();
    const raw = base64UrlToBytes(ct.slice(3))!;
    const tampered = raw.slice();
    tampered[tampered.length - 1]! ^= 0x01;
    expect(() => decryptLegacyV2WithKeys(legacyKeysForPeer(recipient.sk, sender.pk), 'v2:' + bytesToBase64Url(tampered))).toThrow();
    expect(() => decryptLegacyV2(recipient.sk, sender.pk, 'v2:AAAA')).toThrow();
  });

  it('unwraps a legacy kind-1059 envelope through LocalSigner and enforces strict inner/outer tags', async () => {
    const sender = identity();
    const recipient = identity();
    const other = identity();
    const rumorBase: UnsignedEvent = { pubkey: sender.pk, created_at: nowSec() - 20, kind: 14, tags: [], content: 'legacy rumor text' };
    const rumor = { ...rumorBase, id: getEventHash(rumorBase) };
    const sealEnc = encryptLegacyV2ForTests(sender.sk, recipient.pk, JSON.stringify(rumor));
    const seal = finalizeEvent({ kind: 13, created_at: nowSec() - 500, tags: [], content: sealEnc }, sender.sk) as Event;
    const wrapSk = generateSecretKey();
    const wrapEnc = encryptLegacyV2ForTests(wrapSk, recipient.pk, JSON.stringify(seal));
    const wrap = finalizeEvent({ kind: 1059, created_at: nowSec() - 700, tags: [['p', recipient.pk]], content: wrapEnc }, wrapSk) as Event;
    const out = await unwrapLegacyWrap(wrap, recipient.signer, recipient.pk);
    expect(out.rumor.content).toBe('legacy rumor text');
    expect(out.rumor.pubkey).toBe(sender.pk);
    expect(outerWrapTags(wrap, recipient.pk)).toBe(true);
    await expect(unwrapLegacyWrap(wrap, other.signer, other.pk)).rejects.toThrow();
    await expect(unwrapLegacyWrap({ ...wrap, tags: [['p', recipient.pk], ['x', 'y']] }, recipient.signer, recipient.pk)).rejects.toThrow();
    // Inner tags: [["p", recipient]] is accepted; arbitrary third-party tags rejected.
    const rumorP: UnsignedEvent = { pubkey: sender.pk, created_at: nowSec() - 20, kind: 14, tags: [['p', recipient.pk]], content: 'with p' };
    const sealP = finalizeEvent({ kind: 13, created_at: nowSec() - 500, tags: [], content: encryptLegacyV2ForTests(sender.sk, recipient.pk, JSON.stringify({ ...rumorP, id: getEventHash(rumorP) })) }, sender.sk) as Event;
    const wrapP = finalizeEvent({ kind: 1059, created_at: nowSec() - 700, tags: [['p', recipient.pk]], content: encryptLegacyV2ForTests(wrapSk, recipient.pk, JSON.stringify(sealP)) }, wrapSk) as Event;
    expect((await unwrapLegacyWrap(wrapP, recipient.signer, recipient.pk)).rumor.content).toBe('with p');
    const rumorBad: UnsignedEvent = { pubkey: sender.pk, created_at: nowSec() - 20, kind: 14, tags: [['p', recipient.pk], ['x', 'y']], content: 'bad tags' };
    const sealBad = finalizeEvent({ kind: 13, created_at: nowSec() - 500, tags: [], content: encryptLegacyV2ForTests(sender.sk, recipient.pk, JSON.stringify({ ...rumorBad, id: getEventHash(rumorBad) })) }, sender.sk) as Event;
    const wrapBad = finalizeEvent({ kind: 1059, created_at: nowSec() - 700, tags: [['p', recipient.pk]], content: encryptLegacyV2ForTests(wrapSk, recipient.pk, JSON.stringify(sealBad)) }, wrapSk) as Event;
    await expect(unwrapLegacyWrap(wrapBad, recipient.signer, recipient.pk)).rejects.toThrow();
  });
});

function makeTlv(messageId: string, content: string): Buffer {
  const id = Buffer.from(messageId, 'utf8');
  const body = Buffer.from(content, 'utf8');
  const parts: Buffer[] = [Buffer.from([0x00, id.length]), id];
  if (body.length <= 255) {
    parts.push(Buffer.from([0x01, body.length]), body);
  } else {
    const len = Buffer.alloc(2);
    len.writeUInt16BE(body.length, 0);
    parts.push(Buffer.from([0x02]), len, body);
  }
  return Buffer.concat(parts);
}

function makeBitchatPacket(opts: { messageId: string; content: string; compressed?: 'zlib' | 'raw'; payloadType?: number; packetType?: number; withRecipient?: boolean; version?: 1 | 2 }): Uint8Array {
  const version = opts.version ?? 1;
  const tlv = makeTlv(opts.messageId, opts.content);
  let payload = Buffer.concat([Buffer.from([opts.payloadType ?? 0x01]), tlv]);
  let compressed = false;
  let originalSize = 0;
  if (opts.compressed) {
    compressed = true;
    originalSize = payload.length;
    payload = opts.compressed === 'raw' ? deflateRawSync(payload) : deflateSync(payload);
  }
  const headerSize = version === 2 ? 16 : 14;
  const lenFieldBytes = version === 2 ? 4 : 2;
  const totalPayloadLen = payload.length + (compressed ? lenFieldBytes : 0);
  const header = Buffer.alloc(headerSize);
  header[0] = version;
  header[1] = opts.packetType ?? 0x11;
  header[2] = 7;
  header.writeBigUInt64BE(BigInt(1700000000000), 3);
  let flags = 0;
  if (opts.withRecipient !== false) flags |= 0x01;
  if (compressed) flags |= 0x04;
  header[11] = flags;
  if (version === 2) header.writeUInt32BE(totalPayloadLen, 12);
  else header.writeUInt16BE(totalPayloadLen, 12);
  const parts: Buffer[] = [header, Buffer.alloc(8, 1)];
  if (opts.withRecipient !== false) parts.push(Buffer.alloc(8, 2));
  if (compressed) {
    if (version === 2) {
      const b = Buffer.alloc(4);
      b.writeUInt32BE(originalSize, 0);
      parts.push(b);
    } else {
      const b = Buffer.alloc(2);
      b.writeUInt16BE(originalSize, 0);
      parts.push(b);
    }
  }
  parts.push(payload);
  // trailing padding bytes (real packets are PKCS#7 padded; parser ignores bytes beyond frame)
  parts.push(Buffer.alloc(16, 0));
  return new Uint8Array(Buffer.concat(parts));
}

describe('embedded packets', () => {
  it('parses private message TLVs (1-byte and extended 2-byte content)', () => {
    expect(parsePrivateMessageTlv(makeTlv('m1', 'hello'))).toBe('hello');
    const long = 'x'.repeat(300);
    expect(parsePrivateMessageTlv(makeTlv('m2', long))).toBe(long);
    expect(parsePrivateMessageTlv(new Uint8Array([0x00, 0x01, 0x61, 0x99, 0x01, 0x61]))).toBeNull();
    expect(parsePrivateMessageTlv(new Uint8Array([0x01, 0x01, 0x61]))).toBeNull(); // no message id
  });

  it('decodes uncompressed and compressed embedded private messages', async () => {
    const text = 'hello from embedded';
    for (const variant of [{}, { compressed: 'zlib' as const }, { compressed: 'raw' as const }, { version: 2 as const, compressed: 'zlib' as const }, { withRecipient: false }]) {
      const packet = makeBitchatPacket({ messageId: 'mid-1', content: text, ...variant });
      const embedded = 'bitchat1:' + bytesToBase64Url(packet);
      expect(await decodeBitchatEmbedded(embedded)).toBe(text);
      const parsed = await parseBitchatPacket(packet);
      expect(parsed?.type).toBe(0x11);
    }
    const longMarker = '[bitchat-media:v1:' + 'A'.repeat(400) + ']';
    const compressed = 'bitchat1:' + bytesToBase64Url(makeBitchatPacket({ messageId: 'mid-2', content: longMarker, compressed: 'zlib' }));
    expect(await decodeBitchatEmbedded(compressed)).toBe(longMarker);
  });

  it('rejects unsupported/malformed/oversized embedded packets safely', async () => {
    expect(await decodeBitchatEmbedded('not-bitchat')).toBeNull();
    expect(await decodeBitchatEmbedded('bitchat1:@@@')).toBeNull();
    expect(await decodeBitchatEmbedded('bitchat1:' + bytesToBase64Url(new Uint8Array([1, 2, 3])))).toBeNull();
    expect(await decodeBitchatEmbedded('bitchat1:' + bytesToBase64Url(makeBitchatPacket({ messageId: 'a', content: 'group', packetType: 0x25 })))).toBeNull();
    expect(await decodeBitchatEmbedded('bitchat1:' + bytesToBase64Url(makeBitchatPacket({ messageId: 'a', content: 'receipt', payloadType: 0x03 })))).toBeNull();
    expect(await decodeBitchatEmbedded('bitchat1:' + 'A'.repeat(100_001))).toBeNull();
    // truncated packet
    const good = makeBitchatPacket({ messageId: 'a', content: 'hello' });
    expect(await parseBitchatPacket(good.slice(0, 20))).toBeNull();
  });

  it('encodes Bitchat-compatible bitchat1 packets for Nostr DMs (plain and extended media marker)', async () => {
    const ts = 1_700_000_000_123;
    const encoded = encodeBitchatEmbedded('hello heaven', { messageId: 'mid-fixed', timestampMs: ts })!;
    expect(await decodeBitchatEmbeddedPacket(encoded)).toEqual({ content: 'hello heaven', messageId: 'mid-fixed' });
    expect(encoded.startsWith('bitchat1:')).toBe(true);
    expect(await decodeBitchatEmbedded(encoded)).toBe('hello heaven');
    const bytes = base64UrlToBytes(encoded.slice('bitchat1:'.length))!;
    expect(bytes.length % 256).toBe(0);
    expect(bytes.length).toBeLessThanOrEqual(2048);
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    expect(bytes[0]).toBe(1);
    expect(bytes[1]).toBe(0x11);
    expect(bytes[2]).toBe(7);
    expect(dv.getBigUint64(3, false)).toBe(BigInt(ts));
    expect(bytes[11]).toBe(0); // no recipient/signature/compression flags
    const parsed = (await parseBitchatPacket(bytes))!;
    expect(parsed.version).toBe(1);
    expect(parsed.type).toBe(0x11);
    expect(parsed.payload[0]).toBe(0x01); // NoisePayloadType.privateMessage
    expect(Array.from(parsed.payload.slice(1, 5))).toEqual([0x00, 9, 0x6d, 0x69]); // TLV messageID 'mid-...'

    const descriptor = {
      v: 1,
      u: 'https://blossom.test/abc123',
      k: bytesToBase64Url(new Uint8Array(32).fill(5)),
      h: 'a'.repeat(64),
      p: 'b'.repeat(64),
      m: 'image/jpeg',
      n: 'photo.jpg',
      s: 1000,
    };
    const marker = bitchatMediaMarker(descriptor);
    expect(utf8Bytes(marker).length).toBeGreaterThan(255);
    expect(bitchatEmbeddedFits(marker)).toBe(true);
    const ext = encodeBitchatEmbedded(marker, { messageId: 'm2', timestampMs: ts + 10 })!;
    expect(ext).not.toBeNull();
    expect(await decodeBitchatEmbedded(ext)).toBe(marker);
    const extPacket = (await parseBitchatPacket(base64UrlToBytes(ext.slice('bitchat1:'.length))!))!;
    expect(extPacket.payload[0]).toBe(0x01);
    expect(extPacket.payload[1]).toBe(0x00);
    expect(extPacket.payload[2]).toBe(2); // 'm2'
    expect(extPacket.payload[5]).toBe(0x02); // extendedContent TLV
    const extLen = (extPacket.payload[6]! << 8) | extPacket.payload[7]!;
    expect(extLen).toBe(utf8Bytes(marker).length);
    expect(new TextDecoder().decode(extPacket.payload.slice(8, 8 + extLen))).toBe(marker);

    // Plain text over 255 bytes is not encoded (matches Bitchat); empty/oversized markers are rejected.
    expect(bitchatEmbeddedFits('x'.repeat(256))).toBe(false);
    expect(encodeBitchatEmbedded('x'.repeat(256))).toBeNull();
    expect(encodeBitchatEmbedded('')).toBeNull();
    expect(encodeBitchatEmbedded(`[bitchat-media:v1:${'A'.repeat(16_001)}]`)).toBeNull();
  });

  it('wraps embedded Bitchat packets in standard NIP-17 envelopes', async () => {
    const alice = identity();
    const bob = identity();
    const embedded = encodeBitchatEmbedded('native hello', { messageId: 'mid-1' })!;
    const rumor = buildRumor(alice.pk, 14, [['p', bob.pk], ['client', 'heaven']], embedded, nowSec());
    const { peerWrap } = await buildWrapsForRumor(rumor, alice.signer, alice.pk, bob.pk, 0);
    const opened = await unwrapStandardWrap(peerWrap, bob.signer, bob.pk);
    expect(opened.rumor.content).toBe(embedded);
    expect(await decodeBitchatEmbedded(opened.rumor.content)).toBe('native hello');
  });
});

describe('encrypted media markers', () => {
  it('round-trips marker encode/parse and validates descriptors', async () => {
    const plain = utf8Bytes('tiny-image-bytes');
    const { blob, descriptor } = await encryptBitchatMediaForTests(plain, { u: 'https://blossom.test/abc123', m: 'image/png', n: 'photo.png' });
    const marker = bitchatMediaMarker(descriptor);
    expect(marker.startsWith('[bitchat-media:v1:')).toBe(true);
    const parsed = parseBitchatMediaMarker(marker);
    expect(parsed).toEqual(descriptor);
    expect(bitchatMediaKind(parsed!)).toBe('image');
    const mockFetch = (async () => new Response(blob.slice().buffer, { status: 200 })) as unknown as typeof fetch;
    expect(await decryptBitchatMedia(parsed!, mockFetch)).toEqual(plain);

    // tampered ciphertext / wrong key / hash mismatch
    const badBlob = blob.slice();
    badBlob[20]! ^= 0xff;
    const badFetch = (async () => new Response(badBlob.slice().buffer, { status: 200 })) as unknown as typeof fetch;
    await expect(decryptBitchatMedia(parsed!, badFetch)).rejects.toThrow(/integrity/i);
    const wrongKeyDesc = { ...parsed!, k: bytesToBase64Url(randomBytes(32)) };
    await expect(decryptBitchatMedia(wrongKeyDesc, mockFetch)).rejects.toThrow(/decrypt/i);
    await expect(decryptBitchatMedia({ ...parsed!, p: '0'.repeat(64) }, mockFetch)).rejects.toThrow(/integrity/i);
    const failingFetch = (async () => new Response('no', { status: 404 })) as unknown as typeof fetch;
    await expect(decryptBitchatMedia(parsed!, failingFetch)).rejects.toThrow(/HTTP 404/);

    // descriptor validation
    expect(parseBitchatMediaMarker('[bitchat-media:v1:not-json]')).toBeNull();
    const b64 = (obj: unknown) => bytesToBase64Url(utf8Bytes(JSON.stringify(obj)));
    expect(parseBitchatMediaMarker(`[bitchat-media:v1:${b64({ ...descriptor, v: 2 })}]`)).toBeNull();
    expect(parseBitchatMediaMarker(`[bitchat-media:v1:${b64({ ...descriptor, u: 'http://insecure.test/a' })}]`)).toBeNull();
    expect(parseBitchatMediaMarker(`[bitchat-media:v1:${b64({ ...descriptor, m: 'image/svg+xml' })}]`)).toBeNull();
    expect(parseBitchatMediaMarker(`[bitchat-media:v1:${b64({ ...descriptor, m: 'text/html' })}]`)).toBeNull();
    expect(parseBitchatMediaMarker(`[bitchat-media:v1:${b64({ ...descriptor, s: 10 * 1024 * 1024 })}]`)).toBeNull();
    expect(parseBitchatMediaMarker(`[bitchat-media:v1:${b64({ ...descriptor, h: 'not-hex' })}]`)).toBeNull();
    expect(parseBitchatMediaMarker(`[bitchat-media:v1:${b64({ ...descriptor, k: 'AAAA' })}]`)).toBeNull();
    expect(parseBitchatMediaMarker(`[bitchat-media:v1:${b64({ ...descriptor, s: 0 })}]`)).toBeNull();
  });
});

describe('misc helpers', () => {
  it('base64url and base64 helpers round-trip and reject junk', () => {
    const b = randomBytes(32);
    expect(bytesToBase64Url(base64UrlToBytes(bytesToBase64Url(b))!)).toBe(bytesToBase64Url(b));
    expect(base64UrlToBytes('not valid!!')).toBeNull();
    expect(bytesToBase64(b).length).toBeGreaterThan(0);
    expect(bytesToHexString(b)).toMatch(/^[0-9a-f]{64}$/);
    expect(isPlausibleRumorTime(nowSec() - 10)).toBe(true);
    expect(isPlausibleRumorTime(nowSec() + 5000)).toBe(false);
    const bundle = nip19.nsecEncode(b);
    expect(bundle.startsWith('nsec1')).toBe(true);
  });
});
