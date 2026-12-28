import { describe, expect, it } from 'vitest';
import { generateSecretKey, getPublicKey, finalizeEvent, getEventHash, type UnsignedEvent } from 'nostr-tools/pure';
import * as nip19 from 'nostr-tools/nip19';
import { DEFAULTS, DEFAULT_RELAYS, STORAGE_KEYS, THEMES } from '../../src/config';
import {
  parseSettings,
  normalizeForFilter,
  parsePubkeyInput,
  isValidRelayUrl,
  normalizeRelayUrl,
  isHttpsUrl,
  stripControlChars,
  displayTime,
  formatStamp,
  generateAngelName,
  nowSec,
  storageGet,
  storageSet,
  userColorIndex,
} from '../../src/utils';
import { generateKeyBundle, parseSecretKey } from '../../src/signer';
import {
  normalizeIncomingReactionContent,
  validateEventShape,
  validateReactionContent,
  normalizeGeohash,
  extractReplyRef,
  validateRumorObject,
  validateSignedEventForTemplate,
} from '../../src/nostr/validate';
import { parseCommandLine, lookupCommand, allCommandNames, COMMANDS } from '../../src/commands';
import { rateLimitRetryMs } from '../../src/nostr/rateLimit';

describe('keys and generation', () => {
  it('accepts nsec and hex, deriving the same public key', () => {
    const sk = generateSecretKey();
    const pk = getPublicKey(sk);
    const hex = Array.from(sk, (b) => b.toString(16).padStart(2, '0')).join('');
    const a = parseSecretKey(hex);
    const b = parseSecretKey(generateKeyBundleFrom(sk));
    expect(a?.pubkey).toBe(pk);
    expect(b?.pubkey).toBe(pk);
    a?.secretKey.fill(0);
    b?.secretKey.fill(0);
  });

  it('generates default angel usernames as angel + 4 CSPRNG digits', () => {
    const names = new Set<string>();
    for (let i = 0; i < 40; i++) {
      const name = generateAngelName();
      expect(name).toMatch(/^angel\d{4}$/);
      names.add(name);
    }
    expect(names.size).toBeGreaterThan(30);
  });

  it('generates distinct valid keys', () => {
    const a = generateKeyBundle();
    const b = generateKeyBundle();
    expect(a.pubkey).toMatch(/^[0-9a-f]{64}$/);
    expect(a.nsec).toMatch(/^nsec1/);
    expect(a.npub).toMatch(/^npub1/);
    expect(a.pubkey).not.toBe(b.pubkey);
    a.secretKey.fill(0);
    b.secretKey.fill(0);
  });

  it('rejects malformed keys without throwing', () => {
    expect(parseSecretKey('')).toBeNull();
    expect(parseSecretKey('not-a-key')).toBeNull();
    expect(parseSecretKey('nsec1invalid')).toBeNull();
    expect(parseSecretKey('z'.repeat(64))).toBeNull();
    expect(parseSecretKey('00'.repeat(32))).toBeNull();
    expect(parseSecretKey('zz'.repeat(32))).toBeNull();
  });
});

function generateKeyBundleFrom(sk: Uint8Array): string {
  return nip19.nsecEncode(sk);
}

describe('validation helpers', () => {
  it('normalizes relay URLs and refuses unsafe ones', () => {
    expect(normalizeRelayUrl(' wss://Relay.Example.com/ ', false)).toBe('wss://relay.example.com');
    expect(normalizeRelayUrl('https://relay.example.com', false)).toBeNull();
    expect(normalizeRelayUrl('wss://user:pass@relay.example.com', false)).toBeNull();
    expect(normalizeRelayUrl('wss://relay.example.com/#frag', false)).toBeNull();
    expect(normalizeRelayUrl('ws://relay.example.com', false)).toBeNull();
    expect(isValidRelayUrl('ws://localhost:7777', true)).toBe(true);
    expect(isValidRelayUrl('ws://localhost:7777', false)).toBe(false);
    expect(isHttpsUrl('https://example.com/a.png')).toBe(true);
    expect(isHttpsUrl('http://example.com/a.png')).toBe(false);
    expect(isHttpsUrl('javascript:alert(1)')).toBe(false);
  });

  it('validates geohashes against the base32 alphabet without a/i/l/o', () => {
    expect(normalizeGeohash(' U4PRUY ')).toBe('u4pruy');
    expect(normalizeGeohash('9q8yy')).toBe('9q8yy');
    expect(normalizeGeohash('abc')).toBeNull(); // contains a
    expect(normalizeGeohash('extraz')).toBeNull(); // contains a
    expect(normalizeGeohash('newhome')).toBeNull(); // contains o
    expect(normalizeGeohash('u4pruy-')).toBeNull();
    expect(normalizeGeohash('u'.repeat(13))).toBeNull();
  });

  it('parses identity inputs only as npub / nprofile / hex (never display names)', () => {
    const pk = 'a'.repeat(64);
    expect(parsePubkeyInput(pk)).toBe(pk);
    expect(parsePubkeyInput(pk.toUpperCase())).toBe(pk);
    expect(parsePubkeyInput('alice')).toBeNull();
    expect(parsePubkeyInput('@alice')).toBeNull();
    expect(parsePubkeyInput('npub1invalid')).toBeNull();
  });

  it('parses simplified settings: fixed relays, outgoing/incoming PoW, themes and legacy migration', () => {
    expect(DEFAULTS.pow).toEqual({ publicMine: 12, dmMine: 12, publicMin: 0, dmMin: 0 });
    const s = parseSettings(undefined);
    expect(s.pow.publicMine).toBe(12);
    expect(s.pow.dmMine).toBe(12);
    expect(s.pow.publicMin).toBe(0);
    expect(s.pow.dmMin).toBe(0);
    expect(s.crtEffects).toBe(true);
    expect(s.theme).toBe('neuromancer');
    expect(DEFAULT_RELAYS).toEqual(expect.arrayContaining(['wss://relay.primal.net', 'wss://relay.ditto.pub', 'wss://nostr.data.haus']));
    expect(DEFAULT_RELAYS.length).toBeGreaterThanOrEqual(20);
    expect(s.relays).toEqual(DEFAULT_RELAYS);
    // Persisted relay lists are ignored; incoming PoW minimums are restored and validated.
    const sanitized = parseSettings({ relays: ['wss://a.example'], inboxRelays: ['wss://inbox.example'], powBits: 9, powPublicMin: 6, powDmMin: 8, effects: false, theme: 'cyberpunk' });
    expect(sanitized.relays).toEqual(DEFAULT_RELAYS);
    expect(sanitized.pow).toEqual({ publicMine: 9, dmMine: 9, publicMin: 6, dmMin: 8 });
    expect(sanitized.crtEffects).toBe(false);
    expect(sanitized.theme).toBe('cyberpunk');
    // Refreshed scheme names and migration from the earlier theme ids.
    expect(THEMES.map((t) => t.name)).toEqual(['Aperture', 'Coldwave', 'Blade Runner', 'Matrix', 'Burning Chrome', 'Vyperpunk', 'Cyberpunk 2077']);
    expect(parseSettings({}).hideTimestamps).toBe(false);
    expect(parseSettings({ hideTimestamps: true }).hideTimestamps).toBe(true);
    expect(parseSettings({ hideTimestamps: 'yes' }).hideTimestamps).toBe(false);
    expect(parseSettings({}).hideFiltered).toBe(false);
    expect(parseSettings({ hideFiltered: true }).hideFiltered).toBe(true);
    expect(parseSettings({ hideFiltered: 'yes' }).hideFiltered).toBe(false);
    expect(parseSettings({ theme: 'ghost' }).theme).toBe('coldwave');
    expect(parseSettings({ theme: 'tron' }).theme).toBe('coldwave');
    expect(parseSettings({ theme: 'coldwave' }).theme).toBe('coldwave');
    expect(parseSettings({ theme: 'snow-crash' }).theme).toBe('burning-chrome');
    expect(parseSettings({ theme: 'akira' }).theme).toBe('hardwired');
    expect(parseSettings({ theme: 'redline' }).theme).toBe('hardwired');
    expect(parseSettings({ theme: 'hardwired' }).theme).toBe('hardwired');
    expect(parseSettings({ theme: 'altered-carbon' }).theme).toBe('cyberpunk');
    expect(parseSettings({ theme: 'burning-chrome' }).theme).toBe('burning-chrome');
    expect(parseSettings({ theme: 'not-a-theme', powBits: 99, powPublicMin: -1, powDmMin: 40 })).toMatchObject({ theme: 'neuromancer', pow: { publicMine: 12, dmMine: 12, publicMin: 0, dmMin: 0 } });
    // Legacy nested pow shape migrates: single outgoing value, incoming thresholds preserved.
    const legacy = parseSettings({ pow: { publicMine: 14, dmMine: 8, publicMin: 12, dmMin: 4 }, crtEffects: true });
    expect(legacy.pow).toEqual({ publicMine: 14, dmMine: 14, publicMin: 12, dmMin: 4 });
    expect(legacy.theme).toBe('neuromancer');
  });

  it('storage helpers degrade gracefully when storage throws', () => {
    const throwing = {
      getItem() { throw new Error('denied'); },
      setItem() { throw new Error('quota'); },
      removeItem() { throw new Error('denied'); },
      clear() { throw new Error('denied'); },
    };
    expect(storageGet(throwing, 'x')).toEqual({ ok: false, error: 'unavailable' });
    expect(storageSet(throwing, 'x', 'y')).toBe(false);
    expect(storageGet(null, 'x').error).toBe('unavailable');
  });

  it('strips controls/bidi and normalizes filter text', () => {
    expect(stripControlChars('hi\u0000\u202ethere', false)).toBe('hithere');
    expect(normalizeForFilter('  Secret\u200bWORD ').trim()).toBe('secretword');
  });

  it('clamps future display times and gives stable user colors', () => {
    const future = nowSec() + 99999;
    expect(displayTime(future)).toBeLessThanOrEqual(nowSec() + 300);
    expect(userColorIndex('a'.repeat(64))).toBe(userColorIndex('a'.repeat(64)));
    expect(userColorIndex('a'.repeat(64))).toBeLessThan(8);
  });

  it('shows HH:MM for today and an explicit local date for old messages', () => {
    const now = new Date(2026, 11, 28, 15, 30).getTime() / 1000;
    const today = new Date(2026, 11, 28, 9, 5).getTime() / 1000;
    const old = new Date(2026, 11, 26, 23, 59).getTime() / 1000;
    expect(formatStamp(today, now)).toBe('09:05');
    expect(formatStamp(old, now)).toBe('2026-12-26 23:59');
  });

  it('validates event shape, signature and future timestamps', () => {
    const sk = generateSecretKey();
    const ev = finalizeEvent({ kind: 1, created_at: nowSec() - 5, tags: [['g', 'u4pruy']], content: 'hello' }, sk);
    expect(validateEventShape(ev)?.id).toBe(ev.id);
    expect(validateEventShape({ ...ev, content: 'tampered' })).toBeNull();
    expect(validateEventShape({ ...ev, sig: '0'.repeat(128) })).toBeNull();
    expect(validateEventShape({ ...ev, tags: 'nope' })).toBeNull();
    expect(validateEventShape({ ...ev, created_at: nowSec() + 4000 })).toBeNull();
    expect(validateEventShape({ ...ev, kind: 1, content: 'x'.repeat(10001) }, {})).toBeNull();
  });

  it('validates remote signer events strictly against their template', () => {
    const sk = generateSecretKey();
    const pk = getPublicKey(sk);
    const template = { kind: 1, created_at: nowSec() - 3, tags: [['g', 'u4pruy']], content: 'via signer' };
    const good = finalizeEvent(template, sk);
    expect(validateSignedEventForTemplate(good, template, pk)?.id).toBe(good.id);
    expect(validateSignedEventForTemplate({ ...good, content: 'changed' }, template, pk)).toBeNull();
    expect(validateSignedEventForTemplate({ ...good, tags: [['g', 'other']] }, template, pk)).toBeNull();
    expect(validateSignedEventForTemplate(good, template, 'b'.repeat(64))).toBeNull();
  });

  it('validates and normalizes reaction content', () => {
    expect(validateReactionContent('👍')).toBe('👍');
    expect(validateReactionContent('ok')).toBe('ok');
    expect(validateReactionContent('')).toBeNull();
    expect(validateReactionContent('   ')).toBeNull();
    expect(validateReactionContent('a'.repeat(65))).toBeNull();
    expect(validateReactionContent('line\nbreak')).toBeNull();
    expect(validateReactionContent('\u202eink')).toBeNull();
    expect(normalizeIncomingReactionContent('+')).toBe('👍');
    expect(normalizeIncomingReactionContent('')).toBe('👍');
    expect(normalizeIncomingReactionContent('-')).toBe('👎');
  });

  it('parses NIP-10 marked and positional reply references', () => {
    const root = 'a'.repeat(64);
    const parent = 'b'.repeat(64);
    expect(extractReplyRef([['e', root, '', 'root']]).eId).toBe(root);
    expect(extractReplyRef([['e', root, '', 'root'], ['e', parent, '', 'reply']]).eId).toBe(parent);
    expect(extractReplyRef([['e', root], ['e', parent]]).eId).toBe(parent);
    expect(extractReplyRef([]).eId).toBeUndefined();
  });

  it('recomputes rumor ids and rejects signed rumors', () => {
    const sk = generateSecretKey();
    const pk = getPublicKey(sk);
    const unsigned: UnsignedEvent = { pubkey: pk, created_at: nowSec() - 5, kind: 14, tags: [['p', 'b'.repeat(64)]], content: 'hi' };
    const id = getEventHash(unsigned);
    expect(validateRumorObject({ ...unsigned, id })?.rumor.id).toBe(id);
    expect(validateRumorObject(unsigned)?.rumor.id).toBe(id);
    expect(validateRumorObject({ ...unsigned, id: 'c'.repeat(64) })).toBeNull();
    expect(validateRumorObject({ ...unsigned, id, sig: '0'.repeat(128) })).toBeNull();
  });

  it('parses Vim-style command lines: only ":" is a prefix, "/" is plain text', () => {
    expect(parseCommandLine(':join u4pruy')).toEqual({ rawName: 'join', argsText: 'u4pruy', args: ['u4pruy'] });
    expect(parseCommandLine('join u4pruy')).toEqual({ rawName: 'join', argsText: 'u4pruy', args: ['u4pruy'] });
    expect(parseCommandLine(':msg npub1abc hello world')).toEqual({ rawName: 'msg', argsText: 'npub1abc hello world', args: ['npub1abc', 'hello', 'world'] });
    expect(parseCommandLine('/join u4pruy')?.rawName).toBe('/join');
    expect(parseCommandLine(':')).toBeNull();
    expect(parseCommandLine('   ')).toBeNull();
    expect(lookupCommand('dm')?.def.name).toBe('msg');
    expect(lookupCommand('whois')?.def.name).toBe('profile');
    expect(lookupCommand('h')?.def.name).toBe('help');
    expect(lookupCommand('q')?.def.name).toBe('q');
    expect(lookupCommand('notes')?.def.name).toBe('notes');
    expect(lookupCommand('logout')).toBeNull();
    expect(lookupCommand('lock')).toBeNull();
    expect(lookupCommand('wipe')?.def.name).toBe('panic');
    expect(lookupCommand('nope')).toBeNull();
    expect(COMMANDS.some((c) => c.name === 'mention' || c.name === 'reply')).toBe(false);
    // single source of truth: every command + alias resolves back to its definition
    for (const row of allCommandNames()) {
      expect(lookupCommand(row.name)?.def.name).toBe(row.canonical);
    }
    expect(STORAGE_KEYS.settings).toBe('heaven:settings:v1');
  });

  it('recognizes relay rate limits and parses their retry delays', () => {
    expect(rateLimitRetryMs('rate-limited: slow down')).toBe(5000);
    expect(rateLimitRetryMs('Too many requests; retry after 12s')).toBe(12000);
    expect(rateLimitRetryMs('error: quota exceeded, try again in 2 minutes')).toBe(120000);
    expect(rateLimitRetryMs('429: retry in 30')).toBe(30000);
    expect(rateLimitRetryMs('rate-limited: retry after 0s')).toBe(1000);
    expect(rateLimitRetryMs('blocked: no')).toBeNull();
  });
});
