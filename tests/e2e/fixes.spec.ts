import { test, expect, type Page } from '@playwright/test';
import { createHash } from 'node:crypto';
import * as nip19 from 'nostr-tools/nip19';
import { unwrapEvent as unwrapNip17Event } from 'nostr-tools/nip17';
import { verifyEvent } from 'nostr-tools/pure';
import { buildSeed, makeEvent, makeDmWrap, makeLegacyDmWrap, profileEvent, unwrapDmWrap, unwrapLegacyDmWrap } from './seed';
import { connectionList, installFakeRelay, publishedEvents, publishedOn, pushEvent, pushNotice, seedEvents, seedRelayOnly } from './fake-relay';
import { bootFresh, dismissToast, enterInsert, joinChannel, openFold, openMessageMenu, openSettings, switchIdentity } from './helpers';
import { decodeBitchatEmbedded, decodeBitchatEmbeddedPacket, encodeBitchatEmbedded, parseBitchatPacket } from '../../src/nostr/embedded';
import { base64UrlToBytes } from '../../src/utils';
import { validatedDifficulty } from '../../src/nostr/powCore';

const suffix = (pk: string): string => pk.slice(-4);
const PNG_1X1_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const JPEG_2X2_BASE64 = '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAUDBAQEAwUEBAQFBQUGBwwIBwcHBw8LCwkMEQ8SEhEPERETFhwXExQaFRERGCEYGh0dHx8fExciJCIeJBweHx7/2wBDAQUFBQcGBw4ICA4eFBEUHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh7/wAARCAACAAIDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDpaKKK/nc/dj//2Q==';
const sha256HexNode = (buf: Buffer): string => createHash('sha256').update(buf).digest('hex');
const CORS_HEADERS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, PUT, OPTIONS',
  'access-control-allow-headers': 'authorization, content-type',
};

function jpegSegment(marker: number, payload: Buffer): Buffer {
  const out = Buffer.alloc(4 + payload.length);
  out[0] = 0xff;
  out[1] = marker;
  out.writeUInt16BE(payload.length + 2, 2);
  payload.copy(out, 4);
  return out;
}

/** A valid 2x2 JPEG with real-looking EXIF (Artist tag), XMP, ICC, and comment metadata attached. */
function metadataJpeg(): Buffer {
  const base = Buffer.from(JPEG_2X2_BASE64, 'base64');
  const artist = Buffer.from('SECRET_EXIF_GPS\0', 'ascii');
  const tiff = Buffer.alloc(38 + artist.length);
  tiff.write('MM', 0, 'ascii');
  tiff.writeUInt16BE(42, 2);
  tiff.writeUInt32BE(8, 4);
  tiff.writeUInt16BE(2, 8); // IFD0 entry count
  // Orientation = 1
  tiff.writeUInt16BE(0x0112, 10);
  tiff.writeUInt16BE(3, 12);
  tiff.writeUInt32BE(1, 14);
  tiff.writeUInt16BE(1, 18);
  // Artist = SECRET_EXIF_GPS
  tiff.writeUInt16BE(0x013b, 22);
  tiff.writeUInt16BE(2, 24);
  tiff.writeUInt32BE(artist.length, 26);
  tiff.writeUInt32BE(38, 30);
  tiff.writeUInt32BE(0, 34);
  artist.copy(tiff, 38);
  const exif = jpegSegment(0xe1, Buffer.concat([Buffer.from('Exif\0\0', 'binary'), tiff]));
  const xmp = jpegSegment(0xe1, Buffer.from('http://ns.adobe.com/xap/1.0/\0<x:xmpmeta>SECRET_XMP</x:xmpmeta>', 'binary'));
  const icc = jpegSegment(0xe2, Buffer.from('ICC_PROFILE\0SECRET_ICC', 'binary'));
  const comment = jpegSegment(0xfe, Buffer.from('SECRET_COMMENT', 'utf8'));
  return Buffer.concat([base.subarray(0, 2), exif, xmp, icc, comment, base.subarray(2)]);
}

function expectNoJpegMetadata(buf: Buffer): void {
  expect(buf.length).toBeGreaterThan(100);
  expect(buf[0]).toBe(0xff);
  expect(buf[1]).toBe(0xd8);
  const markers: number[] = [];
  let i = 2;
  while (i + 1 < buf.length) {
    if (buf[i] !== 0xff) break;
    const marker = buf[i + 1]!;
    if (marker === 0xd9 || marker === 0xda) break;
    if (marker >= 0xd0 && marker <= 0xd7) {
      i += 2;
      continue;
    }
    if (i + 3 >= buf.length) break;
    const len = buf.readUInt16BE(i + 2);
    markers.push(marker);
    i += 2 + len;
  }
  expect(markers).toContain(0xdb); // still a real JPEG frame (DQT present)
  expect(markers.filter((m) => (m >= 0xe1 && m <= 0xef) || m === 0xfe)).toEqual([]);
  const text = buf.toString('latin1');
  for (const secret of ['Exif', 'SECRET_EXIF_GPS', 'SECRET_XMP', 'SECRET_ICC', 'SECRET_COMMENT', 'xmpmeta']) {
    expect(text).not.toContain(secret);
  }
}

function unwrapWithStandardClient(wrap: any, sk: Uint8Array): { id: string; pubkey: string; kind: number; content: string; tags: string[][] } {
  return unwrapNip17Event(wrap, sk) as unknown as { id: string; pubkey: string; kind: number; content: string; tags: string[][] };
}

async function runCommand(page: Page, cmd: string): Promise<void> {
  const chip = page.locator('.mode-chip');
  const mode = await chip.innerText();
  if (mode.includes('INSERT') || mode.includes('COMMAND')) {
    await page.keyboard.press('Escape');
    await expect(chip).toContainText('NORMAL');
  }
  await page.locator('.top-title').click();
  await page.keyboard.press(':');
  await expect(chip).toContainText('COMMAND');
  await expect(page.locator('.composer-indicator')).toHaveText(':');
  await page.keyboard.type(cmd);
  await page.keyboard.press('Enter');
}

const notesNav = (page: Page) => page.locator('.footer-nav .nav-btn[aria-label="Notes from every geohash"]');

test('Home: logs every geohash message without joining, persists across reload, prunes expired rows, remembers the random key and single-click logo Home', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'desktop flow');
  const seed = buildSeed();
  await installFakeRelay(page, seed.events);
  await bootFresh(page);
  const firstHandle = await page.locator('.mini-name').innerText();
  expect(firstHandle).toMatch(/^angel\d{4}#[0-9a-f]{4}$/);
  const firstIdentity = await page.evaluate(() => localStorage.getItem('heaven:identity:v1'));
  expect(firstIdentity).toBeTruthy();

  // Every geohash message from the relay is logged and shown on Home without joining a channel.
  await expect(page.locator('.home-msg')).toHaveCount(4, { timeout: 10_000 });
  await expect(page.locator('.home-msg .origin-badge', { hasText: '#u4pruy' })).toHaveCount(3);
  await expect(page.locator('.home-msg .origin-badge', { hasText: '#dr5reg' })).toHaveCount(1);
  await expect(page.locator('.home-msg', { hasText: 'fog chat from dr5reg' })).toBeVisible();
  await expect(page.locator('#home-join-input')).toHaveCount(0);
  await expect(page.locator('.home-join-form')).toHaveCount(0);
  await expect(page.locator('.home-feed-wrap .empty-state')).toHaveCount(0);
  await expect(page.locator('.top-sub')).toHaveText('4 messages');
  await expect(page.locator('.top-sub')).not.toContainText('last 3 days');
  // The global collector subscribes to every geohash geo relay, not just the built-in list.
  const conns = await connectionList(page);
  expect(conns.some((c) => c.url === 'wss://relay.routstr.com')).toBe(true); // closest relay for u4pruy
  expect(conns.length).toBeGreaterThanOrEqual(220);
  await expect.poll(async () => (await page.evaluate(() => localStorage.getItem('heaven:geochat:v1'))) ?? '').toContain('u4pruy');
  expect(await page.evaluate(() => localStorage.getItem('heaven:geochat:v1'))).toContain('dr5reg');

  // A live message from a brand-new geohash appears on Home immediately without joining it.
  const nowLive = Math.floor(Date.now() / 1000);
  await pushEvent(page, makeEvent(seed.identities.bob, 20000, [['g', '9q8yy'], ['n', 'bob']], 'live from another geohash', nowLive + 1));
  const liveHomeRow = page.locator('.home-msg', { hasText: 'live from another geohash' });
  await expect(liveHomeRow).toBeVisible({ timeout: 10_000 });
  await expect(liveHomeRow.locator('.origin-badge')).toHaveText('#9q8yy');

  // The background scan also picks up a recent message that was only stored on the relay (no live push).
  await page.evaluate((ev) => (window as any).__heavenTest.seed([ev]), makeEvent(seed.identities.carol, 20000, [['g', 'extrzq'], ['n', 'carol']], 'recent scan message from another room', nowLive + 2));
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  const scanRow = page.locator('.home-msg', { hasText: 'recent scan message from another room' });
  await expect(scanRow).toBeVisible({ timeout: 10_000 });
  await expect(scanRow.locator('.origin-badge')).toHaveText('#extrzq');
  await expect(page.locator('.home-msg')).toHaveCount(6);

  // Join a channel from the footer command, then single-click the logo to return Home.
  await joinChannel(page, 'u4pruy');
  await expect(page.locator('.chat-msg')).toHaveCount(3, { timeout: 10_000 });
  await expect(page.locator('.chat-msg', { hasText: 'Morning from geohash chat!' })).toBeVisible();
  await page.locator('.logo-btn').click();
  await expect(page.locator('.top-title')).toHaveText('Home');
  await expect(page.locator('.home-msg')).toHaveCount(6);

  // Leave/rejoin survives even when the relay forgets every event.
  await page.evaluate(() => (window as any).__heavenTest.reset());
  await joinChannel(page, 'u4pruy');
  await expect(page.locator('.top-title')).toHaveText('#u4pruy');
  await expect(page.locator('.chat-msg')).toHaveCount(3, { timeout: 10_000 });
  await expect(page.locator('.chat-msg', { hasText: 'Morning from geohash chat!' })).toBeVisible();
  await page.locator('.logo-btn').click();

  // Inject one expired message (>3 days) and one fresh stored-only message just before the next boot.
  const now = Math.floor(Date.now() / 1000);
  await page.addInitScript((nowSec) => {
    const raw = JSON.parse(localStorage.getItem('heaven:geochat:v1') || '{}');
    raw.channels = raw.channels || {};
    raw.channels.u4pruy = raw.channels.u4pruy || [];
    raw.channels.u4pruy.push(
      { id: 'a1'.repeat(32), pubkey: 'b2'.repeat(32), created_at: nowSec - 3 * 24 * 3600 - 120, content: 'ancient message', nickname: 'ghost' },
      { id: 'c3'.repeat(32), pubkey: 'd4'.repeat(32), created_at: nowSec - 60, content: 'fresh stored only', nickname: 'fresh' },
    );
    localStorage.setItem('heaven:geochat:v1', JSON.stringify(raw));
  }, now);
  await page.reload();
  await expect(page.locator('.app-shell')).toBeVisible({ timeout: 10_000 });
  // The randomly generated key (and handle) is remembered across reloads.
  await expect(page.locator('.mini-name')).toHaveText(firstHandle, { timeout: 10_000 });
  const reloadedIdentity = await page.evaluate(() => localStorage.getItem('heaven:identity:v1'));
  expect(reloadedIdentity).toBeTruthy();
  expect(JSON.parse(reloadedIdentity!)).toMatchObject({ v: 2 });
  expect(reloadedIdentity).not.toContain('nsec');
  await expect(page.locator('.home-msg', { hasText: 'fresh stored only' })).toBeVisible({ timeout: 10_000 });
  await expect(page.locator('.home-msg', { hasText: 'ancient message' })).toHaveCount(0);

  await joinChannel(page, 'u4pruy');
  await expect(page.locator('.top-title')).toHaveText('#u4pruy');
  await expect(page.locator('.chat-msg', { hasText: 'fresh stored only' })).toBeVisible({ timeout: 10_000 });
  await expect(page.locator('.chat-msg', { hasText: 'ancient message' })).toHaveCount(0);
  await page.locator('.logo-btn').click();
  await expect(page.locator('.top-title')).toHaveText('Home');
  const after = await page.evaluate(() => localStorage.getItem('heaven:geochat:v1') || '');
  expect(after).toContain('fresh stored only');
  expect(after).not.toContain('ancient message');
});

test('Per-geohash Notes in channel header, footer Notes across all geohashes, and Esc leaves channel', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'desktop flow');
  const seed = buildSeed();
  await installFakeRelay(page, seed.events);
  await bootFresh(page);
  await switchIdentity(page, seed.identities.me.nsec, 'Tester');

  const navLabels = await page.locator('.footer-nav .nav-btn').evaluateAll((els) => els.map((el) => el.getAttribute('aria-label')));
  expect(navLabels).toEqual([
    'Home',
    'Join a geohash channel',
    'Direct messages',
    'Notes from every geohash',
    'Settings',
    'Help',
  ]);
  await expect(page.locator('.top-action:visible')).toHaveCount(0);
  await expect(page.locator('.top-action[aria-label="Notes for this geohash"]')).toBeHidden();
  await expect(page.locator('.top-action[aria-label="Active users in this geohash"]')).toBeHidden();

  // Footer Notes loads notes from all geohashes.
  await notesNav(page).click();
  await expect(page.locator('.top-title')).toHaveText('Notes');
  await expect(page.locator('.top-sub')).toContainText('all geohashes');
  await expect(page.locator('.feed-scroll .msg', { hasText: 'Hello #9q8yy from the other coast.' })).toBeVisible({ timeout: 10_000 });
  await expect(page.locator('.feed-scroll .msg', { hasText: 'Hello from #dr5reg!' })).toBeVisible();

  // Inside a channel, the header Notes button scopes the note browser to that geohash.
  await page.locator('.footer-nav .nav-btn[aria-label="Home"]').click();
  await joinChannel(page, 'u4pruy');
  await expect(page.locator('.top-action[aria-label="Notes for this geohash"]')).toBeVisible();
  await expect(page.locator('.top-action[aria-label="Active users in this geohash"]')).toBeVisible();
  await page.locator('.top-action[aria-label="Notes for this geohash"]').click();
  await expect(page.locator('.top-title')).toHaveText('Notes');
  await expect(page.locator('.top-sub')).toContainText('#u4pruy');
  await expect(page.locator('.feed-scroll .msg', { hasText: 'Morning from #u4pruy' }).first()).toBeVisible({ timeout: 10_000 });
  await expect(page.locator('.feed-scroll .msg', { hasText: 'Hello #9q8yy from the other coast.' })).toHaveCount(0);
  await expect(page.locator('.feed-scroll .msg', { hasText: 'Hello from #dr5reg!' })).toHaveCount(0);

  // Esc in NORMAL leaves the geohash channel and returns Home.
  await page.locator('.footer-nav .nav-btn[aria-label="Home"]').click();
  await joinChannel(page, 'u4pruy');
  await page.keyboard.press('Escape');
  await expect(page.locator('.top-title')).toHaveText('Home');
  await expect(page.locator('.home-feed-wrap')).toBeVisible();

  // Single-clicking the logo also returns Home from a channel.
  await joinChannel(page, 'dr5reg');
  await page.locator('.logo-btn').click();
  await expect(page.locator('.top-title')).toHaveText('Home');
});

test('Chat: composer click never enters INSERT, single-symbol indicator, own menu alignment, no (you), and event JSON viewer', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'desktop flow');
  const seed = buildSeed();
  await installFakeRelay(page, seed.events);
  await bootFresh(page);
  await switchIdentity(page, seed.identities.me.nsec, 'Tester');
  await joinChannel(page, 'u4pruy');
  await expect(page.locator('.chat-msg')).toHaveCount(3, { timeout: 10_000 });

  // Indicator is a single > / : symbol, smaller than before, never the full mode word.
  await expect(page.locator('.composer-indicator')).toHaveText('>');
  const indicator = await page.locator('.composer-indicator').evaluate((el) => {
    const r = el.getBoundingClientRect();
    return { width: r.width, fontSize: parseFloat(getComputedStyle(el).fontSize) };
  });
  expect(indicator.width).toBeLessThan(28);
  expect(indicator.fontSize).toBeLessThanOrEqual(13);

  // Clicking the composer line in NORMAL does nothing and does not focus/insert.
  await page.locator('#composer-input').click();
  await expect(page.locator('.mode-chip')).toContainText('NORMAL');
  await expect(page.locator('.composer-indicator')).toHaveText('>');
  await expect(page.locator('#composer-input')).not.toBeFocused();

  // Command mode uses the ':' symbol.
  await page.locator('.top-title').click();
  await page.keyboard.press(':');
  await expect(page.locator('.mode-chip')).toContainText('COMMAND');
  await expect(page.locator('.composer-indicator')).toHaveText(':');
  await page.keyboard.press('Escape');
  await expect(page.locator('.mode-chip')).toContainText('NORMAL');

  await enterInsert(page);
  await expect(page.locator('.composer-indicator')).toHaveText('>');
  await page.locator('#composer-input').fill('alignment check message');
  await page.locator('#composer-input').press('Enter');
  const ownRow = page.locator('.chat-msg.own', { hasText: 'alignment check message' });
  await expect(ownRow).toBeVisible({ timeout: 10_000 });
  // The top-right profile viewer shows the same key that signed the chat message.
  const authorHex = (await ownRow.getAttribute('data-author'))!;
  const authorNpub = nip19.npubEncode(authorHex);
  await page.locator('.profile-mini').click();
  const ownProfile = page.locator('.profile-panel');
  await expect(ownProfile).toBeVisible();
  await expect(ownProfile.locator('.profile-name')).toContainText(`#${authorHex.slice(-4)}`);
  await expect(ownProfile.locator('.profile-handle')).toContainText(`${authorNpub.slice(0, 10)}...${authorNpub.slice(-6)}`);
  await expect(ownProfile.locator('.profile-key', { hasText: /^(npub|hex)$/ })).toHaveCount(0);
  await expect(ownProfile.getByRole('button', { name: /^copy npub$/i })).toBeVisible();
  await page.locator('.overlay-close').click();
  await expect(ownProfile).toHaveCount(0);
  await expect(ownRow.locator('.msg-text')).not.toContainText('(you)');
  await expect(page.locator('.you-tag')).toHaveCount(0);
  expect(await ownRow.innerText()).not.toContain('(you)');

  // The ... trigger is horizontally aligned on own and other messages.
  const offsets = await page.locator('.chat-msg').evaluateAll((rows) =>
    rows.map((row) => {
      const rr = row.getBoundingClientRect();
      const mr = row.querySelector('.msg-more')!.getBoundingClientRect();
      return Math.round(rr.right - mr.right);
    }),
  );
  expect(offsets.length).toBeGreaterThanOrEqual(4);
  expect(new Set(offsets).size).toBe(1);
  expect(offsets[0]).toBeLessThanOrEqual(4);

  // JSON viewer shows the original signed kind-20000 event with g/n/client tags.
  await openMessageMenu(ownRow);
  await page.locator('.msg-menu .menu-item', { has: page.locator('.menu-label', { hasText: /^JSON$/ }) }).click();
  const jsonPanel = page.locator('.json-panel');
  await expect(jsonPanel).toBeVisible();
  const jsonText = await jsonPanel.locator('pre.json-view').innerText();
  const parsed = JSON.parse(jsonText);
  expect(parsed.kind).toBe(20000);
  expect(parsed.content).toBe('alignment check message');
  expect(parsed.pubkey).toMatch(/^[0-9a-f]{64}$/);
  expect(parsed.tags).toEqual(expect.arrayContaining([['g', 'u4pruy'], ['n', 'Tester'], ['client', 'heaven']]));
  await expect(jsonPanel.getByRole('button', { name: /copy json/i })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(jsonPanel).toHaveCount(0);

  // Long message text is truncated with show/hide controls.
  const longText = `long-message ${'terminal words '.repeat(40)}ENDMARK`;
  await pushEvent(page, makeEvent(seed.identities.alice, 20000, [['g', 'u4pruy'], ['n', 'alice']], longText, Math.floor(Date.now() / 1000) + 2));
  const longRow = page.locator('.chat-msg', { hasText: 'long-message' }).first();
  await expect(longRow).toBeVisible({ timeout: 10_000 });
  await expect(longRow.locator('.msg-text')).toContainText('...');
  await expect(longRow.locator('.msg-text')).not.toContainText('ENDMARK');
  const expandBtn = longRow.locator('.msg-expand-btn');
  await expect(expandBtn).toHaveText('show');
  await expandBtn.click();
  await expect(longRow.locator('.msg-text')).toContainText('ENDMARK');
  await expect(longRow.locator('.msg-expand-btn')).toHaveText('hide');
  await expect(longRow.locator('.msg-expand-btn')).toHaveAttribute('aria-expanded', 'true');
  await longRow.locator('.msg-expand-btn').click();
  await expect(longRow.locator('.msg-text')).not.toContainText('ENDMARK');
  await expect(longRow.locator('.msg-expand-btn')).toHaveText('show');

  // Home uses the same collapsed long-message preview with show/hide controls.
  await page.locator('.logo-btn').click();
  await expect(page.locator('.top-title')).toHaveText('Home');
  const homeLong = page.locator('.home-msg', { hasText: 'long-message' }).first();
  await expect(homeLong).toBeVisible({ timeout: 10_000 });
  await expect(homeLong.locator('.msg-text')).toContainText('...');
  await expect(homeLong.locator('.msg-text')).not.toContainText('ENDMARK');
  await homeLong.locator('.msg-expand-btn').click();
  await expect(homeLong.locator('.msg-text')).toContainText('ENDMARK');
  await expect(homeLong.locator('.msg-expand-btn')).toHaveText('hide');
  await homeLong.locator('.msg-expand-btn').click();
  await expect(homeLong.locator('.msg-expand-btn')).toHaveText('show');
});

test('Chat mentions with spaces/symbols, replies, NIP-25 reactions, generic * action * and reworded emotes', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'desktop flow');
  const seed = buildSeed();
  const now = Math.floor(Date.now() / 1000);
  seed.events.push(makeEvent(seed.identities.alice, 20000, [['g', 'u4pruy'], ['n', 'Ace (net) +1']], 'special nick arrives', now - 200));
  await installFakeRelay(page, seed.events);
  await bootFresh(page);
  await switchIdentity(page, seed.identities.me.nsec, 'Tester');
  await joinChannel(page, 'u4pruy');
  await expect(page.locator('.chat-msg')).toHaveCount(4, { timeout: 10_000 });

  // Autocomplete handles spaces and regex-special symbols in nicknames.
  const aceDisplay = `@Ace (net) +1#${suffix(seed.identities.alice.pk)}`;
  await enterInsert(page);
  await page.locator('#composer-input').fill('@Ace (');
  await expect(page.locator('.ac-popup .ac-label').first()).toHaveText(aceDisplay);
  await page.locator('#composer-input').press('Tab');
  await expect(page.locator('#composer-input')).toHaveValue(`${aceDisplay} `);
  const mentionText = `ping ${aceDisplay} and @Ace (net) +1`;
  await page.locator('#composer-input').fill(mentionText);
  await page.locator('#composer-input').press('Enter');
  const ownMentionRow = page.locator('.chat-msg.own', { hasText: 'ping @Ace' });
  await expect(ownMentionRow).toBeVisible({ timeout: 10_000 });
  const mentions = await ownMentionRow.locator('.mention').allInnerTexts();
  expect(mentions).toEqual([aceDisplay, '@Ace (net) +1']);
  await expect.poll(async () => (await publishedEvents(page)).some((e: any) => e.kind === 20000 && e.content === mentionText), { timeout: 10_000 }).toBe(true);

  // Reply to Bob: quoted quoted reply format and a quoted-reply row.
  const bobRow = page.locator('.chat-msg', { hasText: 'hello from the geohash room' }).first();
  const bobRowId = (await bobRow.getAttribute('data-message-id'))!;
  await openMessageMenu(bobRow);
  await page.locator('.msg-menu .menu-item', { has: page.locator('.menu-label', { hasText: /^Reply$/ }) }).click();
  await expect(page.locator('.composer-reply')).toBeVisible();
  await expect(page.locator('.mode-chip')).toContainText('INSERT');
  await page.locator('#composer-input').fill('replying in channel');
  await page.locator('#composer-input').press('Enter');
  const replyRow = page.locator('.chat-msg.own', { hasText: 'replying in channel' });
  await expect(replyRow).toBeVisible({ timeout: 10_000 });
  await expect(replyRow.locator('.quoted-reply')).toContainText(`@bob#${suffix(seed.identities.bob.pk)}`);
  await expect(replyRow.locator('.quoted-reply')).toContainText('hello from the geohash room');
  const replyContent = `> @bob#${suffix(seed.identities.bob.pk)}: hello from the geohash room\nreplying in channel`;
  await expect.poll(async () => (await publishedEvents(page)).some((e: any) => e.kind === 20000 && e.content === replyContent), { timeout: 10_000 }).toBe(true);

  // Reactions: quick react publishes a mined NIP-25 kind 7 with relay hints, g/k tags and client; toggling off publishes kind 5.
  await openMessageMenu(bobRow);
  await page.locator('.msg-menu .quick-react', { hasText: '🔥' }).click();
  await expect(bobRow.locator('.reaction-chip', { hasText: '🔥' })).toBeVisible({ timeout: 10_000 });
  const reactionEv = (await publishedEvents(page)).find((e: any) => e.kind === 7 && e.content === '🔥');
  expect(reactionEv).toBeTruthy();
  const reactionETag = reactionEv.tags.find((t: string[]) => t[0] === 'e');
  expect(reactionETag?.slice(0, 2)).toEqual(['e', bobRowId]);
  expect(reactionETag?.[2]).toMatch(/^wss:\/\//);
  expect(reactionETag?.[3]).toBe(seed.identities.bob.pk);
  expect(reactionEv.tags).toEqual(expect.arrayContaining([['p', seed.identities.bob.pk, reactionETag?.[2]], ['k', '20000'], ['g', 'u4pruy'], ['client', 'heaven']]));
  expect(reactionEv.tags.find((t: string[]) => t[0] === 'nonce')?.[2]).toBe('16');
  expect(validatedDifficulty(reactionEv)).toBeGreaterThanOrEqual(16);
  const ownChatPubkey = (await publishedEvents(page)).find((e: any) => e.kind === 20000 && e.content === replyContent)?.pubkey;
  expect(reactionEv.pubkey).toBe(ownChatPubkey);
  // Compact `[react:<id8>:<emoji>]` geohash control is also published for clients using that format.
  const compactFire = `[react:${bobRowId!.slice(0, 8)}:🔥]`;
  await expect.poll(async () => (await publishedEvents(page)).some((e: any) => e.kind === 20000 && e.content === compactFire), { timeout: 10_000 }).toBe(true);
  const compactEv = (await publishedEvents(page)).find((e: any) => e.kind === 20000 && e.content === compactFire);
  expect(compactEv.tags).toEqual(expect.arrayContaining([['g', 'u4pruy'], ['client', 'heaven']]));
  expect(compactEv.tags.find((t: string[]) => t[0] === 'ms')?.[1]).toMatch(/^[1-9][0-9]{0,15}$/);
  expect(validatedDifficulty(compactEv)).toBeGreaterThanOrEqual(16);
  // Public geohash events publish only to near vetted/upstream relays, never far built-ins.
  expect(await publishedOn(page, 'wss://relay.damus.io')).not.toEqual(expect.arrayContaining([expect.objectContaining({ id: compactEv.id })]));
  expect(await publishedOn(page, 'wss://nostr-sweden.duckdns.org')).toEqual(expect.arrayContaining([expect.objectContaining({ id: compactEv.id })]));
  await expect(page.locator('.chat-msg', { hasText: '[react:' })).toHaveCount(0);
  await pushEvent(page, makeEvent(seed.identities.carol, 7, [['e', bobRowId, '', seed.identities.bob.pk], ['p', seed.identities.bob.pk], ['k', '20000'], ['g', 'u4pruy']], '🎉', now + 5));
  await expect(bobRow.locator('.reaction-chip', { hasText: '🎉' })).toBeVisible({ timeout: 10_000 });
  // A NIP-25 reaction without a g tag (e.g. from a standard client) is still matched by target event id.
  await pushEvent(page, makeEvent(seed.identities.carol, 7, [['e', bobRowId], ['p', seed.identities.bob.pk], ['k', '20000']], '👏', now + 6));
  await expect(bobRow.locator('.reaction-chip', { hasText: '👏' })).toBeVisible({ timeout: 10_000 });
  // Incoming compact controls toggle a sender's emoji reaction and never render as chat rows.
  const compactLaugh = `[react:${bobRowId!.slice(0, 8)}:😂]`;
  await pushEvent(page, makeEvent(seed.identities.alice, 20000, [['g', 'u4pruy'], ['n', 'alice']], compactLaugh, now + 7));
  await expect(bobRow.locator('.reaction-chip', { hasText: '😂' })).toBeVisible({ timeout: 10_000 });
  await expect(page.locator('.chat-msg', { hasText: '[react:' })).toHaveCount(0);
  await pushEvent(page, makeEvent(seed.identities.alice, 20000, [['g', 'u4pruy'], ['n', 'alice']], compactLaugh, now + 8));
  await expect(bobRow.locator('.reaction-chip', { hasText: '😂' })).toHaveCount(0);
  const compactWow = `[react:${bobRowId!.slice(0, 8)}:😮]`;
  await pushEvent(page, makeEvent(seed.identities.alice, 20000, [['g', 'u4pruy'], ['n', 'alice']], compactWow, now + 9));
  await expect(bobRow.locator('.reaction-chip', { hasText: '😮' })).toBeVisible({ timeout: 10_000 });
  // Dual-sent compact + NIP-25 reaction from another heaven client dedupes to one chip and
  // still clears when its kind-5 deletion arrives (even if the compact control arrived first).
  const dualAdd = makeEvent(seed.identities.bob, 7, [['e', bobRowId], ['p', seed.identities.alice.pk], ['k', '20000'], ['g', 'u4pruy']], '🚀', now + 10);
  await pushEvent(page, makeEvent(seed.identities.bob, 20000, [['g', 'u4pruy'], ['n', 'bob']], `[react:${bobRowId!.slice(0, 8)}:🚀]`, now + 10));
  await expect(bobRow.locator('.reaction-chip', { hasText: '🚀' })).toBeVisible({ timeout: 10_000 });
  await pushEvent(page, dualAdd);
  await expect(bobRow.locator('.reaction-chip', { hasText: '🚀' })).toHaveCount(1);
  await pushEvent(page, makeEvent(seed.identities.bob, 5, [['e', dualAdd.id], ['k', '7'], ['g', 'u4pruy']], '', now + 11));
  await expect(bobRow.locator('.reaction-chip', { hasText: '🚀' })).toHaveCount(0);
  await bobRow.locator('.reaction-chip', { hasText: '🔥' }).click();
  await expect(bobRow.locator('.reaction-chip', { hasText: '🔥' })).toHaveCount(0);
  await expect.poll(async () => (await publishedEvents(page)).some((e: any) => e.kind === 5 && e.tags.some((t: string[]) => t[0] === 'e' && t[1] === reactionEv.id) && e.tags.some((t: string[]) => t[0] === 'g' && t[1] === 'u4pruy')), { timeout: 5000 }).toBe(true);
  await expect(bobRow.locator('.reaction-chip', { hasText: '🎉' })).toBeVisible();

  // Any inbound * action * message renders as an action with both asterisks visible and no nickname column.
  await pushEvent(page, makeEvent(seed.identities.carol, 20000, [['g', 'u4pruy'], ['n', 'carol']], '* someone does a backflip *', now + 4));
  const actionRow = page.locator('.chat-msg.action-line', { hasText: 'someone does a backflip' });
  await expect(actionRow).toBeVisible({ timeout: 10_000 });
  await expect(actionRow.locator('.msg-text')).toHaveText('* someone does a backflip *');
  await expect(actionRow.locator('.nick')).toHaveCount(0);

  // :me keeps both asterisks without auto-prepending the username; :hug / :slap use the reworded cyberpunk lines.
  await runCommand(page, 'me glides through neon rain');
  const meRow = page.locator('.chat-msg.action-line', { hasText: 'glides through neon rain' });
  await expect(meRow).toBeVisible({ timeout: 10_000 });
  await expect(meRow.locator('.msg-text')).toHaveText('* glides through neon rain *');
  await expect(meRow).not.toContainText('Tester');
  await runCommand(page, `hug ${seed.identities.bob.npub}`);
  await expect.poll(async () => (await publishedEvents(page)).some((e: any) => e.kind === 20000 && e.content.includes('syncs neural nets with')), { timeout: 5000 }).toBe(true);

  // Home renders quoted replies with the same quoted-reply block and body split as geohash chat.
  await page.locator('.footer-nav .nav-btn[aria-label="Home"]').click();
  await expect(page.locator('.top-title')).toHaveText('Home');
  const homeReply = page.locator('.home-msg', { hasText: 'replying in channel' });
  await expect(homeReply).toBeVisible();
  await expect(homeReply.locator('.quoted-reply')).toContainText(`@bob#${suffix(seed.identities.bob.pk)}`);
  await expect(homeReply.locator('.quoted-reply')).toContainText('hello from the geohash room');
  await expect(homeReply.locator('.msg-text')).toHaveText('replying in channel');
  await expect(homeReply.locator('.msg-text')).not.toContainText('> @');
  // Home shows the same geohash chat reaction chips and highlights own messages.
  const homeBob = page.locator('.home-msg', { hasText: 'hello from the geohash room' });
  await expect(homeBob.locator('.reaction-chip', { hasText: '🎉' })).toBeVisible();
  await expect(homeBob.locator('.reaction-chip', { hasText: '👏' })).toBeVisible();
  await expect(homeBob.locator('.reaction-chip', { hasText: '😮' })).toBeVisible();
  await expect(homeBob.locator('.reaction-chip', { hasText: '🔥' })).toHaveCount(0);
  await expect(homeReply).toHaveClass(/\bown\b/);
  expect(await homeReply.evaluate((el) => getComputedStyle(el).backgroundColor)).not.toBe('rgba(0, 0, 0, 0)');
});

test('DM reply quotes the rumor and JSON viewer shows the decrypted message event', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'desktop flow');
  const seed = buildSeed();
  await installFakeRelay(page, seed.events);
  await bootFresh(page);
  await switchIdentity(page, seed.identities.me.nsec, 'Tester');
  await page.locator('.footer-nav .nav-btn[aria-label="Direct messages"]').click();
  await page.locator('.dm-item', { hasText: 'Bob' }).click();
  const thread = page.locator('.dm-thread-pane');
  const bobRow = thread.locator('.dm-msg', { hasText: 'Hey! This is Bob' });
  await expect(bobRow).toBeVisible({ timeout: 10_000 });
  const bobMsgId = await bobRow.getAttribute('data-message-id');

  await openMessageMenu(bobRow);
  await page.locator('.msg-menu .menu-item', { has: page.locator('.menu-label', { hasText: /^JSON$/ }) }).click();
  const jsonPanel = page.locator('.json-panel');
  await expect(jsonPanel).toBeVisible();
  const obj = JSON.parse(await jsonPanel.locator('pre.json-view').innerText());
  expect(obj.kind).toBe(14);
  expect(obj.content).toContain('Hey! This is Bob');
  expect(obj.pubkey).toBe(seed.identities.bob.pk);
  await page.keyboard.press('Escape');
  await expect(jsonPanel).toHaveCount(0);

  await openMessageMenu(bobRow);
  await page.locator('.msg-menu .menu-item', { has: page.locator('.menu-label', { hasText: /^Reply$/ }) }).click();
  await expect(page.locator('.composer-reply')).toBeVisible();
  await expect(page.locator('.mode-chip')).toContainText('INSERT');
  await page.locator('#composer-input').fill('dm reply body');
  await page.locator('#composer-input').press('Enter');
  const ownReply = thread.locator('.dm-msg.own', { hasText: 'dm reply body' });
  await expect(ownReply).toBeVisible({ timeout: 10_000 });
  await expect(ownReply.locator('.quoted-reply')).toContainText(`@Bob#${suffix(seed.identities.bob.pk)}`);
  await expect.poll(async () => {
    const wraps = (await publishedEvents(page)).filter((e: any) => e.kind === 1059);
    for (const wrap of wraps) {
      try {
        const { rumor } = unwrapDmWrap(wrap, seed.identities.bob.sk);
        if (rumor.content.includes('dm reply body')) return rumor.content === `> @Bob#${suffix(seed.identities.bob.pk)}: Hey! This is Bob — an encrypted hello from NIP-17.\ndm reply body`;
      } catch {
        // not for Bob
      }
    }
    return false;
  }, { timeout: 10_000 }).toBe(true);
  const wraps = (await publishedEvents(page)).filter((e: any) => e.kind === 1059);
  let replyRumor: any = null;
  for (const wrap of wraps) {
    try {
      const { rumor } = unwrapDmWrap(wrap, seed.identities.bob.sk);
      if (rumor.content.includes('dm reply body')) replyRumor = rumor;
    } catch {
      // ignore
    }
  }
  expect(replyRumor.tags).toEqual(expect.arrayContaining([['e', bobMsgId], ['client', 'heaven']]));
});

test('Geohash user list, consistent chat identity across channels, and full-width new-message bar when deep in scrollback', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'desktop flow');
  const seed = buildSeed();
  const now = Math.floor(Date.now() / 1000);
  const extra = Array.from({ length: 34 }, (_, i) =>
    makeEvent(seed.identities.carol, 20000, [['g', 'u4pruy'], ['n', 'carol']], `scrollback line ${i + 1} from the quiet room`, now - 3200 + i * 20),
  );
  seed.events.push(...extra);
  await installFakeRelay(page, seed.events);
  await bootFresh(page);
  await switchIdentity(page, seed.identities.me.nsec, 'Tester');
  await joinChannel(page, 'u4pruy');
  await expect(page.locator('.chat-msg')).toHaveCount(37, { timeout: 10_000 });

  // Presence updates last-active, and the header users button opens the roster.
  await pushEvent(page, makeEvent(seed.identities.bob, 20001, [['g', 'u4pruy']], '', now + 1));
  await page.locator('.top-action[aria-label="Active users in this geohash"]').click();
  const users = page.locator('.users-panel');
  await expect(users).toBeVisible();
  await expect(users.locator('h3')).toHaveText('#u4pruy');
  await expect(users.locator('.setting-list.user-list .setting-row.user-row')).toHaveCount(4);
  const rows = users.locator('.user-row');
  await expect(rows).toHaveCount(4);
  const bobUser = rows.filter({ hasText: `bob#${suffix(seed.identities.bob.pk)}` });
  await expect(bobUser).toBeVisible();
  await expect(bobUser.locator('.user-status')).toContainText('active now');
  await expect(rows.filter({ hasText: 'Tester#' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(users).toHaveCount(0);

  // New-message bar: hidden at the bottom, shown only after a new message arrives while deep in history.
  const scroll = page.locator('.chat-wrap .feed-scroll');
  const bar = page.locator('.chat-new-bar');
  await expect(bar).toBeHidden();
  await pushEvent(page, makeEvent(seed.identities.alice, 20000, [['g', 'u4pruy'], ['n', 'alice']], 'arrives while at bottom', now + 2));
  await expect(page.locator('.chat-msg', { hasText: 'arrives while at bottom' })).toBeVisible({ timeout: 10_000 });
  await expect(bar).toBeHidden();
  await scroll.evaluate((el) => {
    el.scrollTop = 0;
    el.dispatchEvent(new Event('scroll'));
  });
  await page.waitForTimeout(120);
  await expect(bar).toBeHidden();
  await pushEvent(page, makeEvent(seed.identities.alice, 20000, [['g', 'u4pruy'], ['n', 'alice']], 'deep new arrival', now + 3));
  await expect(page.locator('.chat-msg', { hasText: 'deep new arrival' })).toHaveCount(1, { timeout: 10_000 });
  await expect(bar).toBeVisible();
  await expect(bar).toContainText('1 new message');
  const geometry = await page.evaluate(() => {
    const wrap = document.querySelector('.chat-wrap')!.getBoundingClientRect();
    const b = document.querySelector('.chat-new-bar')!.getBoundingClientRect();
    return { wrapLeft: wrap.left, wrapRight: wrap.right, barLeft: b.left, barRight: b.right, width: b.width, wrapWidth: wrap.width };
  });
  expect(Math.abs(geometry.barLeft - geometry.wrapLeft)).toBeLessThanOrEqual(1);
  expect(Math.abs(geometry.barRight - geometry.wrapRight)).toBeLessThanOrEqual(1);
  expect(Math.abs(geometry.width - geometry.wrapWidth)).toBeLessThanOrEqual(1);
  await bar.click();
  await expect(bar).toBeHidden();
  await expect.poll(async () => scroll.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight)).toBeLessThan(8);

  // Chat identity is consistent across geohash channels.
  await enterInsert(page);
  await page.locator('#composer-input').fill('room one identity');
  await page.locator('#composer-input').press('Enter');
  await expect(page.locator('.chat-msg.own', { hasText: 'room one identity' })).toBeVisible({ timeout: 10_000 });
  const ev1 = (await publishedEvents(page)).find((e: any) => e.kind === 20000 && e.content === 'room one identity');
  expect(ev1).toBeTruthy();
  await page.keyboard.press('Escape');
  await expect(page.locator('.top-title')).toHaveText('#u4pruy');
  await page.keyboard.press('Escape');
  await expect(page.locator('.top-title')).toHaveText('Home');
  await joinChannel(page, 'dr5reg');
  await expect(page.locator('.top-title')).toHaveText('#dr5reg');
  await expect(page.locator('.chat-msg')).toHaveCount(1, { timeout: 10_000 });
  await enterInsert(page);
  await page.locator('#composer-input').fill('room two identity');
  await page.locator('#composer-input').press('Enter');
  const ownTwo = page.locator('.chat-msg.own', { hasText: 'room two identity' });
  await expect(ownTwo).toBeVisible({ timeout: 10_000 });
  const ev2 = (await publishedEvents(page)).find((e: any) => e.kind === 20000 && e.content === 'room two identity');
  expect(ev2).toBeTruthy();
  expect(ev2.pubkey).toBe(ev1.pubkey);
  await expect(ownTwo.locator('.nick')).toHaveText(`Tester#${suffix(ev1.pubkey)}`);
});

test('Own profile picture, decluttered settings folds, Help ASCII logo + GitHub link, context menu and confirm header parity', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'desktop flow');
  const seed = buildSeed();
  await page.route('https://media.test/me2.png', (route) =>
    route.fulfill({ status: 200, contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32" fill="#f80"/></svg>' }),
  );
  await installFakeRelay(page, seed.events);
  await bootFresh(page);
  await switchIdentity(page, seed.identities.me.nsec, 'Tester');

  // Settings declutter: advanced sections are folded and collapsed by default.
  await openSettings(page, 'account');
  const accountFolds = page.locator('details.settings-fold');
  await expect(accountFolds).toHaveCount(3);
  await expect(page.locator('details.settings-fold[data-fold="keys"]')).not.toHaveAttribute('open', '');
  await expect(page.locator('#identity-key-input')).toBeHidden();
  await page.locator('.settings-tab', { hasText: 'filters' }).click();
  await expect(page.locator('details.settings-fold')).toHaveCount(3);
  await expect(page.locator('#pow-bits')).toBeHidden();
  await page.locator('.overlay-close').click();

  // Own profile editor uploads a profile picture file (no URL field) and publishes it in kind-0.
  let avatarUpload: { body: Buffer; auth: any; contentType: string | null } | null = null;
  await page.route('https://blossom.primal.net/upload', async (route) => {
    const req = route.request();
    if (req.method() === 'OPTIONS') {
      await route.fulfill({ status: 204, headers: CORS_HEADERS });
      return;
    }
    const body = req.postDataBuffer() ?? Buffer.alloc(0);
    const headers = req.headers();
    const authRaw = headers['authorization'] ?? '';
    const auth = JSON.parse(Buffer.from(authRaw.replace(/^Nostr\s+/i, ''), 'base64').toString('utf8'));
    avatarUpload = { body, auth, contentType: headers['content-type'] ?? null };
    await route.fulfill({
      status: 200,
      headers: { ...CORS_HEADERS, 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'https://media.test/me2.png', sha256: sha256HexNode(body) }),
    });
  });
  await page.locator('.profile-mini').click();
  const profile = page.locator('.profile-panel');
  await expect(profile).toBeVisible();
  await expect(profile.locator('#own-picture')).toHaveAttribute('type', 'file');
  await expect(profile.locator('.profile-edit-form input[type="url"]')).toHaveCount(0);
  await expect(profile.locator('.file-pick-name')).toHaveText('keep current picture');
  // Unsupported files are rejected before any upload or kind-0 publish.
  await profile.locator('#own-picture').setInputFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('not an image') });
  await profile.locator('.profile-edit-form').getByRole('button', { name: /^save$/i }).click();
  await expect(profile.locator('.profile-edit-form .form-msg')).toContainText('Unsupported image');
  expect(avatarUpload).toBeNull();
  // A valid raster file is resized/stripped to JPEG, uploaded with ephemeral Blossom auth, then published.
  await profile.locator('#own-picture').setInputFiles({ name: 'avatar.png', mimeType: 'image/png', buffer: Buffer.from(PNG_1X1_BASE64, 'base64') });
  await expect(profile.locator('.file-pick-name')).toContainText('avatar.png');
  await profile.locator('.profile-edit-form').getByRole('button', { name: /^save$/i }).click();
  await expect(page.locator('#toast-root .toast')).toContainText('Profile saved.', { timeout: 10_000 });
  expect(avatarUpload).not.toBeNull();
  expect(avatarUpload!.contentType).toBe('image/jpeg');
  expect(avatarUpload!.body[0]).toBe(0xff);
  expect(avatarUpload!.body[1]).toBe(0xd8);
  expect(avatarUpload!.auth.kind).toBe(24242);
  expect(verifyEvent(avatarUpload!.auth)).toBe(true);
  expect(avatarUpload!.auth.pubkey).not.toBe(seed.identities.me.pk);
  expect(avatarUpload!.auth.tags).toEqual(expect.arrayContaining([['t', 'upload'], ['x', sha256HexNode(avatarUpload!.body)]]));
  const meta = (await publishedEvents(page)).filter((e: any) => e.kind === 0 && e.pubkey === seed.identities.me.pk).pop();
  expect(JSON.parse(meta.content)).toMatchObject({ name: 'Tester', display_name: 'Tester', picture: 'https://media.test/me2.png', about: 'Original about that must survive a rename.' });
  expect(meta.tags).toEqual(expect.arrayContaining([['client', 'heaven']]));
  await profile.getByRole('button', { name: /load avatar/i }).click();
  await expect(profile.locator('.profile-avatar-img')).toBeVisible();
  await page.locator('.overlay-close').click();
  await dismissToast(page);

  // Help is simpler: ASCII logo, futuristic tagline, GitHub link, folded commands only.
  await page.locator('.footer-nav .nav-btn[aria-label="Help"]').click();
  const help = page.locator('.help-panel');
  await expect(help).toBeVisible();
  expect(await help.locator('.help-logo').evaluate((el) => el.tagName.toLowerCase())).toBe('svg');
  await expect(help.locator('.help-logo')).toHaveAttribute('aria-label', 'heaven');
  await expect(help.locator('.help-tagline')).toHaveText('The future is distributed. You are the network.');
  await expect(help).not.toContainText('monochrome geohash chat');
  const link = help.locator('.help-link');
  await expect(link).toHaveText('github.com/angeltrue/heavenchat');
  await expect(link).toHaveAttribute('href', 'https://github.com/angeltrue/heavenchat');
  await expect(help.locator('details.help-fold')).toHaveCount(1);
  await expect(help.locator('.cmd-row')).toHaveCount(21);
  await expect(help).not.toContainText('troubleshooting');
  await expect(help).not.toContainText('Identity changed after reload');
  await expect(help).not.toContainText('How it works');
  await expect(help).not.toContainText('terminal keys');
  await expect(help).not.toContainText('3-day local scrollback');
  await expect(help).not.toContainText('source:');
  await expect(help.locator('.cmd-row').first()).toBeHidden();
  await help.locator('details.help-fold summary', { hasText: /^commands/ }).click();
  await expect(help.locator('.cmd-row').first()).toBeVisible();
  await expect(help).toContainText('Single-click logo');
  await expect(help).toContainText('Right-click');
  await expect(help).not.toContainText('per-geohash keys');
  await page.keyboard.press('Escape');

  // Right-click opens the message menu.
  await joinChannel(page, 'u4pruy');
  const bobRow = page.locator('.chat-msg', { hasText: 'hello from the geohash room' }).first();
  await bobRow.locator('.msg-text').click({ button: 'right' });
  await expect(page.locator('.msg-menu')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('.msg-menu')).toHaveCount(0);

  // Panic wipe confirmation uses the same overlay header size/layout as Settings.
  await openSettings(page, 'account');
  const settingsHead = await page.locator('.settings-panel .overlay-head').boundingBox();
  const settingsTitle = await page.locator('.settings-panel .overlay-title').evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
  await page.locator('.overlay-close').click();
  const logo = page.locator('.logo-btn');
  await logo.click();
  await logo.click();
  await logo.click();
  const confirm = page.locator('.confirm-panel');
  await expect(confirm).toBeVisible();
  const confirmHead = await confirm.locator('.overlay-head').boundingBox();
  const confirmTitle = await confirm.locator('.overlay-title').evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
  expect(Math.abs(confirmHead!.height - settingsHead!.height)).toBeLessThanOrEqual(1);
  expect(Math.abs(confirmHead!.width - settingsHead!.width)).toBeLessThanOrEqual(1);
  expect(confirmTitle).toBe(settingsTitle);
  await expect(confirm).toContainText('Panic wipe');
  await confirm.getByRole('button', { name: /^cancel$/i }).click();
});

test('Themes: Coldwave/Vyperpunk names and legacy migration; unusual aspect-ratio images are preserved', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'desktop flow');
  const seed = buildSeed();
  await page.route('https://media.test/photo.jpg', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="100"><rect width="800" height="100" fill="#fa0"/></svg>',
    }),
  );
  await installFakeRelay(page, seed.events);
  await bootFresh(page);
  // Aperture is golden amber (hue ~44°), not orange.
  const amberHues = await page.evaluate(() => {
    const cs = getComputedStyle(document.body);
    const hue = (name: string): number => {
      const raw = cs.getPropertyValue(name).trim().replace('#', '');
      const r = parseInt(raw.slice(0, 2), 16) / 255;
      const g = parseInt(raw.slice(2, 4), 16) / 255;
      const b = parseInt(raw.slice(4, 6), 16) / 255;
      const max = Math.max(r, g, b);
      const min = Math.min(r, g, b);
      const d = max - min;
      if (!d) return 0;
      let h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
      h *= 60;
      return h < 0 ? h + 360 : h;
    };
    return ['--c16', '--c17', '--c18', '--c20', '--c22', '--c23'].map(hue);
  });
  for (const h of amberHues) expect(h).toBeGreaterThanOrEqual(40);
  for (const h of amberHues) expect(h).toBeLessThanOrEqual(47);
  await openSettings(page, 'appearance');
  await expect(page.locator('.theme-option .theme-name')).toHaveText(['Aperture', 'Coldwave', 'Blade Runner', 'Matrix', 'Burning Chrome', 'Vyperpunk', 'Cyberpunk 2077']);
  await page.locator('.theme-option', { hasText: 'Coldwave' }).click();
  await expect(page.locator('body')).toHaveAttribute('data-theme', 'coldwave');
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('heaven:settings:v1') || '{}').theme)).toBe('coldwave');
  await page.locator('.theme-option', { hasText: 'Vyperpunk' }).click();
  await expect(page.locator('body')).toHaveAttribute('data-theme', 'hardwired');
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('heaven:settings:v1') || '{}').theme)).toBe('hardwired');
  // Vyperpunk (stored id hardwired) is a pure hellish-red ramp: 24 distinct shades, accent hues near 0°.
  const redTheme = await page.evaluate(() => {
    const cs = getComputedStyle(document.body);
    const shades = Array.from({ length: 24 }, (_, i) => cs.getPropertyValue(`--c${i}`).trim());
    const hue = (hex: string): number => {
      const raw = hex.replace('#', '');
      const r = parseInt(raw.slice(0, 2), 16) / 255;
      const g = parseInt(raw.slice(2, 4), 16) / 255;
      const b = parseInt(raw.slice(4, 6), 16) / 255;
      const max = Math.max(r, g, b);
      const min = Math.min(r, g, b);
      const d = max - min;
      if (!d) return 0;
      let h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
      h *= 60;
      return h < 0 ? h + 360 : h;
    };
    return { shades, hues: ['--c16', '--c17', '--c18', '--c20', '--c22', '--c23'].map((n) => hue(cs.getPropertyValue(n).trim())) };
  });
  expect(new Set(redTheme.shades).size).toBe(24);
  for (const h of redTheme.hues) {
    expect(h).toBeGreaterThanOrEqual(0);
    expect(h).toBeLessThanOrEqual(5);
  }
  await page.locator('.overlay-close').click();

  // Legacy stored ids migrate to the renamed schemes.
  await page.evaluate(() => localStorage.setItem('heaven:settings:v1', JSON.stringify({ theme: 'tron' })));
  await page.reload();
  await expect(page.locator('.app-shell')).toBeVisible({ timeout: 10_000 });
  await expect(page.locator('body')).toHaveAttribute('data-theme', 'coldwave');
  await page.evaluate(() => localStorage.setItem('heaven:settings:v1', JSON.stringify({ theme: 'redline' })));
  await page.reload();
  await expect(page.locator('.app-shell')).toBeVisible({ timeout: 10_000 });
  await expect(page.locator('body')).toHaveAttribute('data-theme', 'hardwired');

  // Wide image keeps its 8:1 natural aspect ratio instead of being stretched.
  await notesNav(page).click();
  const mediaRow = page.locator('.feed-scroll .msg', { hasText: 'Check out this image' });
  await expect(mediaRow).toBeVisible({ timeout: 10_000 });
  await mediaRow.locator('.media-load-btn', { hasText: /load image/i }).click();
  const img = mediaRow.locator('img.media-img');
  await expect(img).toBeVisible();
  await expect.poll(async () => img.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0), { timeout: 6000 }).toBe(true);
  const dims = await img.evaluate((el: HTMLImageElement) => {
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return { nw: el.naturalWidth, nh: el.naturalHeight, w: r.width, h: r.height, objectFit: cs.objectFit };
  });
  expect(dims.nw / dims.nh).toBeCloseTo(8, 1);
  expect(dims.w / dims.h).toBeGreaterThan(7.4);
  expect(dims.w / dims.h).toBeLessThan(8.6);
  expect(dims.objectFit).toBe('contain');
});


test('Vim-style :send posts a message to a specific geohash from Home without joining and logs it there', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'desktop flow');
  const seed = buildSeed();
  await installFakeRelay(page, seed.events);
  await bootFresh(page);
  await expect(page.locator('.home-msg')).toHaveCount(4, { timeout: 10_000 });
  await expect(page.locator('.top-title')).toHaveText('Home');

  await page.locator('.top-title').click();
  await page.keyboard.press(':');
  await expect(page.locator('.mode-chip')).toContainText('COMMAND');
  await expect(page.locator('.composer-indicator')).toHaveText(':');
  await page.keyboard.type('send u4pruy hello from home');
  await page.keyboard.press('Enter');
  await expect(page.locator('.mode-chip')).toContainText('NORMAL');
  await expect(page.locator('#toast-root .toast')).toContainText('Sent to #u4pruy.');
  const homeRow = page.locator('.home-msg', { hasText: 'hello from home' });
  await expect(homeRow).toBeVisible({ timeout: 10_000 });
  await expect(homeRow.locator('.origin-badge')).toHaveText('#u4pruy');
  await expect(page.locator('.top-title')).toHaveText('Home');
  await expect(page.locator('.home-msg')).toHaveCount(5);
  await expect(page.locator('.top-sub')).toHaveText('5 messages');
  const sent = (await publishedEvents(page)).find((e: any) => e.kind === 20000 && e.content === 'hello from home');
  expect(validatedDifficulty(sent)).toBeGreaterThanOrEqual(16);
  expect(sent.tags.find((t: string[]) => t[0] === 'nonce')?.[2]).toBe('16');
  expect(sent.tags.find((t: string[]) => t[0] === 'ms')?.[1]).toMatch(/^[1-9][0-9]{0,15}$/);
  expect(sent).toBeTruthy();
  expect(sent.tags).toEqual(expect.arrayContaining([['g', 'u4pruy'], ['client', 'heaven']]));
  expect(sent.tags.some((t: string[]) => t[0] === 't' && t[1] === 'teleport')).toBe(false);

  // Invalid send stays in COMMAND with an error toast; Esc returns to NORMAL.
  await dismissToast(page);
  await page.locator('.top-title').click();
  await page.keyboard.press(':');
  await page.keyboard.type('send bad! nope');
  await page.keyboard.press('Enter');
  await expect(page.locator('.mode-chip')).toContainText('COMMAND');
  await expect(page.locator('#toast-root .toast-error')).toContainText('Invalid geohash');
  await page.keyboard.press('Escape');
  await expect(page.locator('.mode-chip')).toContainText('NORMAL');
});

test('Header and footer sizes are consistent across views and overlays', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'desktop flow');
  const seed = buildSeed();
  await installFakeRelay(page, seed.events);
  await bootFresh(page);
  const sizes = async (root = 'body') => {
    const sel = root === 'body' ? '.topbar' : `${root} .overlay-head`;
    const head = await page.locator(sel).boundingBox();
    const title = await page.locator(root === 'body' ? '.top-title' : `${root} .overlay-title`).evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
    return { headH: head!.height, headW: head!.width, title };
  };
  const footerH = async () => (await page.locator('.footer').boundingBox())!.height;
  const base = await sizes();
  const baseFoot = await footerH();
  expect(base.headH).toBe(32);
  expect(baseFoot).toBeGreaterThan(0);
  await expect(page.locator('.composer-hint')).toHaveCount(0);

  await notesNav(page).click();
  await expect(page.locator('.top-title')).toHaveText('Notes');
  expect(await sizes()).toEqual(base);
  expect(await footerH()).toBe(baseFoot);

  await page.locator('.footer-nav .nav-btn[aria-label="Home"]').click();
  await joinChannel(page, 'u4pruy');
  await expect(page.locator('.top-title')).toHaveText('#u4pruy');
  expect(await sizes()).toEqual(base);
  expect(await footerH()).toBe(baseFoot);

  // Overlays use the same header height/title size as the main header.
  await page.locator('.top-action[aria-label="Active users in this geohash"]').click();
  await expect(page.locator('.users-panel')).toBeVisible();
  const users = await sizes('.users-panel');
  expect(users.headH).toBe(base.headH);
  expect(users.title).toBe(base.title);
  await page.keyboard.press('Escape');

  await openSettings(page, 'account');
  const settings = await sizes('.settings-panel');
  expect(settings.headH).toBe(base.headH);
  expect(settings.title).toBe(base.title);
  await page.keyboard.press('Escape');

  await page.locator('.footer-nav .nav-btn[aria-label="Help"]').click();
  await expect(page.locator('.help-panel')).toBeVisible();
  const help = await sizes('.help-panel');
  expect(help.headH).toBe(base.headH);
  expect(help.title).toBe(base.title);
  await page.keyboard.press('Escape');

  await page.locator('.profile-mini').click();
  await expect(page.locator('.profile-panel')).toBeVisible();
  const profile = await sizes('.profile-panel');
  expect(profile.headH).toBe(base.headH);
  expect(profile.title).toBe(base.title);
  await page.keyboard.press('Escape');

  const logo = page.locator('.logo-btn');
  await logo.click();
  await logo.click();
  await logo.click();
  await expect(page.locator('.confirm-panel')).toBeVisible();
  const confirm = await sizes('.confirm-panel');
  expect(confirm.headH).toBe(base.headH);
  expect(confirm.title).toBe(base.title);
  await page.locator('.confirm-panel').getByRole('button', { name: /^cancel$/i }).click();

  await page.locator('.footer-nav .nav-btn[aria-label="Direct messages"]').click();
  await expect(page.locator('.dms-layout')).toBeVisible();
  expect(await sizes()).toEqual(base);
  expect(await footerH()).toBe(baseFoot);
});


test('DMs still deliver through built-in relays when the recipient kind-10050 inbox relay is dead', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'desktop flow');
  const seed = buildSeed();
  const now = Math.floor(Date.now() / 1000);
  // Replace Bob's inbox list with a relay that refuses connections.
  seed.events = seed.events.filter((e) => !(e.kind === 10050 && e.pubkey === seed.identities.bob.pk));
  seed.events.push(makeEvent(seed.identities.bob, 10050, [['relay', 'wss://dead.inbox.test']], '', now + 10));
  await installFakeRelay(page, seed.events, { deadRelays: ['wss://dead.inbox.test'] });
  await bootFresh(page);
  await switchIdentity(page, seed.identities.me.nsec, 'Tester');
  await page.locator('.footer-nav .nav-btn[aria-label="Direct messages"]').click();
  await page.locator('.dm-item', { hasText: 'Bob' }).click();
  const thread = page.locator('.dm-thread-pane');
  await expect(thread).toContainText('Hey! This is Bob', { timeout: 10_000 });
  await enterInsert(page);
  await page.locator('#composer-input').fill('delivered despite dead inbox relay');
  await page.locator('#composer-input').press('Enter');
  const own = thread.locator('.msg.own', { hasText: 'delivered despite dead inbox relay' });
  await expect(own).toBeVisible({ timeout: 10_000 });
  await expect(own.locator('.dm-status')).toBeHidden({ timeout: 10_000 });
  await expect.poll(async () => {
    const wraps = (await publishedEvents(page)).filter((e: any) => e.kind === 1059 && e.tags.some((t: string[]) => t[0] === 'p' && t[1] === seed.identities.bob.pk));
    for (const wrap of wraps) {
      try {
        const { rumor } = unwrapDmWrap(wrap, seed.identities.bob.sk);
        if (rumor.content === 'delivered despite dead inbox relay' && rumor.pubkey === seed.identities.me.pk) return true;
      } catch {
        // not this wrap
      }
    }
    return false;
  }, { timeout: 10_000 }).toBe(true);
});

test('Home updates in real time and keeps every message across many geohashes', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'desktop flow');
  const seed = buildSeed();
  await installFakeRelay(page, seed.events);
  await bootFresh(page);
  await expect(page.locator('.home-msg')).toHaveCount(4, { timeout: 10_000 });
  const base = Math.floor(Date.now() / 1000);
  const bulk = Array.from({ length: 70 }, (_, i) =>
    makeEvent(
      seed.identities.carol,
      20000,
      [['g', i % 2 === 0 ? 'u4pruy' : 'dr5reg'], ['n', 'carol']],
      `bulk live message ${i + 1}`,
      base + i + 1,
    ),
  );
  await page.evaluate((events) => {
    const t = (window as any).__heavenTest;
    for (const ev of events) t.push(ev);
  }, bulk);
  await expect(page.locator('.home-msg')).toHaveCount(74, { timeout: 10_000 });
  await expect(page.locator('.home-msg .msg-text', { hasText: /^bulk live message 70$/ })).toBeVisible();
  await expect(page.locator('.home-msg .msg-text', { hasText: /^bulk live message 1$/ })).toBeVisible();
  // A different geohash arriving live appears immediately without dropping existing rows.
  await pushEvent(page, makeEvent(seed.identities.alice, 20000, [['g', '9q8yy'], ['n', 'alice']], 'final live room message', base + 100));
  await expect(page.locator('.home-msg')).toHaveCount(75, { timeout: 10_000 });
  const newest = page.locator('.home-msg', { hasText: 'final live room message' });
  await expect(newest).toBeVisible();
  await expect(newest.locator('.origin-badge')).toHaveText('#9q8yy');
  await expect(page.locator('.top-sub')).toHaveText('75 messages');
  await expect.poll(async () => (await page.evaluate(() => localStorage.getItem('heaven:geochat:v1') || '')).includes('final live room message')).toBe(true);
});

test('Home ingestion keeps live messages during a burst beyond the queue cap', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'desktop flow');
  const seed = buildSeed();
  await installFakeRelay(page, seed.events);
  await bootFresh(page);
  await expect(page.locator('.home-msg')).toHaveCount(4, { timeout: 10_000 });
  const now = Math.floor(Date.now() / 1000);
  const live = makeEvent(seed.identities.carol, 20000, [['g', 'u4pruy'], ['n', 'carol']], 'live after burst overflow', now + 30);
  const filled = await page.evaluate((liveEv) => {
    const burst: any[] = [];
    for (let i = 0; i < 2005; i++) {
      burst.push({
        id: i.toString(16).padStart(64, '0'),
        pubkey: 'c'.repeat(64),
        sig: '0'.repeat(128),
        kind: 20000,
        created_at: Math.floor(Date.now() / 1000) + 2,
        tags: [['g', 'u4pruy'], ['n', 'burst']],
        content: `malformed burst ${i}`,
      });
    }
    burst.push(liveEv);
    return (window as any).__heavenTest.pushCollectorBurst(burst);
  }, live);
  expect(filled).toBe(true);
  await expect(page.locator('.home-msg', { hasText: 'live after burst overflow' })).toBeVisible({ timeout: 10_000 });
  await expect(page.locator('.home-msg')).toHaveCount(5);
  await expect.poll(async () => (await page.evaluate(() => localStorage.getItem('heaven:geochat:v1') || '')).includes('live after burst overflow')).toBe(true);
});

test('Geohash references are clickable, old message stamps include dates, and new-message bars are toned down', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'desktop flow');
  const seed = buildSeed();
  const now = Math.floor(Date.now() / 1000);
  const oldTs = now - 26 * 3600;
  const oldMsg = makeEvent(
    seed.identities.alice,
    20000,
    [['g', 'u4pruy'], ['n', 'alice']],
    'old room refs #dr5reg and #u4pruy, ignore mail#abcd and https://example.test/#u4pruy',
    oldTs,
  );
  const multi = makeEvent(seed.identities.bob, 20000, [['g', 'u4pruy'], ['g', 'dr5reg'], ['n', 'bob']], 'cross-room message for two geohashes', now - 30);
  const spamMsg = makeEvent(seed.identities.carol, 20000, [['g', 'spec'], ['n', 'carol']], 'filtered spam message', now - 20);
  seed.events.push(oldMsg, multi, spamMsg);
  await installFakeRelay(page, seed.events);
  await bootFresh(page);

  // Home renders the multi-geohash message once and old rows show explicit dates.
  const homeMulti = page.locator('.home-msg', { hasText: 'cross-room message for two geohashes' });
  await expect(homeMulti).toHaveCount(1, { timeout: 10_000 });
  const oldRow = page.locator('.home-msg', { hasText: 'old room refs' });
  await expect(oldRow).toBeVisible({ timeout: 10_000 });
  await expect(oldRow.locator('.msg-time')).toHaveText(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
  // Today's rows stay HH:MM.
  await expect(homeMulti.locator('.msg-time')).toHaveText(/^\d{2}:\d{2}$/);
  const spamRow = page.locator('.home-msg', { hasText: 'filtered spam message' });
  await expect(spamRow).toBeVisible();

  // Word filter matches spam messages and shows the placeholder while full hiding is off.
  await openSettings(page, 'filters');
  await openFold(page, 'words');
  await page.locator('.words-input').fill('spam\nencrypted hello');
  await page.locator('.word-form').getByRole('button', { name: /save words/i }).click();
  await expect(page.locator('.word-filter-block .form-msg')).toContainText('Saved 2 terms');
  await page.locator('.overlay-close').click();
  await expect(page.locator('.home-msg .msg-filtered')).toHaveCount(1);
  await expect(page.locator('.home-msg', { hasText: 'filtered spam message' })).toHaveCount(0);

  // Privacy settings: hiding timestamps and filtered messages (completely) persists across reload.
  await openSettings(page, 'privacy');
  const privacyPanel = page.locator('.settings-panel');
  await expect(privacyPanel).toContainText('Hide timestamps');
  await expect(privacyPanel).toContainText('Hide filtered messages');
  const hideTs = privacyPanel.locator('#hide-timestamps');
  const hideFiltered = privacyPanel.locator('#hide-filtered');
  await expect(hideTs).not.toBeChecked();
  await expect(hideFiltered).not.toBeChecked();
  await hideTs.check();
  await expect(page.locator('body')).toHaveClass(/hide-timestamps/);
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('heaven:settings:v1') || '{}').hideTimestamps)).toBe(true);
  expect(await page.locator('.home-msg').first().getAttribute('aria-label')).not.toMatch(/\d{4}-\d{2}-\d{2}|\d{2}:\d{2}/);
  await hideFiltered.check();
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('heaven:settings:v1') || '{}').hideFiltered)).toBe(true);
  await page.locator('.overlay-close').click();
  await expect(oldRow.locator('.msg-time')).toBeHidden();
  await expect(page.locator('.home-feed-wrap .day-sep').first()).toBeHidden();
  await expect(page.locator('.home-msg .msg-filtered')).toHaveCount(0);
  await expect(spamRow).toHaveCount(0);
  await page.reload();
  await expect(page.locator('.app-shell')).toBeVisible({ timeout: 10_000 });
  await expect(page.locator('body')).toHaveClass(/hide-timestamps/);
  await expect(page.locator('.home-msg .msg-time').first()).toBeHidden();
  await expect(page.locator('.home-msg .msg-filtered')).toHaveCount(0);
  await expect(page.locator('.home-msg', { hasText: 'filtered spam message' })).toHaveCount(0);

  // The hidden-filtered privacy option also removes rows from geohash channels.
  await page.locator('.footer-nav .nav-btn[aria-label="Join a geohash channel"]').click();
  await expect(page.locator('.mode-chip')).toContainText('COMMAND');
  await page.keyboard.type('spec');
  await page.keyboard.press('Enter');
  await expect(page.locator('.top-title')).toHaveText('#spec');
  await expect(page.locator('.chat-wrap .load-older')).toBeVisible({ timeout: 10_000 });
  await expect(page.locator('.chat-msg')).toHaveCount(0);
  await expect(page.locator('.chat-msg .msg-filtered')).toHaveCount(0);
  await page.locator('.footer-nav .nav-btn[aria-label="Home"]').click();
  await expect(page.locator('.top-title')).toHaveText('Home');

  await openSettings(page, 'privacy');
  await expect(page.locator('#hide-timestamps')).toBeChecked();
  await expect(page.locator('#hide-filtered')).toBeChecked();
  await page.locator('#hide-timestamps').uncheck();
  await page.locator('#hide-filtered').uncheck();
  await page.locator('.overlay-close').click();
  await expect(page.locator('.home-msg .msg-time').first()).toBeVisible();
  await expect(page.locator('.home-msg .msg-filtered')).toHaveCount(1);
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('heaven:settings:v1') || '{}').hideTimestamps)).toBe(false);
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('heaven:settings:v1') || '{}').hideFiltered)).toBe(false);

  // Valid #geohash references become highlighted buttons; emails and URL fragments stay plain text.
  const links = oldRow.locator('.geohash-link');
  await expect(links).toHaveText(['#dr5reg', '#u4pruy']);
  await expect(links.first()).toHaveClass(/mention/);
  await expect(oldRow.locator('.msg-link')).toHaveCount(1);
  const linkStyle = await links.first().evaluate((el) => {
    const cs = getComputedStyle(el);
    return { tag: el.tagName, weight: Number(cs.fontWeight), decoration: cs.textDecorationLine };
  });
  expect(linkStyle.tag).toBe('BUTTON');
  expect(linkStyle.weight).toBeGreaterThanOrEqual(700);
  expect(linkStyle.decoration).toContain('underline');

  // Clicking a geohash reference opens that channel; the message is stored for the second geohash too.
  await links.first().click();
  await expect(page.locator('.top-title')).toHaveText('#dr5reg');
  await expect(page.locator('.chat-msg', { hasText: 'cross-room message for two geohashes' })).toBeVisible({ timeout: 10_000 });
  await expect(page.locator('.chat-msg', { hasText: 'old room refs' })).toHaveCount(0);
  await page.locator('.logo-btn').click();
  await expect(page.locator('.top-title')).toHaveText('Home');

  // Open u4pruy and receive a live kind-20000 event that only reaches the global collector (not the channel's #g filters).
  const homeRefRow = page.locator('.home-msg', { hasText: 'old room refs' });
  await homeRefRow.locator('.origin-badge', { hasText: '#u4pruy' }).click();
  await expect(page.locator('.chat-msg')).toHaveCount(5, { timeout: 10_000 });
  await page.evaluate((ev) => (window as any).__heavenTest.pushCollectorOnly(ev), makeEvent(seed.identities.carol, 20000, [['g', 'u4pruy'], ['n', 'carol']], 'via global collector only', now + 5));
  await expect(page.locator('.chat-msg', { hasText: 'via global collector only' })).toBeVisible({ timeout: 10_000 });
  await expect(page.locator('.chat-msg')).toHaveCount(6, { timeout: 10_000 });

  // Deep scrollback + live arrival shows the jump bar with a dark panel background (not bright amber fill).
  await page.locator('.logo-btn').click();
  const extra = Array.from({ length: 60 }, (_, i) =>
    makeEvent(seed.identities.alice, 20000, [['g', 'dr5reg'], ['n', 'alice']], `dr5reg history ${i}`, now - 3000 + i * 20),
  );
  await page.evaluate((evs) => (window as any).__heavenTest.seed(evs), extra);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.locator('.home-msg', { hasText: 'dr5reg history 0' })).toBeVisible({ timeout: 10_000 });
  await joinChannel(page, 'dr5reg');
  await expect(page.locator('.chat-msg').first()).toBeVisible({ timeout: 10_000 });
  const scroll = page.locator('.chat-wrap .feed-scroll');
  await scroll.evaluate((el) => { el.scrollTop = 0; el.dispatchEvent(new Event('scroll')); });
  await page.waitForTimeout(120);
  const liveTs = Math.floor(Date.now() / 1000) + 20;
  await pushEvent(page, makeEvent(seed.identities.bob, 20000, [['g', 'dr5reg'], ['n', 'bob']], 'deep arrival for bar', liveTs));
  const bar = page.locator('.chat-new-bar');
  await expect(bar).toBeVisible({ timeout: 10_000 });
  await expect(bar).toContainText('1 new message');
  const colors = await bar.evaluate((el) => {
    const cs = getComputedStyle(el);
    return { bg: cs.backgroundColor, color: cs.color, border: cs.borderTopColor };
  });
  const rgb = colors.bg.match(/\d+/g)!.map(Number);
  expect(Math.max(rgb[0]!, rgb[1]!, rgb[2]!)).toBeLessThan(80);
  const fg = colors.color.match(/\d+/g)!.map(Number);
  expect(Math.max(fg[0]!, fg[1]!, fg[2]!)).toBeGreaterThan(200);
  expect(colors.border).not.toBe(colors.color);
  await bar.click();
  await expect(bar).toBeHidden();
});

test('Image previews work in geohash chat and Home, including persisted imeta-only media', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'desktop flow');
  const seed = buildSeed();
  const now = Math.floor(Date.now() / 1000);
  const imgUrl = 'https://media.test/chatimg';
  seed.events.push(
    makeEvent(
      seed.identities.alice,
      20000,
      [['g', 'u4pruy'], ['n', 'alice'], ['imeta', `url ${imgUrl}`, 'm image/png', 'alt chat image from alice']],
      `look at this image ${imgUrl}`,
      now - 100,
    ),
  );
  await installFakeRelay(page, seed.events);
  await page.route(imgUrl, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'image/png',
      body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'),
    }),
  );
  await bootFresh(page);

  // Home row previews the image, classified from persisted imeta metadata (URL has no file extension).
  const homeRow = page.locator('.home-msg', { hasText: 'look at this image' });
  await expect(homeRow).toBeVisible({ timeout: 10_000 });
  const homeLoad = homeRow.locator('.media-load-btn');
  await expect(homeLoad).toContainText(/load image/i);
  expect(await homeRow.locator('img, audio, video').count()).toBe(0);
  await homeLoad.click();
  const homeImg = homeRow.locator('img.media-img');
  await expect(homeImg).toBeVisible();
  await expect.poll(async () => homeImg.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0), { timeout: 6000 }).toBe(true);
  await expect(homeRow.locator('.media-caption')).toContainText('media.test');
  // Loaded media can be hidden again, restoring the click-to-load placeholder and focus.
  await expect(homeRow.locator('.media-hide-btn')).toBeVisible();
  await homeRow.locator('.media-hide-btn').click();
  await expect(homeRow.locator('img, audio, video')).toHaveCount(0);
  await expect(homeRow.locator('.media-caption')).toHaveCount(0);
  await expect(homeRow.locator('.media-load-btn')).toContainText(/load image/i);
  await expect(homeRow.locator('.media-load-btn')).toBeFocused();
  await homeRow.locator('.media-load-btn').click();
  await expect(homeRow.locator('img.media-img')).toBeVisible();
  await expect.poll(async () => homeRow.locator('img.media-img').evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0), { timeout: 6000 }).toBe(true);

  // Geohash channel chat renders the same click-to-load preview card.
  await homeRow.locator('.origin-badge', { hasText: '#u4pruy' }).click();
  const chatRow = page.locator('.chat-msg', { hasText: 'look at this image' });
  await expect(chatRow).toBeVisible({ timeout: 10_000 });
  await expect(chatRow.locator('.media-load-btn')).toContainText(/load image/i);
  expect(await chatRow.locator('img, audio, video').count()).toBe(0);
  await chatRow.locator('.media-load-btn').click();
  const chatImg = chatRow.locator('img.media-img');
  await expect(chatImg).toBeVisible();
  await expect.poll(async () => chatImg.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0), { timeout: 6000 }).toBe(true);
  await expect(chatRow.locator('.media-caption')).toContainText('media.test');
  await chatRow.locator('.media-hide-btn').click();
  await expect(chatRow.locator('img.media-img')).toHaveCount(0);
  await expect(chatRow.locator('.media-load-btn')).toContainText(/load image/i);
});

test('Compact [react:<id8>:<emoji>] control messages collapse into toggleable reaction chips', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'desktop flow');
  const seed = buildSeed();
  await installFakeRelay(page, seed.events);
  await bootFresh(page);
  await joinChannel(page, 'u4pruy');
  await expect(page.locator('.chat-msg')).toHaveCount(3, { timeout: 10_000 });
  const target = page.locator('.chat-msg', { hasText: 'Morning from geohash chat!' });
  const base = Math.floor(Date.now() / 1000) + 150;
  const id8 = seed.ids.chat1.slice(0, 8);

  // A standalone control message becomes a reaction chip on the prefix-matched target and adds no chat row.
  await pushEvent(page, makeEvent(seed.identities.bob, 20000, [['g', 'u4pruy'], ['n', 'bob']], `[react:${id8}:😂]`, base + 1));
  await expect(target.locator('.reaction-chip', { hasText: '😂' })).toBeVisible({ timeout: 10_000 });
  await expect(page.locator('.chat-msg')).toHaveCount(3);
  await expect(page.locator('.chat-msg', { hasText: '[react:' })).toHaveCount(0);

  // Same actor + target + emoji toggles off; the control message stays hidden.
  await pushEvent(page, makeEvent(seed.identities.bob, 20000, [['g', 'u4pruy'], ['n', 'bob']], `[react:${id8}:😂]`, base + 2));
  await expect(target.locator('.reaction-chip', { hasText: '😂' })).toHaveCount(0);
  await expect(page.locator('.chat-msg')).toHaveCount(3);

  // A control arriving before its target is held pending and applied when the target arrives.
  const futureTarget = makeEvent(seed.identities.alice, 20000, [['g', 'u4pruy'], ['n', 'alice']], 'future target message', base + 10);
  const control = makeEvent(seed.identities.carol, 20000, [['g', 'u4pruy'], ['n', 'carol']], `[react:${futureTarget.id.slice(0, 8)}:🔥]`, base + 11);
  await pushEvent(page, control);
  await expect(page.locator('.chat-msg')).toHaveCount(3);
  await pushEvent(page, futureTarget);
  const targetRow = page.locator('.chat-msg', { hasText: 'future target message' });
  await expect(targetRow).toBeVisible({ timeout: 10_000 });
  await expect(targetRow.locator('.reaction-chip', { hasText: '🔥' })).toBeVisible();
  await expect(page.locator('.chat-msg')).toHaveCount(4);

  // Home logs only real chat messages, never reaction control payloads.
  await page.locator('.logo-btn').click();
  await expect(page.locator('.home-msg', { hasText: '[react:' })).toHaveCount(0);
  await expect(page.locator('.home-msg', { hasText: 'future target message' })).toHaveCount(1);
});


test('Image files send in geohash chat and DMs via Blossom as public NIP-92 images', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'desktop flow');
  const seed = buildSeed();
  await installFakeRelay(page, seed.events);
  const uploads: { body: Buffer; auth: any; contentType: string | null }[] = [];
  const uploadHandler = async (route: any) => {
    const req = route.request();
    if (req.method() === 'OPTIONS') {
      await route.fulfill({ status: 204, headers: CORS_HEADERS });
      return;
    }
    const body = req.postDataBuffer() ?? Buffer.alloc(0);
    const headers = req.headers();
    const auth = JSON.parse(Buffer.from((headers['authorization'] ?? '').replace(/^Nostr\s+/i, ''), 'base64').toString('utf8'));
    uploads.push({ body, auth, contentType: headers['content-type'] ?? null });
    const sha = sha256HexNode(body);
    await route.fulfill({
      status: 201,
      headers: { ...CORS_HEADERS, 'content-type': 'application/json' },
      body: JSON.stringify({ url: `https://blossom.test/blob/${sha}`, sha256: sha }),
    });
  };
  await page.route('https://nostr.download/upload', uploadHandler);
  await page.route(/https:\/\/blossom\.test\/blob\/[0-9a-f]+/, async (route) => {
    if (route.request().method() === 'OPTIONS') {
      await route.fulfill({ status: 204, headers: CORS_HEADERS });
      return;
    }
    const match = route.request().url().match(/blob\/([0-9a-f]+)$/);
    const found = uploads.find((u) => sha256HexNode(u.body) === match?.[1]);
    await route.fulfill({
      status: found ? 200 : 404,
      headers: { ...CORS_HEADERS, 'content-type': found ? 'image/jpeg' : 'text/plain' },
      body: found ? found.body : Buffer.from('missing'),
    });
  });
  await bootFresh(page);
  await switchIdentity(page, seed.identities.me.nsec, 'Tester');
  await joinChannel(page, 'u4pruy');
  await expect(page.locator('#image-file-input')).toHaveAttribute('type', 'file');
  await expect(page.locator('.composer-attach')).toHaveAttribute('aria-label', 'Attach image file');

  // Non-image files are rejected before upload.
  await page.locator('#image-file-input').setInputFiles({ name: 'note.txt', mimeType: 'text/plain', buffer: Buffer.from('not an image') });
  await expect(page.locator('#toast-root .toast')).toContainText('Unsupported image', { timeout: 5000 });
  expect(uploads).toHaveLength(0);

  // Channel image: re-encoded metadata-free JPEG uploaded publicly and sent as a standard URL + imeta tag.
  await page.locator('#image-file-input').setInputFiles({ name: 'sunset.png', mimeType: 'image/png', buffer: Buffer.from(PNG_1X1_BASE64, 'base64') });
  await expect(page.locator('#toast-root .toast')).toContainText('Image sent.', { timeout: 10_000 });
  expect(uploads).toHaveLength(1);
  expect(uploads[0]!.contentType).toBe('image/jpeg');
  expect(uploads[0]!.body.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
  expect(uploads[0]!.auth.kind).toBe(24242);
  expect(verifyEvent(uploads[0]!.auth)).toBe(true);
  expect(uploads[0]!.auth.pubkey).not.toBe(seed.identities.me.pk);
  const uploadedHash = sha256HexNode(uploads[0]!.body);
  expect(uploads[0]!.auth.tags).toEqual(expect.arrayContaining([['t', 'upload'], ['x', uploadedHash]]));
  const chatUrl = `https://blossom.test/blob/${uploadedHash}`;
  const chatPublished = (await publishedEvents(page)).filter((e: any) => e.kind === 20000 && e.content === chatUrl);
  expect(chatPublished).toHaveLength(1);
  expect(chatPublished[0].content).not.toContain('[bitchat-media:');
  const chatImeta = chatPublished[0].tags.find((t: string[]) => t[0] === 'imeta');
  expect(chatImeta).toEqual(expect.arrayContaining(['imeta', `url ${chatUrl}`, 'm image/jpeg', `x ${uploadedHash}`, 'alt sunset.jpg']));
  expect(chatImeta?.some((v: string) => /^dim \d+x\d+$/.test(v))).toBe(true);
  expect(chatImeta?.some((v: string) => /^size \d+$/.test(v))).toBe(true);
  const chatRow = page.locator('.chat-msg.own').last();
  await expect(chatRow.locator('.msg-link')).toHaveAttribute('href', chatUrl);
  await expect(chatRow).not.toContainText('[bitchat-media:');
  await expect(chatRow.locator('.media-load-btn')).toContainText(/load image/i);
  await chatRow.locator('.media-load-btn').click();
  const chatImg = chatRow.locator('img.media-img');
  await expect(chatImg).toBeVisible();
  await expect(chatImg).toHaveAttribute('src', chatUrl);
  await expect.poll(async () => chatImg.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0), { timeout: 6000 }).toBe(true);
  await expect(chatRow.locator('.media-caption')).toContainText('blossom.test');
  await expect(chatRow.locator('.media-hide-btn')).toBeVisible();
  await chatRow.locator('.media-hide-btn').click();
  await expect(chatRow.locator('img.media-img')).toHaveCount(0);
  await expect(chatRow.locator('.media-load-btn')).toContainText(/load image/i);

  // The stored Home row keeps the standard URL + imeta preview without any marker text.
  await page.locator('.logo-btn').click();
  const homeRow = page.locator('.home-msg').last();
  await expect(homeRow.locator('.msg-link')).toHaveAttribute('href', chatUrl);
  await expect(homeRow).not.toContainText('[bitchat-media:');
  await expect(homeRow.locator('.media-load-btn')).toContainText(/load image/i);

  // DM image: Bob receives a standard NIP-17 plaintext rumor with the URL and imeta tag.
  await page.locator('.footer-nav .nav-btn[aria-label="Direct messages"]').click();
  await page.locator('.dm-item', { hasText: 'Bob' }).click();
  await expect(page.locator('.dm-thread-pane')).toContainText('Hey! This is Bob');
  await page.locator('#image-file-input').setInputFiles({ name: 'dm-photo.png', mimeType: 'image/png', buffer: Buffer.from(PNG_1X1_BASE64, 'base64') });
  await expect(page.locator('#toast-root .toast')).toContainText('Image sent.', { timeout: 10_000 });
  expect(uploads).toHaveLength(2);
  const dmUrl = `https://blossom.test/blob/${sha256HexNode(uploads[1]!.body)}`;
  const dmRow = page.locator('.dm-msg.own').last();
  await expect(dmRow.locator('.msg-link')).toHaveAttribute('href', dmUrl);
  await expect(dmRow).not.toContainText('[bitchat-media:');
  await expect(dmRow.locator('.media-load-btn')).toContainText(/load image/i);
  let dmRumor: any = null;
  await expect.poll(async () => {
    const wraps = (await publishedEvents(page)).filter((e: any) => e.kind === 1059 && !String(e.content).startsWith('v2:'));
    for (const w of wraps) {
      try {
        const { rumor } = unwrapDmWrap(w, seed.identities.bob.sk);
        if (rumor.content === dmUrl) {
          dmRumor = rumor;
          return true;
        }
      } catch {
        // not for Bob
      }
    }
    return false;
  }, { timeout: 10_000 }).toBe(true);
  expect(dmRumor.content).not.toContain('[bitchat-media:');
  const dmImeta = dmRumor.tags.find((t: string[]) => t[0] === 'imeta');
  expect(dmImeta).toEqual(expect.arrayContaining(['imeta', `url ${dmUrl}`, 'm image/jpeg']));
});

test('Bitchat-compatible DMs: embedded inbound decodes, replies use standard plaintext NIP-17 for native and standard peers', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'desktop flow');
  const seed = buildSeed();
  const now = Math.floor(Date.now() / 1000);
  seed.events.push(profileEvent(seed.identities.carol, { name: 'carol', display_name: 'Carol' }, now - 5000));
  const embeddedInbound = encodeBitchatEmbedded('hello from native bitchat', { messageId: 'carol-mid-1', timestampMs: now * 1000 })!;
  seed.events.push(makeDmWrap(seed.identities.carol, seed.identities.me.pk, embeddedInbound, { tags: [['p', seed.identities.me.pk]], createdAt: now - 90 }).wrap);
  await installFakeRelay(page, seed.events);
  await bootFresh(page);
  await switchIdentity(page, seed.identities.me.nsec, 'Tester');
  await page.locator('.footer-nav .nav-btn[aria-label="Direct messages"]').click();
  await page.locator('.dm-item', { hasText: 'Carol' }).click();
  const thread = page.locator('.dm-thread-pane');
  await expect(thread).toContainText('hello from native bitchat', { timeout: 10_000 });
  await expect(thread).not.toContainText('bitchat1:');

  await enterInsert(page);
  await page.locator('#composer-input').fill('native reply from heaven');
  await page.locator('#composer-input').press('Enter');
  await expect(thread.locator('.dm-msg.own', { hasText: 'native reply from heaven' })).toBeVisible({ timeout: 10_000 });

  let carolRumor: any = null;
  let carolWrap: any = null;
  await expect.poll(async () => {
    const wraps = (await publishedEvents(page)).filter((e: any) => e.kind === 1059);
    for (const w of wraps) {
      try {
        const { rumor } = unwrapDmWrap(w, seed.identities.carol.sk);
        if (rumor.content === 'native reply from heaven') {
          carolRumor = rumor;
          carolWrap = w;
          return true;
        }
      } catch {
        // not for Carol
      }
    }
    return false;
  }, { timeout: 10_000 }).toBe(true);
  expect(carolWrap.content.startsWith('v2:')).toBe(false); // standard NIP-44/NIP-17 outer envelope
  expect(carolWrap.tags.filter((t: string[]) => t[0] === 'p')).toEqual([['p', seed.identities.carol.pk]]);
  expect(carolRumor.tags).toEqual(expect.arrayContaining([['p', seed.identities.carol.pk], ['client', 'heaven']]));
  expect(carolRumor.content).toBe('native reply from heaven');
  expect(carolRumor.content.startsWith('bitchat1:')).toBe(false);

  // The same DM also goes out as a Bitchat/glub legacy v2 wrap carrying an embedded bitchat1 packet
  // whose TLV message id equals the rumor's shared `x` id, so NYM/glub/Bitchat track one reaction target.
  let legacyCarolWrap: any = null;
  await expect.poll(async () => {
    const wraps = (await publishedEvents(page)).filter((e: any) => e.kind === 1059 && String(e.content).startsWith('v2:') && e.tags.some((t: string[]) => t[0] === 'p' && t[1] === seed.identities.carol.pk));
    if (!wraps.length) return false;
    legacyCarolWrap = wraps[wraps.length - 1];
    return true;
  }, { timeout: 10_000 }).toBe(true);
  expect(legacyCarolWrap.tags).toEqual([['p', seed.identities.carol.pk]]);
  const legacyOpened = unwrapLegacyDmWrap(legacyCarolWrap, seed.identities.carol.sk);
  expect(legacyOpened.seal.kind).toBe(13);
  expect(legacyOpened.seal.tags).toEqual([]);
  expect(legacyOpened.seal.pubkey).toBe(seed.identities.me.pk);
  expect(legacyOpened.rumor.kind).toBe(14);
  expect(legacyOpened.rumor.tags).toEqual([]);
  expect(await decodeBitchatEmbedded(legacyOpened.rumor.content)).toBe('native reply from heaven');
  const legacyPacket = (await parseBitchatPacket(base64UrlToBytes(legacyOpened.rumor.content.slice('bitchat1:'.length))!))!;
  expect(legacyPacket.type).toBe(0x11);
  expect(legacyPacket.payload[0]).toBe(0x01);
  const legacyIdLen = legacyPacket.payload[2]!;
  const sharedDmId = carolRumor.tags.find((t: string[]) => t[0] === 'x')?.[1];
  expect(sharedDmId).toMatch(/^[0-9a-f]{64}$/);
  expect(new TextDecoder().decode(legacyPacket.payload.slice(3, 3 + legacyIdLen))).toBe(sharedDmId);

  // Bob's standard NIP-17 conversation keeps sending plaintext rumor content.
  await page.locator('.footer-nav .nav-btn[aria-label="Direct messages"]').click();
  await page.locator('.dm-item', { hasText: 'Bob' }).click();
  await expect(thread).toContainText('Hey! This is Bob');
  if (!(await page.locator('.mode-chip').innerText()).includes('INSERT')) await enterInsert(page);
  await page.locator('#composer-input').fill('plain reply for standard peer');
  await page.locator('#composer-input').press('Enter');
  await expect(thread.locator('.dm-msg.own', { hasText: 'plain reply for standard peer' })).toBeVisible({ timeout: 10_000 });
  let bobRumor: any = null;
  await expect.poll(async () => {
    const wraps = (await publishedEvents(page)).filter((e: any) => e.kind === 1059);
    for (const w of wraps) {
      try {
        const { rumor } = unwrapDmWrap(w, seed.identities.bob.sk);
        if (rumor.content === 'plain reply for standard peer') {
          bobRumor = rumor;
          return true;
        }
      } catch {
        // not for Bob
      }
    }
    return false;
  }, { timeout: 10_000 }).toBe(true);
  expect(bobRumor.content).toBe('plain reply for standard peer');
  expect(bobRumor.content.startsWith('bitchat1:')).toBe(false);
});

test('Public chat images and profile pictures strip EXIF, XMP, ICC, IPTC and comment metadata', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'desktop flow');
  const seed = buildSeed();
  await installFakeRelay(page, seed.events);
  const profileUploads: Buffer[] = [];
  await page.route('https://blossom.primal.net/upload', async (route) => {
    const req = route.request();
    if (req.method() === 'OPTIONS') {
      await route.fulfill({ status: 204, headers: CORS_HEADERS });
      return;
    }
    const body = req.postDataBuffer() ?? Buffer.alloc(0);
    profileUploads.push(body);
    await route.fulfill({
      status: 200,
      headers: { ...CORS_HEADERS, 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'https://media.test/clean-avatar.jpg', sha256: sha256HexNode(body) }),
    });
  });
  await page.route('https://media.test/clean-avatar.jpg', async (route) => {
    await route.fulfill({ status: 200, contentType: 'image/jpeg', body: profileUploads[0] ?? Buffer.alloc(0) });
  });
  const chatUploads: Buffer[] = [];
  await page.route('https://nostr.download/upload', async (route) => {
    const req = route.request();
    if (req.method() === 'OPTIONS') {
      await route.fulfill({ status: 204, headers: CORS_HEADERS });
      return;
    }
    const body = req.postDataBuffer() ?? Buffer.alloc(0);
    chatUploads.push(body);
    const sha = sha256HexNode(body);
    await route.fulfill({
      status: 201,
      headers: { ...CORS_HEADERS, 'content-type': 'application/json' },
      body: JSON.stringify({ url: `https://blossom.test/blob/${sha}`, sha256: sha }),
    });
  });
  await page.route(/https:\/\/blossom\.test\/blob\/[0-9a-f]+/, async (route) => {
    const sha = route.request().url().split('/').pop();
    const index = chatUploads.findIndex((b) => sha256HexNode(b) === sha);
    await route.fulfill({
      status: index >= 0 ? 200 : 404,
      headers: { ...CORS_HEADERS, 'content-type': index >= 0 ? 'image/jpeg' : 'text/plain' },
      body: index >= 0 ? chatUploads[index]! : Buffer.from('missing'),
    });
  });
  await bootFresh(page);
  await switchIdentity(page, seed.identities.me.nsec, 'Tester');

  // Profile picture upload: re-encoded JPEG is metadata-free.
  await page.locator('.profile-mini').click();
  const profile = page.locator('.profile-panel');
  await expect(profile).toBeVisible();
  await profile.locator('#own-picture').setInputFiles({ name: 'avatar-exif.jpg', mimeType: 'image/jpeg', buffer: metadataJpeg() });
  await profile.locator('.profile-edit-form').getByRole('button', { name: /^save$/i }).click();
  await expect(page.locator('#toast-root .toast')).toContainText('Profile saved.', { timeout: 10_000 });
  expect(profileUploads).toHaveLength(1);
  expectNoJpegMetadata(profileUploads[0]!);
  await profile.getByRole('button', { name: /load avatar/i }).click();
  await expect(profile.locator('.profile-avatar-img')).toBeVisible();
  await expect.poll(async () => profile.locator('.profile-avatar-img').evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0), { timeout: 6000 }).toBe(true);
  await page.locator('.overlay-close').click();
  await dismissToast(page);

  // Chat image: uploaded public JPEG is metadata-free and announced with standard imeta tags.
  await joinChannel(page, 'u4pruy');
  await page.locator('#image-file-input').setInputFiles({ name: 'exif-photo.jpg', mimeType: 'image/jpeg', buffer: metadataJpeg() });
  await expect(page.locator('#toast-root .toast')).toContainText('Image sent.', { timeout: 10_000 });
  expect(chatUploads).toHaveLength(1);
  expect(chatUploads[0]!.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
  expectNoJpegMetadata(chatUploads[0]!);
  const uploadedSha = sha256HexNode(chatUploads[0]!);
  const uploadedUrl = `https://blossom.test/blob/${uploadedSha}`;
  const published = (await publishedEvents(page)).filter((e: any) => e.kind === 20000 && e.content === uploadedUrl);
  expect(published).toHaveLength(1);
  expect(published[0].content).not.toContain('[bitchat-media:');
  const imeta = published[0].tags.find((t: string[]) => t[0] === 'imeta');
  expect(imeta).toEqual(expect.arrayContaining(['imeta', `url ${uploadedUrl}`, 'm image/jpeg', `x ${uploadedSha}`, 'alt exif-photo.jpg']));
  const row = page.locator('.chat-msg.own').last();
  await row.locator('.media-load-btn').click();
  const img = row.locator('img.media-img');
  await expect(img).toBeVisible();
  await expect(img).toHaveAttribute('src', uploadedUrl);
  await expect.poll(async () => img.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0), { timeout: 6000 }).toBe(true);
});

test('DM peer wrap targets the recipient custom kind-10050 relay with a strict two-element p tag and unwraps in a standard NIP-17 client', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'desktop flow');
  const seed = buildSeed();
  const now = Math.floor(Date.now() / 1000);
  seed.events = seed.events.filter((e) => !(e.kind === 10050 && e.pubkey === seed.identities.bob.pk));
  seed.events.push(makeEvent(seed.identities.bob, 10050, [['relay', 'wss://inbox.custom.test']], '', now - 50));
  await installFakeRelay(page, seed.events);
  await bootFresh(page);
  await switchIdentity(page, seed.identities.me.nsec, 'Tester');
  await page.locator('.footer-nav .nav-btn[aria-label="Direct messages"]').click();
  await page.locator('.dm-item', { hasText: 'Bob' }).click();
  await expect(page.locator('.dm-thread-pane')).toContainText('Hey! This is Bob');
  await enterInsert(page);
  await page.locator('#composer-input').fill('custom inbox targeting');
  await page.locator('#composer-input').press('Enter');
  let wrap: any = null;
  await expect.poll(async () => {
    const events = (await publishedOn(page, 'wss://inbox.custom.test')).filter((e: any) => e.kind === 1059 && e.tags.some((t: string[]) => t[0] === 'p' && t[1] === seed.identities.bob.pk));
    for (const candidate of events.reverse()) {
      try {
        const rumor = unwrapWithStandardClient(candidate, seed.identities.bob.sk);
        if (rumor.content === 'custom inbox targeting' && rumor.pubkey === seed.identities.me.pk) {
          wrap = candidate;
          return true;
        }
      } catch {
        // not this wrap
      }
    }
    return false;
  }, { timeout: 20_000 }).toBe(true);
  expect(wrap.tags.filter((t: string[]) => t[0] === 'p')).toEqual([['p', seed.identities.bob.pk]]);
  // Built-in relays still receive the fallback copy, while the recipient's inbox relay is explicitly targeted.
  expect((await publishedOn(page, 'wss://nos.lol')).some((e: any) => e.id === wrap.id)).toBe(true);
});

test('DM discovers a recipient kind-10050 list stored only on a NIP-65 write relay and publishes to that inbox', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'desktop flow');
  const seed = buildSeed();
  const now = Math.floor(Date.now() / 1000);
  seed.events = seed.events.filter((e) => !(e.kind === 10050 && e.pubkey === seed.identities.bob.pk));
  seed.events.push(
    makeEvent(
      seed.identities.bob,
      10002,
      [
        ['r', 'wss://write.custom.test', 'write'],
        ['r', 'wss://read.custom.test', 'read'],
      ],
      '',
      now - 100,
    ),
  );
  const dmList = makeEvent(seed.identities.bob, 10050, [['relay', 'wss://inbox.fromwrite.test']], '', now - 40);
  await installFakeRelay(page, seed.events);
  await bootFresh(page);
  await switchIdentity(page, seed.identities.me.nsec, 'Tester');
  await seedRelayOnly(page, 'wss://write.custom.test', [dmList]);
  await page.locator('.footer-nav .nav-btn[aria-label="Direct messages"]').click();
  await page.locator('.dm-item', { hasText: 'Bob' }).click();
  await enterInsert(page);
  await page.locator('#composer-input').fill('nip65 write discovery');
  await page.locator('#composer-input').press('Enter');
  let wrap: any = null;
  await expect.poll(async () => {
    const events = (await publishedOn(page, 'wss://inbox.fromwrite.test')).filter((e: any) => e.kind === 1059 && e.tags.some((t: string[]) => t[0] === 'p' && t[1] === seed.identities.bob.pk));
    for (const candidate of events.reverse()) {
      try {
        const rumor = unwrapWithStandardClient(candidate, seed.identities.bob.sk);
        if (rumor.content === 'nip65 write discovery' && rumor.pubkey === seed.identities.me.pk) {
          wrap = candidate;
          return true;
        }
      } catch {
        // not this wrap
      }
    }
    return false;
  }, { timeout: 20_000 }).toBe(true);
  expect(wrap.tags.filter((t: string[]) => t[0] === 'p')).toEqual([['p', seed.identities.bob.pk]]);
});

test('DM discovers a recipient kind-10050 list stored only on a connected geo relay and delivers to its custom inbox', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'desktop flow');
  const seed = buildSeed();
  const now = Math.floor(Date.now() / 1000);
  seed.events = seed.events.filter((e) => !(e.kind === 10050 && e.pubkey === seed.identities.bob.pk));
  const dmList = makeEvent(seed.identities.bob, 10050, [['relay', 'wss://inbox.geo.test']], '', now - 40);
  await installFakeRelay(page, seed.events);
  await bootFresh(page);
  await switchIdentity(page, seed.identities.me.nsec, 'Tester');
  await expect.poll(async () => (await connectionList(page)).some((c) => c.url === 'wss://relay.agentry.com'), { timeout: 10_000 }).toBe(true);
  await seedRelayOnly(page, 'wss://relay.agentry.com', [dmList]);
  await page.locator('.footer-nav .nav-btn[aria-label="Direct messages"]').click();
  await page.locator('.dm-item', { hasText: 'Bob' }).click();
  await enterInsert(page);
  await page.locator('#composer-input').fill('geo relay discovery');
  await page.locator('#composer-input').press('Enter');
  let wrap: any = null;
  await expect.poll(async () => {
    const events = (await publishedOn(page, 'wss://inbox.geo.test')).filter((e: any) => e.kind === 1059 && e.tags.some((t: string[]) => t[0] === 'p' && t[1] === seed.identities.bob.pk));
    for (const candidate of events.reverse()) {
      try {
        const rumor = unwrapWithStandardClient(candidate, seed.identities.bob.sk);
        if (rumor.content === 'geo relay discovery' && rumor.pubkey === seed.identities.me.pk) {
          wrap = candidate;
          return true;
        }
      } catch {
        // not this wrap
      }
    }
    return false;
  }, { timeout: 20_000 }).toBe(true);
  expect(wrap.tags.filter((t: string[]) => t[0] === 'p')).toEqual([['p', seed.identities.bob.pk]]);
});

test('DM without kind-10050 falls back to recipient NIP-65 read relays and includes them in delivery', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'desktop flow');
  const seed = buildSeed();
  const now = Math.floor(Date.now() / 1000);
  seed.events = seed.events.filter((e) => !(e.kind === 10050 && e.pubkey === seed.identities.bob.pk));
  seed.events.push(makeEvent(seed.identities.bob, 10002, [['r', 'wss://read.fallback.test', 'read']], '', now - 100));
  await installFakeRelay(page, seed.events);
  await bootFresh(page);
  await switchIdentity(page, seed.identities.me.nsec, 'Tester');
  await page.locator('.footer-nav .nav-btn[aria-label="Direct messages"]').click();
  await page.locator('.dm-item', { hasText: 'Bob' }).click();
  await enterInsert(page);
  await page.locator('#composer-input').fill('nip65 read fallback');
  await page.locator('#composer-input').press('Enter');
  let wrap: any = null;
  await expect.poll(async () => {
    const events = (await publishedOn(page, 'wss://read.fallback.test')).filter((e: any) => e.kind === 1059 && e.tags.some((t: string[]) => t[0] === 'p' && t[1] === seed.identities.bob.pk));
    for (const candidate of events.reverse()) {
      try {
        const rumor = unwrapWithStandardClient(candidate, seed.identities.bob.sk);
        if (rumor.content === 'nip65 read fallback' && rumor.pubkey === seed.identities.me.pk) {
          wrap = candidate;
          return true;
        }
      } catch {
        // not this wrap
      }
    }
    return false;
  }, { timeout: 20_000 }).toBe(true);
  expect(wrap.tags.filter((t: string[]) => t[0] === 'p')).toEqual([['p', seed.identities.bob.pk]]);
});

test('Local identities publish a standard NIP-17 kind-10050 DM inbox list when missing and preserve an existing one', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'desktop flow');
  await installFakeRelay(page, []);
  await bootFresh(page);
  let ownList: any = null;
  await expect.poll(async () => {
    const published = await publishedEvents(page);
    const list = published.find((e: any) => e.kind === 10050);
    if (list && list.tags.some((t: string[]) => t[0] === 'relay' && t[1] === 'wss://relay.primal.net') && list.tags.some((t: string[]) => t[0] === 'relay' && t[1] === 'wss://nostr.data.haus')) {
      ownList = list;
      return true;
    }
    return false;
  }, { timeout: 10_000 }).toBe(true);
  const pub = await publishedEvents(page);
  const kind0 = pub.find((e: any) => e.kind === 0);
  expect(ownList.pubkey).toBe(kind0.pubkey);
  expect(ownList.content).toBe('');
  expect(verifyEvent(ownList)).toBe(true);
  expect(ownList.tags).toEqual(expect.arrayContaining([['relay', 'wss://relay.ditto.pub'], ['relay', 'wss://nostr.bitcoiner.social'], ['relay', 'wss://relay.nostr.net']]));

  // Switching to an identity that already has a kind-10050 list must not overwrite it.
  const seed = buildSeed();
  await page.evaluate((evs) => (window as any).__heavenTest.seed(evs), seed.events);
  await switchIdentity(page, seed.identities.me.nsec, 'Tester');
  await page.waitForTimeout(900);
  expect((await publishedEvents(page)).some((e: any) => e.kind === 10050 && e.pubkey === seed.identities.me.pk)).toBe(false);
});

test('DM status clears on the first relay OK and never reverts while stalled relays time out', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'desktop flow');
  const seed = buildSeed();
  // relay.primal.net accepts and broadcasts the wrap but withholds NIP-01 OK, simulating a hung relay.
  await installFakeRelay(page, seed.events, { silentOkRelays: ['wss://relay.primal.net'] });
  await bootFresh(page);
  await switchIdentity(page, seed.identities.me.nsec, 'Tester');
  await page.locator('.footer-nav .nav-btn[aria-label="Direct messages"]').click();
  await page.locator('.dm-item', { hasText: 'Bob' }).click();
  await expect(page.locator('.dm-thread-pane')).toContainText('Hey! This is Bob');
  await enterInsert(page);
  await page.locator('#composer-input').fill('fast status visibility');
  const started = Date.now();
  await page.locator('#composer-input').press('Enter');
  const own = page.locator('.dm-thread-pane .msg.own', { hasText: 'fast status visibility' });
  await expect(own).toBeVisible({ timeout: 10_000 });
  await expect(own.locator('.dm-status')).toBeHidden({ timeout: 2_500 });
  expect(Date.now() - started).toBeLessThan(4_000);
  // Stay hidden well past the 6s per-relay publish timeout while the silent relay is retried in the background.
  await page.waitForTimeout(6_500);
  await expect(own.locator('.dm-status')).toBeHidden();
  await expect(own.locator('.dm-status')).toHaveClass(/status-sent/);
});

test('Repeated identical DM text within the same second gets distinct rumor ids', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'desktop flow');
  const seed = buildSeed();
  await installFakeRelay(page, seed.events);
  await bootFresh(page);
  await switchIdentity(page, seed.identities.me.nsec, 'Tester');
  await page.locator('.footer-nav .nav-btn[aria-label="Direct messages"]').click();
  await page.locator('.dm-item', { hasText: 'Bob' }).click();
  await expect(page.locator('.dm-thread-pane')).toContainText('Hey! This is Bob');
  await enterInsert(page);
  // Freeze Date.now so both messages would share created_at without collision handling.
  await page.evaluate(() => {
    (Date as any).now = () => 1798439000000;
  });
  await page.locator('#composer-input').fill('same text twice');
  await page.locator('#composer-input').press('Enter');
  await page.locator('#composer-input').fill('same text twice');
  await page.locator('#composer-input').press('Enter');
  await expect(page.locator('.dm-thread-pane .msg.own', { hasText: 'same text twice' })).toHaveCount(2, { timeout: 10_000 });
  await expect.poll(async () => {
    const wraps = (await publishedEvents(page)).filter((e: any) => e.kind === 1059 && e.tags.some((t: string[]) => t[0] === 'p' && t[1] === seed.identities.bob.pk));
    const rumors: any[] = [];
    for (const wrap of wraps) {
      try {
        const { rumor } = unwrapDmWrap(wrap, seed.identities.bob.sk);
        if (rumor.content === 'same text twice' && rumor.pubkey === seed.identities.me.pk) rumors.push(rumor);
      } catch {
        // other wrap
      }
    }
    return new Set(rumors.map((r) => r.id)).size;
  }, { timeout: 10_000 }).toBe(2);
  const statuses = await page.locator('.dm-thread-pane .msg.own .dm-status').evaluateAll((els) => els.map((el) => (el as HTMLElement).hidden));
  expect(statuses).toEqual([true, true]);
});

test('DM reactions interoperate: compact controls, NYM kind-7 add/remove, ID aliases, pending targets and dual copies', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'desktop flow');
  const seed = buildSeed();
  await installFakeRelay(page, seed.events);
  await bootFresh(page);
  await switchIdentity(page, seed.identities.me.nsec, 'Tester');
  await page.locator('.footer-nav .nav-btn[aria-label="Direct messages"]').click();
  await page.locator('.dm-item', { hasText: 'Bob' }).click();
  const thread = page.locator('.dm-thread-pane');
  await expect(thread).toContainText('Hey! This is Bob', { timeout: 10_000 });
  const base = Math.floor(Date.now() / 1000);
  const me = seed.identities.me;
  const bob = seed.identities.bob;

  // 1. Incoming glub/Bitchat legacy v2 message carries its own TLV message id (uppercase UUID).
  const glubMid = 'ABCD1234-5678-4ABC-9DEF-1234567890AB';
  await pushEvent(page, makeLegacyDmWrap(bob, me.pk, 'glub legacy hello', { messageId: glubMid, createdAt: base + 1 }));
  const glubRow = thread.locator('.dm-msg', { hasText: 'glub legacy hello' });
  await expect(glubRow).toBeVisible({ timeout: 10_000 });
  const glubRowId = (await glubRow.getAttribute('data-message-id'))!;
  expect(glubRowId).toMatch(/^[0-9a-f]{64}$/);

  // Incoming compact control from Bob targets the glub TLV id prefix, appears as a chip, stays hidden, and toggles off.
  await pushEvent(page, makeLegacyDmWrap(bob, me.pk, `[react:${glubMid.slice(0, 8).toLowerCase()}:🔥]`, { messageId: 'CTRL-ADD-1', createdAt: base + 2 }));
  await expect(glubRow.locator('.reaction-chip', { hasText: '🔥' })).toBeVisible({ timeout: 10_000 });
  await expect(thread).not.toContainText('[react:');
  const rowsBeforeOff = await thread.locator('.dm-msg').count();
  await pushEvent(page, makeLegacyDmWrap(bob, me.pk, `[react:${glubMid.slice(0, 8)}:🔥]`, { messageId: 'CTRL-OFF-1', createdAt: base + 3 }));
  await expect(glubRow.locator('.reaction-chip', { hasText: '🔥' })).toHaveCount(0);
  await expect(thread.locator('.dm-msg')).toHaveCount(rowsBeforeOff);

  // 2. Incoming NYM standard message uses an `x` shared id; kind-7 reactions match it and p may name the sender (own message).
  const xId = 'a1b2c3d4'.repeat(8);
  await pushEvent(page, makeDmWrap(bob, me.pk, 'nym tagged hello', { tags: [['p', me.pk], ['x', xId]], createdAt: base + 4 }).wrap);
  const nymRow = thread.locator('.dm-msg', { hasText: 'nym tagged hello' });
  await expect(nymRow).toBeVisible({ timeout: 10_000 });
  await pushEvent(page, makeDmWrap(bob, me.pk, '❤️', { kind: 7, tags: [['e', xId], ['p', bob.pk], ['k', '1059']], createdAt: base + 5 }).wrap);
  await expect(nymRow.locator('.reaction-chip', { hasText: '❤️' })).toBeVisible({ timeout: 10_000 });
  // Dual legacy compact copy from the same NYM actor does not double the chip.
  await pushEvent(page, makeLegacyDmWrap(bob, me.pk, `[react:${xId.slice(0, 8)}:❤️]`, { messageId: 'CTRL-NYM-ADD', createdAt: base + 5 }));
  await expect(nymRow.locator('.reaction-chip', { hasText: '❤️' })).toHaveCount(1);
  // NYM removal is kind 7 with action=remove (not kind 5).
  await pushEvent(page, makeDmWrap(bob, me.pk, '❤️', { kind: 7, tags: [['e', xId], ['p', bob.pk], ['k', '1059'], ['action', 'remove']], createdAt: base + 6 }).wrap);
  await expect(nymRow.locator('.reaction-chip', { hasText: '❤️' })).toHaveCount(0);
  // A late compact toggle cannot resurrect a standard action=remove state.
  await pushEvent(page, makeLegacyDmWrap(bob, me.pk, `[react:${xId.slice(0, 8)}:❤️]`, { messageId: 'CTRL-NYM-LATE', createdAt: base + 7 }));
  await expect(nymRow.locator('.reaction-chip', { hasText: '❤️' })).toHaveCount(0);

  // 3. Compact control that arrives before its target is held pending and applied when the target message lands.
  const pendingX = 'b2c3d4e5'.repeat(8);
  const pendingMsg = makeDmWrap(bob, me.pk, 'future targeted message', { tags: [['p', me.pk], ['x', pendingX]], createdAt: base + 10 });
  await pushEvent(page, makeLegacyDmWrap(bob, me.pk, `[react:${pendingX.slice(0, 8)}:🎉]`, { messageId: 'CTRL-PENDING', createdAt: base + 9 }));
  await pushEvent(page, pendingMsg.wrap);
  const pendingRow = thread.locator('.dm-msg', { hasText: 'future targeted message' });
  await expect(pendingRow).toBeVisible({ timeout: 10_000 });
  await expect(pendingRow.locator('.reaction-chip', { hasText: '🎉' })).toBeVisible();

  // 4. Outbound heaven reaction on glub message sends both kind 7 (e=message id, k=1059) and a unique legacy compact wrap.
  await openMessageMenu(glubRow);
  await page.locator('.msg-menu .quick-react', { hasText: '🔥' }).click();
  await expect(glubRow.locator('.reaction-chip', { hasText: '🔥' })).toBeVisible({ timeout: 10_000 });

  const readOutbound = async () => {
    const wraps = (await publishedEvents(page)).filter((e: any) => e.kind === 1059 && e.tags.some((t: string[]) => t[0] === 'p' && t[1] === bob.pk));
    const standard: any[] = [];
    const legacy: { content: string; messageId: string; wrap: any }[] = [];
    for (const w of wraps) {
      if (String(w.content).startsWith('v2:')) {
        try {
          const opened = unwrapLegacyDmWrap(w, bob.sk);
          const decoded = await decodeBitchatEmbeddedPacket(opened.rumor.content);
          if (decoded && decoded.content.startsWith('[react:')) legacy.push({ ...decoded, wrap: w });
        } catch {
          // not for bob / control
        }
        continue;
      }
      try {
        const { rumor } = unwrapDmWrap(w, bob.sk);
        if (rumor.kind === 7 && rumor.pubkey === me.pk) standard.push(rumor);
      } catch {
        // not for bob
      }
    }
    return { standard, legacy };
  };

  let outbound = { standard: [] as any[], legacy: [] as { content: string; messageId: string; wrap: any }[] };
  await expect.poll(async () => {
    outbound = await readOutbound();
    return outbound.standard.some((r) => r.content === '🔥' && !r.tags.some((t: string[]) => t[0] === 'action')) &&
      outbound.legacy.some((l) => l.content === `[react:${glubMid.slice(0, 8)}:🔥]`);
  }, { timeout: 10_000 }).toBe(true);
  const addRumor = outbound.standard.find((r) => r.content === '🔥' && !r.tags.some((t: string[]) => t[0] === 'action'));
  expect(addRumor.tags).toEqual(expect.arrayContaining([['e', glubRowId], ['p', bob.pk], ['k', '1059'], ['client', 'heaven']]));
  const addLegacy = outbound.legacy.find((l) => l.content === `[react:${glubMid.slice(0, 8)}:🔥]`)!;
  expect(addLegacy.messageId).toMatch(/^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/);
  expect(addLegacy.wrap.tags).toEqual([['p', bob.pk]]);

  // Toggling off sends kind-7 action=remove, a new compact toggle with a fresh TLV id, and legacy kind-5 deletion.
  await glubRow.locator('.reaction-chip', { hasText: '🔥' }).click();
  await expect(glubRow.locator('.reaction-chip', { hasText: '🔥' })).toHaveCount(0, { timeout: 10_000 });
  await expect.poll(async () => {
    outbound = await readOutbound();
    const events = await publishedEvents(page);
    const removed = outbound.standard.some((r) => r.content === '🔥' && r.tags.some((t: string[]) => t[0] === 'action' && t[1] === 'remove'));
    const offControls = outbound.legacy.filter((l) => l.content === `[react:${glubMid.slice(0, 8)}:🔥]`);
    const kind5 = events.some((e: any) => {
      if (e.kind !== 1059 || String(e.content).startsWith('v2:') || !e.tags.some((t: string[]) => t[0] === 'p' && t[1] === bob.pk)) return false;
      try {
        const { rumor } = unwrapDmWrap(e, bob.sk);
        return rumor.kind === 5 && rumor.tags.some((t: string[]) => t[0] === 'e' && t[1] === addRumor.id);
      } catch {
        return false;
      }
    });
    return removed && offControls.length >= 2 && new Set(offControls.map((l) => l.messageId)).size >= 2 && kind5;
  }, { timeout: 15_000 }).toBe(true);
  const removeRumor = outbound.standard.find((r) => r.content === '🔥' && r.tags.some((t: string[]) => t[0] === 'action' && t[1] === 'remove'));
  expect(removeRumor.tags).toEqual(expect.arrayContaining([['e', glubRowId], ['p', bob.pk], ['k', '1059'], ['action', 'remove']]));
  const offControl = outbound.legacy.filter((l) => l.content === `[react:${glubMid.slice(0, 8)}:🔥]`).at(-1)!;
  expect(offControl.messageId).not.toBe(addLegacy.messageId);

  // 5. Outbound reaction to an `x`-tagged NYM message targets the x id and uses standard kind 7 only
  // (a parallel compact toggle would desync NYM's Bitchat parity marker).
  await openMessageMenu(nymRow);
  await page.locator('.msg-menu .quick-react', { hasText: '🎉' }).click();
  await expect(nymRow.locator('.reaction-chip', { hasText: '🎉' })).toBeVisible({ timeout: 10_000 });
  await expect.poll(async () => {
    outbound = await readOutbound();
    return outbound.standard.some((r) => r.content === '🎉' && r.tags.some((t: string[]) => t[0] === 'e' && t[1] === xId) && r.tags.some((t: string[]) => t[0] === 'p' && t[1] === bob.pk));
  }, { timeout: 10_000 }).toBe(true);
  expect(outbound.legacy.some((l) => l.content === `[react:${xId.slice(0, 8)}:🎉]`)).toBe(false);
});

test('Historical DMs replayed on reload appear as old read history, not new unread notifications', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'desktop flow');
  const seed = buildSeed();
  const now = Math.floor(Date.now() / 1000);
  seed.events.push(makeDmWrap(seed.identities.carol, seed.identities.me.pk, 'old dm from carol', { tags: [['p', seed.identities.me.pk]], createdAt: now - 7200 }).wrap);
  await installFakeRelay(page, seed.events);
  await bootFresh(page);
  await switchIdentity(page, seed.identities.me.nsec, 'Tester');
  // Let the inbox subscription and the identity-change startup backfill replay the old wraps.
  await page.waitForTimeout(1200);
  await expect(page.locator('#toast-root .toast')).toHaveCount(0);
  const dmNavBadge = page.locator('.footer-nav .nav-btn[aria-label="Direct messages"] .nav-badge');
  await expect(dmNavBadge).toBeHidden();
  await page.locator('.footer-nav .nav-btn[aria-label="Direct messages"]').click();
  await expect(page.locator('.dm-item', { hasText: 'Carol' })).toBeVisible({ timeout: 10_000 });
  await expect(page.locator('.dm-item', { hasText: 'Bob' })).toBeVisible();
  await expect(page.locator('.dm-item .dm-unread')).toHaveCount(0);
  await expect(page.locator('#toast-root .toast')).toHaveCount(0);

  // A genuinely new incoming DM still notifies and increments unread.
  await pushEvent(page, makeDmWrap(seed.identities.carol, seed.identities.me.pk, 'fresh live dm from carol', { tags: [['p', seed.identities.me.pk]], createdAt: now + 10 }).wrap);
  await expect(page.locator('#toast-root .toast')).toContainText('Encrypted message from @', { timeout: 10_000 });
  await expect(page.locator('.dm-item', { hasText: 'Carol' }).locator('.dm-unread')).toHaveText('1');
});

test('Composer mode and active geohash persist across Home/channel switches and reloads', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'desktop flow');
  const seed = buildSeed();
  await installFakeRelay(page, seed.events);
  await bootFresh(page);
  await switchIdentity(page, seed.identities.me.nsec, 'Tester');
  const chip = page.locator('.mode-chip');
  const input = page.locator('#composer-input');
  const uiState = async () => JSON.parse((await page.evaluate(() => localStorage.getItem('heaven:ui:v1'))) || '{}');

  // Enter INSERT on Home, switch to a geohash via the Home origin badge, and keep INSERT focused.
  await chip.click();
  await expect(chip).toContainText('INSERT');
  await expect(input).toBeFocused();
  await page.locator('.home-msg .origin-badge', { hasText: '#u4pruy' }).first().click();
  await expect(page.locator('.top-title')).toHaveText('#u4pruy');
  await expect(chip).toContainText('INSERT');
  await expect(input).toBeFocused();
  expect(await uiState()).toMatchObject({ mode: 'insert', geohash: 'u4pruy' });

  // Reload inside the channel restores both the channel and INSERT mode.
  await page.reload();
  await expect(page.locator('.app-shell')).toBeVisible({ timeout: 10_000 });
  await expect(page.locator('.top-title')).toHaveText('#u4pruy', { timeout: 10_000 });
  await expect(chip).toContainText('INSERT');
  await expect(input).toBeFocused();

  // Switching Home in INSERT keeps INSERT focused after reload too.
  await page.locator('.footer-nav .nav-btn[aria-label="Home"]').click();
  await expect(page.locator('.top-title')).toHaveText('Home');
  await expect(chip).toContainText('INSERT');
  await expect(input).toBeFocused();
  expect(await uiState()).toEqual({ mode: 'insert' });
  await page.reload();
  await expect(page.locator('.app-shell')).toBeVisible({ timeout: 10_000 });
  await expect(page.locator('.top-title')).toHaveText('Home');
  await expect(chip).toContainText('INSERT');
  await expect(input).toBeFocused();

  // Switching NORMAL off and back on persists too, and Home reload does not reopen the old channel.
  await chip.click();
  await expect(chip).toContainText('NORMAL');
  await page.locator('.home-msg .origin-badge', { hasText: '#u4pruy' }).first().click();
  await expect(page.locator('.top-title')).toHaveText('#u4pruy');
  await expect(chip).toContainText('NORMAL');
  await page.reload();
  await expect(page.locator('.app-shell')).toBeVisible({ timeout: 10_000 });
  await expect(page.locator('.top-title')).toHaveText('#u4pruy', { timeout: 10_000 });
  await expect(chip).toContainText('NORMAL');
  await page.locator('.footer-nav .nav-btn[aria-label="Home"]').click();
  await expect(page.locator('.top-title')).toHaveText('Home');
  await page.reload();
  await expect(page.locator('.app-shell')).toBeVisible({ timeout: 10_000 });
  await expect(page.locator('.top-title')).toHaveText('Home');
  await expect(chip).toContainText('NORMAL');
});

test('Profiles load through NIP-65 relays and fill Home/channel names when messages carry no n tag', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'desktop flow');
  const seed = buildSeed();
  const now = Math.floor(Date.now() / 1000);
  seed.events.push(makeEvent(seed.identities.carol, 10002, [['r', 'wss://write.custom.test']], '', now - 6000));
  const carolProfile = profileEvent(seed.identities.carol, { name: 'carol', display_name: 'Carol' }, now - 5000);
  await installFakeRelay(page, seed.events);
  await page.addInitScript(({ relayUrl, events }) => {
    (window as any).__heavenTest?.seedRelayOnly?.(relayUrl, events);
  }, { relayUrl: 'wss://write.custom.test', events: [carolProfile] });
  await bootFresh(page);
  await switchIdentity(page, seed.identities.me.nsec, 'Tester');

  const homeRow = page.locator('.home-msg', { hasText: 'no nickname here' });
  await expect(homeRow).toBeVisible({ timeout: 10_000 });
  await expect(homeRow.locator('.nick')).toHaveText(new RegExp(`^Carol#${suffix(seed.identities.carol.pk)}$`), { timeout: 15_000 });

  await joinChannel(page, 'u4pruy');
  const chatRow = page.locator('.chat-msg', { hasText: 'no nickname here' });
  await expect(chatRow.locator('.nick')).toHaveText(new RegExp(`^Carol#${suffix(seed.identities.carol.pk)}$`), { timeout: 10_000 });
});

test('Blocking an unloaded profile force-refreshes its username into the blocked list', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'desktop flow');
  const seed = buildSeed();
  await installFakeRelay(page, seed.events);
  await bootFresh(page);
  await switchIdentity(page, seed.identities.me.nsec, 'Tester');
  // Let the first profile lookup for Carol (absent from the seed) finish and mark it missing.
  await page.waitForTimeout(300);
  await joinChannel(page, 'u4pruy');
  const carolRow = page.locator('.chat-msg', { hasText: 'no nickname here' });
  await expect(carolRow).toBeVisible({ timeout: 10_000 });
  await expect(carolRow.locator('.nick')).toHaveText(new RegExp(`^anon#${suffix(seed.identities.carol.pk)}$`));

  // Carol's profile becomes available only after the earlier lookup missed.
  const now = Math.floor(Date.now() / 1000);
  await seedEvents(page, [profileEvent(seed.identities.carol, { name: 'carol', display_name: 'Carol' }, now - 500)]);
  await openMessageMenu(carolRow);
  await page.locator('.msg-menu .menu-item', { hasText: /^Block$/ }).click();
  await expect(carolRow).toHaveCount(0);

  await openSettings(page, 'filters');
  await openFold(page, 'blocked');
  await expect(page.locator('.blocked-list')).toContainText(`Carol#${suffix(seed.identities.carol.pk)}`, { timeout: 10_000 });
  await expect(page.locator('.blocked-list')).not.toContainText('anon');
  await expect.poll(async () => page.evaluate(() => JSON.parse(localStorage.getItem('heaven:blocked:v1') || '[]'))).toEqual(
    expect.arrayContaining([expect.objectContaining({ pubkey: seed.identities.carol.pk, name: 'Carol' })]),
  );
});

test('Viewing a profile from Home loads the username when its relay responds after faster empty relays', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'desktop flow');
  const seed = buildSeed();
  const now = Math.floor(Date.now() / 1000);
  const aliceProfile = profileEvent(seed.identities.alice, { name: 'alice', display_name: 'Alice', about: 'slow relay profile' }, now - 100);
  const events = seed.events.filter((ev: any) => !(ev.kind === 0 && ev.pubkey === seed.identities.alice.pk));
  await installFakeRelay(page, events, {
    relayOnlyEvents: { 'wss://relay.damus.io': [aliceProfile] },
    relayDelays: { 'wss://relay.damus.io': 650 },
  });
  await bootFresh(page);
  await switchIdentity(page, seed.identities.me.nsec, 'Tester');
  const aliceNick = page.locator('.home-msg .nick', { hasText: new RegExp(`^alice#${suffix(seed.identities.alice.pk)}$`) }).first();
  await expect(aliceNick).toBeVisible({ timeout: 10_000 });
  await aliceNick.click();
  const panel = page.locator('.profile-panel');
  await expect(panel).toBeVisible();
  await expect(panel.locator('.profile-name')).toHaveText(new RegExp(`^Alice#${suffix(seed.identities.alice.pk)}$`), { timeout: 10_000 });
  await expect(panel).toContainText('slow relay profile');
});

test('Relay rate limits back off publishes, retry automatically, and coalesce notices', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'desktop flow');
  const seed = buildSeed();
  await installFakeRelay(page, seed.events);
  await bootFresh(page);
  await switchIdentity(page, seed.identities.me.nsec, 'Tester');
  await joinChannel(page, 'u4pruy');
  await enterInsert(page);
  await page.evaluate(() => (window as any).__heavenTest.rejectNext(20000, 'rate limited chat', 'rate-limited: retry after 2s'));
  await page.locator('#composer-input').fill('rate limited chat');
  const started = Date.now();
  await page.locator('#composer-input').press('Enter');
  const row = page.locator('.chat-msg.own', { hasText: 'rate limited chat' });
  await expect(row).toBeVisible({ timeout: 5000 });
  // Still waiting on the relay-provided 2s retry window instead of immediately failing.
  await page.waitForTimeout(1100);
  await expect(row.locator('.chat-status')).toHaveClass(/status-pending/);
  expect((await publishedEvents(page)).some((e: any) => e.kind === 20000 && e.content === 'rate limited chat')).toBe(false);
  await expect(row.locator('.chat-status')).toBeHidden({ timeout: 8000 });
  expect(Date.now() - started).toBeGreaterThanOrEqual(1900);
  expect((await publishedEvents(page)).some((e: any) => e.kind === 20000 && e.content === 'rate limited chat')).toBe(true);

  // Repeated rate-limit NOTICEs from one relay produce one friendly warning, not raw error spam.
  await pushNotice(page, 'wss://relay.damus.io', 'rate-limited: slow down');
  await pushNotice(page, 'wss://relay.damus.io', 'rate-limited: slow down');
  await expect(page.locator('#toast-root .toast')).toHaveCount(1);
  await expect(page.locator('#toast-root .toast')).toContainText('relay.damus.io is rate-limiting requests; backing off retries.');
});
