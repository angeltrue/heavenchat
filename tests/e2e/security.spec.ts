import { test, expect, type Page } from '@playwright/test';
import { finalizeEvent } from 'nostr-tools/pure';
import { DEFAULT_RELAYS } from '../../src/config';
import { validatedDifficulty } from '../../src/nostr/powCore';
import { installFakeRelay, publishedEvents, seedEvents, pushEvent } from './fake-relay';
import { buildSeed, makeEvent, makeIdentities, makeDmWrap } from './seed';
import { bootFresh, dismissToast, joinChannel, openFold, openSettings, switchIdentity } from './helpers';

const RELAY_COUNT = DEFAULT_RELAYS.length;

async function tripleClickLogo(page: Page): Promise<void> {
  const logo = page.locator('.logo-btn');
  await logo.click();
  await logo.click();
  await logo.click();
}

async function unlock(page: Page, seed: ReturnType<typeof buildSeed>): Promise<void> {
  await bootFresh(page);
  await switchIdentity(page, seed.identities.me.nsec, 'Tester');
  await expect(page.locator('.home-feed-wrap')).toBeVisible();
}

test('PANIC hidden in the logo (3 clicks + confirm), Ctrl+Shift+X and ZQ wipe local data and boot fresh random identities', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'desktop flow');
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const seed = buildSeed();
  await installFakeRelay(page, seed.events);
  await bootFresh(page);
  await expect(page.locator('.mini-name')).toHaveText(/^angel\d{4}#[0-9a-f]{4}$/);
  const firstHandle = await page.locator('.mini-name').innerText();
  const firstIdentity = await page.evaluate(() => localStorage.getItem('heaven:identity:v1'));
  expect(firstIdentity).toBeTruthy();
  const sealed = JSON.parse(firstIdentity!);
  expect(sealed).toMatchObject({ v: 2 });
  expect(typeof sealed.iv).toBe('string');
  expect(typeof sealed.ct).toBe('string');
  expect(firstIdentity).not.toContain('nsec');
  const vaultKey = await page.evaluate(async () => {
    return await new Promise<{ type: string; extractable: boolean; algorithm: string } | null>((resolve) => {
      const open = indexedDB.open('heaven-vault', 1);
      open.onerror = () => resolve(null);
      open.onsuccess = () => {
        const db = open.result;
        const tx = db.transaction('keys', 'readonly');
        const get = tx.objectStore('keys').get('identity');
        get.onsuccess = () => {
          const key = get.result as CryptoKey | undefined;
          db.close();
          resolve(key ? { type: key.type, extractable: key.extractable, algorithm: key.algorithm.name } : null);
        };
        get.onerror = () => {
          db.close();
          resolve(null);
        };
      };
    });
  });
  expect(vaultKey).toEqual({ type: 'secret', extractable: false, algorithm: 'AES-GCM' });
  await expect(page.locator('.lock-btn')).toHaveCount(0);
  await expect(page.locator('.panic-btn')).toHaveCount(0);

  // Persist a word-filter setting.
  await openSettings(page, 'filters');
  await openFold(page, 'words');
  await page.locator('.words-input').fill('secretword');
  await page.locator('.word-form').getByRole('button', { name: /save words/i }).click();
  await expect(page.locator('.word-filter-block .form-msg')).toContainText('Saved 1 term');
  await page.locator('.overlay-close').click();
  expect(await page.evaluate(() => localStorage.getItem('heaven:wordfilter:v1'))).toContain('secretword');

  // Triple-clicking the logo opens a confirmation popup; cancel leaves the session untouched.
  await tripleClickLogo(page);
  const confirm = page.locator('.confirm-panel');
  await expect(confirm).toBeVisible();
  await expect(confirm).toContainText('Panic wipe');
  await page.waitForTimeout(100);
  await page.screenshot({ path: 'test-results/screens/desktop-confirm.png' });
  await confirm.getByRole('button', { name: /^cancel$/i }).click();
  await expect(confirm).toHaveCount(0);
  await expect(page.locator('.mini-name')).toHaveText(firstHandle);
  expect(await page.evaluate(() => localStorage.getItem('heaven:wordfilter:v1'))).toContain('secretword');

  // Confirming the logo wipe clears storage and reloads into a new random identity.
  await tripleClickLogo(page);
  await expect(page.locator('.confirm-panel')).toBeVisible();
  await page.locator('.confirm-panel').getByRole('button', { name: /wipe everything/i }).click();
  await expect(page.locator('.app-shell')).toBeVisible({ timeout: 10_000 });
  await expect(page.locator('.mini-name')).toHaveText(/^angel\d{4}#[0-9a-f]{4}$/, { timeout: 10_000 });
  await expect(page.locator('.mini-name')).not.toHaveText(firstHandle);
  expect(await page.evaluate(() => localStorage.getItem('heaven:wordfilter:v1'))).toBeNull();
  const secondIdentity = await page.evaluate(() => localStorage.getItem('heaven:identity:v1'));
  expect(secondIdentity).toBeTruthy();
  expect(secondIdentity).not.toBe(firstIdentity);
  expect(JSON.parse(secondIdentity!)).toMatchObject({ v: 2 });
  expect(secondIdentity).not.toContain('nsec');
  // Panic clears the vault key, so the old ciphertext cannot be decrypted with the new key.
  const oldDecryptable = await page.evaluate(async (oldSealed) => {
    const key = await new Promise<CryptoKey | null>((resolve) => {
      const open = indexedDB.open('heaven-vault', 1);
      open.onerror = () => resolve(null);
      open.onsuccess = () => {
        const db = open.result;
        const tx = db.transaction('keys', 'readonly');
        const get = tx.objectStore('keys').get('identity');
        get.onsuccess = () => {
          const found = get.result as CryptoKey | undefined;
          db.close();
          resolve(found ?? null);
        };
        get.onerror = () => {
          db.close();
          resolve(null);
        };
      };
    });
    if (!key) return false;
    try {
      const b64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
      await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64(oldSealed.iv) }, key, b64(oldSealed.ct));
      return true;
    } catch {
      return false;
    }
  }, { iv: sealed.iv, ct: sealed.ct });
  expect(oldDecryptable).toBe(false);
  expect(await page.evaluate(() => Object.keys(localStorage).every((k) => k === 'heaven:identity:v1' || k === 'heaven:geochat:v1'))).toBe(true);
  expect(await page.evaluate(() => Object.keys(sessionStorage))).toEqual([]);
  expect(await page.locator('body').innerText()).not.toContain(firstHandle);

  // Global Ctrl+Shift+X panic shortcut.
  const handleBefore = await page.locator('.mini-name').innerText();
  const identityBefore = await page.evaluate(() => localStorage.getItem('heaven:identity:v1'));
  await page.locator('.top-title').click();
  await page.keyboard.press('Control+Shift+X');
  await expect(page.locator('.app-shell')).toBeVisible({ timeout: 10_000 });
  await expect(page.locator('.mini-name')).toHaveText(/^angel\d{4}#[0-9a-f]{4}$/, { timeout: 10_000 });
  await expect(page.locator('.mini-name')).not.toHaveText(handleBefore);
  expect(await page.evaluate(() => localStorage.getItem('heaven:identity:v1'))).not.toBe(identityBefore);
  expect(await page.evaluate(() => Object.keys(localStorage).every((k) => k === 'heaven:identity:v1' || k === 'heaven:geochat:v1'))).toBe(true);

  // Normal-mode ZQ (cancel with another key first, then ZQ).
  const handleBeforeZq = await page.locator('.mini-name').innerText();
  const identityBeforeZq = await page.evaluate(() => localStorage.getItem('heaven:identity:v1'));
  await page.locator('.top-title').click();
  await page.keyboard.press('Shift+Z');
  await expect(page.locator('.mode-chip')).toContainText('NORMAL Z');
  await page.keyboard.press('x');
  await expect(page.locator('.mode-chip')).toContainText('NORMAL');
  await page.keyboard.press('Shift+Z');
  await page.keyboard.press('Shift+Q');
  await expect(page.locator('.app-shell')).toBeVisible({ timeout: 10_000 });
  await expect(page.locator('.mini-name')).toHaveText(/^angel\d{4}#[0-9a-f]{4}$/, { timeout: 10_000 });
  await expect(page.locator('.mini-name')).not.toHaveText(handleBeforeZq);
  expect(await page.evaluate(() => localStorage.getItem('heaven:identity:v1'))).not.toBe(identityBeforeZq);
  expect(await page.evaluate(() => Object.keys(localStorage).every((k) => k === 'heaven:identity:v1' || k === 'heaven:geochat:v1'))).toBe(true);
  expect(errors).toEqual([]);
});

test('Legacy plaintext identity migrates to encrypted storage and restores the same key across reloads', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'desktop flow');
  const alice = buildSeed().identities.alice;
  await installFakeRelay(page, []);
  await page.addInitScript((nsec) => {
    if (sessionStorage.getItem('__legacy_seeded')) return;
    sessionStorage.setItem('__legacy_seeded', '1');
    localStorage.setItem('heaven:identity:v1', JSON.stringify({ v: 1, nsec, kind: 'local', name: 'Legacy' }));
  }, alice.nsec);
  await bootFresh(page);
  const handle = `Legacy#${alice.pk.slice(-4)}`;
  await expect(page.locator('.mini-name')).toHaveText(handle, { timeout: 10_000 });
  await expect.poll(async () => {
    const raw = await page.evaluate(() => localStorage.getItem('heaven:identity:v1') || '');
    try {
      return JSON.parse(raw).v === 2 && !raw.includes('nsec') ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  }).not.toBeNull();
  const migrated = await page.evaluate(() => localStorage.getItem('heaven:identity:v1'));
  expect(migrated).not.toContain(alice.nsec);
  expect(migrated).not.toContain('nsec');
  await openSettings(page, 'account');
  await expect(page.locator('.identity-card')).toContainText('local key · saved locally');
  await expect(page.locator('.id-npub')).toHaveText(alice.npub);
  await page.locator('.overlay-close').click();
  // The encrypted envelope decrypts across reloads to the same published key.
  await page.reload();
  await expect(page.locator('.app-shell')).toBeVisible({ timeout: 10_000 });
  await expect(page.locator('.mini-name')).toHaveText(handle, { timeout: 10_000 });
  const afterReload = await page.evaluate(() => localStorage.getItem('heaven:identity:v1'));
  expect(JSON.parse(afterReload!).v).toBe(2);
  expect(afterReload).not.toContain('nsec');
});

test('Without secure storage the local identity stays session-only and plaintext is removed', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'desktop flow');
  const alice = buildSeed().identities.alice;
  await installFakeRelay(page, []);
  await page.addInitScript(() => {
    IDBFactory.prototype.open = function () {
      throw new Error('secure storage blocked');
    };
  });
  await page.addInitScript((nsec) => {
    localStorage.setItem('heaven:identity:v1', JSON.stringify({ v: 1, nsec, kind: 'local', name: 'Legacy' }));
  }, alice.nsec);
  await bootFresh(page);
  await expect(page.locator('.mini-name')).toHaveText(`Legacy#${alice.pk.slice(-4)}`, { timeout: 10_000 });
  await expect.poll(async () => await page.evaluate(() => localStorage.getItem('heaven:identity:v1'))).toBeNull();
  expect(await page.evaluate(() => Object.values(localStorage).join('\n'))).not.toContain(alice.nsec);
  await openSettings(page, 'account');
  await expect(page.locator('.identity-card')).toContainText('local key · session only');
});

test('default key publishes a consolidated angel kind-0 profile; NIP-07 extension connects and posts geohash chat via Vim keys', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'desktop flow');
  await installFakeRelay(page, []);
  const me = makeIdentities().alice;
  await page.exposeFunction('__nip07GetPk', async () => me.pk);
  await page.exposeFunction('__nip07Sign', async (tpl: any) => finalizeEvent(tpl, me.sk));
  await page.addInitScript(() => {
    (window as any).nostr = {
      getPublicKey: async () => (window as any).__nip07GetPk(),
      signEvent: async (tpl: any) => (window as any).__nip07Sign(tpl),
    };
  });
  await bootFresh(page);
  await expect(page.locator('.mini-name')).toHaveText(/^angel\d{4}#[0-9a-f]{4}$/);
  await expect(page.locator('.mini-sub')).toContainText('random key');
  await expect(page.locator('.top-title')).toHaveText('Home');
  const handle = await page.locator('.mini-name').innerText();
  const base = handle.split('#')[0]!;
  // Default kind-0 carries name + display_name (so other clients never render "anon") and the client tag.
  await expect
    .poll(async () => {
      const pub = await publishedEvents(page);
      return pub.some((e: any) => e.kind === 0 && Array.isArray(e.tags) && e.tags.some((t: string[]) => t[0] === 'client' && t[1] === 'heaven') && JSON.parse(e.content).name === base && JSON.parse(e.content).display_name === base);
    }, { timeout: 10_000 })
    .toBe(true);

  await openSettings(page, 'account');
  await expect(page.locator('.id-name')).toHaveText(`@${handle}`);
  await openFold(page, 'keys');
  await page.getByRole('button', { name: /reveal secret key/i }).click();
  await expect(page.locator('.key-code')).toHaveText(/^nsec1[0-9a-z]+$/);
  await page.getByRole('button', { name: /^hide$/i }).click();

  // Connect the NIP-07 extension from Settings > account.
  await openFold(page, 'extension');
  await expect(page.locator('.identity-extension')).toContainText('NIP-44');
  await page.getByRole('button', { name: /connect extension/i }).click();
  await expect(page.locator('.settings-panel')).toHaveCount(0, { timeout: 10_000 });
  await expect(page.locator('.app-shell')).toBeVisible({ timeout: 10_000 });
  await expect(page.locator('.mini-sub')).toContainText('extension');
  await expect(page.locator('.mode-chip')).toContainText('NORMAL');
  await dismissToast(page);

  // Vim: :join opens the geohash chat; i enters INSERT; Enter sends kind 20000 signed by the connected identity.
  await page.locator('.top-title').click();
  await page.keyboard.press(':');
  await expect(page.locator('.mode-chip')).toContainText('COMMAND');
  await page.keyboard.type('join u4pruy');
  await page.keyboard.press('Enter');
  await expect(page.locator('.top-title')).toHaveText('#u4pruy');
  await expect(page.locator('.mode-chip')).toContainText('NORMAL');
  await page.keyboard.press('i');
  await expect(page.locator('.mode-chip')).toContainText('INSERT');
  await page.keyboard.type('signed by extension');
  await page.keyboard.press('Enter');
  await expect(page.locator('.chat-msg.own', { hasText: 'signed by extension' })).toBeVisible({ timeout: 10_000 });
  await expect.poll(async () => (await publishedEvents(page)).some((e: any) => e.kind === 20000 && e.content === 'signed by extension'), { timeout: 10_000 }).toBe(true);
  const ev = (await publishedEvents(page)).find((e: any) => e.kind === 20000 && e.content === 'signed by extension');
  expect(ev.pubkey).toBe(me.pk); // chat key matches the account/profile key
  expect(ev.tags).toEqual(expect.arrayContaining([['g', 'u4pruy'], ['client', 'heaven']]));
  expect(ev.tags.some((t: string[]) => t[0] === 't' && t[1] === 'teleport')).toBe(false);
  const nickTag = ev.tags.find((t: string[]) => t[0] === 'n');
  expect(nickTag?.[1]).toMatch(/^angel\d{4}$/);
  // NIP-07 signature flow still mines and includes the committed PoW nonce tag (geohash floor 16).
  expect(validatedDifficulty(ev)).toBeGreaterThanOrEqual(16);
  expect(ev.tags.find((t: string[]) => t[0] === 'nonce')?.[2]).toBe('16');
  expect(ev.tags.find((t: string[]) => t[0] === 'ms')?.[1]).toMatch(/^[1-9][0-9]{0,15}$/);
});

test('media loads only on click, auth-gated relays authenticate, and incoming DM PoW minimum filters wraps', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'desktop flow');
  const seed = buildSeed();
  await page.route('https://media.test/photo.jpg', (route) =>
    route.fulfill({ status: 200, contentType: 'image/png', body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64') }),
  );
  await page.route('https://media.test/audio.mp3', (route) => route.fulfill({ status: 404, body: 'not found' }));
  await installFakeRelay(page, seed.events, { authRelays: ['wss://relay.primal.net'] });
  await unlock(page, seed);
  const authEvents = await page.evaluate(() => (window as any).__heavenTest.authEvents());
  expect(authEvents.length).toBeGreaterThanOrEqual(1);
  const authed = authEvents.find((a: any) => a.relay === 'wss://relay.primal.net');
  expect(authed?.event.kind).toBe(22242);
  expect(authed.event.tags).toContainEqual(['relay', 'wss://relay.primal.net']);
  expect(authed.event.tags.some((t: string[]) => t[0] === 'challenge')).toBe(true);
  // Relay auth-required NOTICE during the NIP-42 round-trip must never surface as an error toast.
  await page.waitForTimeout(250);
  await expect(page.locator('#toast-root')).not.toContainText('auth-required');

  // Notes browser media stays hidden until clicked.
  await page.locator('.footer-nav .nav-btn[aria-label="Notes from every geohash"]').click();
  await expect(page.locator('.feed-scroll .msg').first()).toBeVisible({ timeout: 10_000 });
  const mediaRow = page.locator('.feed-scroll .msg', { hasText: 'Check out this image' });
  await expect(mediaRow).toBeVisible();
  expect(await mediaRow.locator('img, audio, video').count()).toBe(0);
  await expect(mediaRow.locator('.media-load-btn')).toHaveCount(2);
  await mediaRow.locator('.media-load-btn', { hasText: /load image/i }).click();
  const img = mediaRow.locator('img.media-img');
  await expect(img).toBeVisible();
  await expect(img).toHaveAttribute('referrerpolicy', 'no-referrer');
  await expect.poll(async () => img.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0), { timeout: 6000 }).toBe(true);
  await mediaRow.locator('.media-load-btn', { hasText: /load audio/i }).click();
  const audio = mediaRow.locator('audio.media-audio');
  await expect(audio).toBeVisible();
  expect(await audio.getAttribute('preload')).toBe('none');
  expect(await audio.evaluate((el: HTMLAudioElement) => el.autoplay)).toBe(false);
  await audio.evaluate((el: HTMLAudioElement) => el.load());
  await expect(mediaRow.locator('.media-error')).toContainText('Media could not be played', { timeout: 6000 });
  await expect(mediaRow.locator('.media-error a', { hasText: /open original/i })).toHaveAttribute('href', 'https://media.test/audio.mp3');

  // Incoming DM wrap minimum PoW filter: raise to 8 bits, then an unpowed wrap stays hidden while a mined wrap arrives.
  await openSettings(page, 'filters');
  await openFold(page, 'pow');
  await page.locator('#pow-bits').fill('12');
  await page.locator('#pow-public-min').fill('0');
  await page.locator('#pow-dm-min').fill('8');
  await page.locator('.pow-form').getByRole('button', { name: /save pow/i }).click();
  await expect(page.locator('.pow-form .form-msg')).toContainText('8 bits');
  await page.locator('.overlay-close').click();
  await pushEvent(page, makeDmWrap(seed.identities.bob, seed.identities.me.pk, 'unpowed DM should hide', { createdAt: Math.floor(Date.now() / 1000) + 10 }).wrap);
  await page.locator('.footer-nav .nav-btn[aria-label="Direct messages"]').click();
  await page.locator('.dm-item', { hasText: 'Bob' }).click();
  await expect(page.locator('.dm-thread-pane')).toContainText('Hey! This is Bob');
  await page.waitForTimeout(300);
  await expect(page.locator('.dm-thread-pane')).not.toContainText('unpowed DM should hide');
  // A DM wrap mined to the 8-bit incoming minimum is accepted and rendered.
  const minedWrap = makeDmWrap(seed.identities.bob, seed.identities.me.pk, 'mined DM passes the filter', {
    createdAt: Math.floor(Date.now() / 1000) + 12,
    powBits: 8,
  });
  expect(validatedDifficulty(minedWrap.wrap)).toBeGreaterThanOrEqual(8);
  await pushEvent(page, minedWrap.wrap);
  await expect(page.locator('.dm-thread-pane')).toContainText('mined DM passes the filter', { timeout: 10_000 });
  await expect(page.locator('.dm-thread-pane')).not.toContainText('unpowed DM should hide');
  // Lowering the DM minimum back to 0 restores normal delivery settings; the already loaded thread remains.
  await openSettings(page, 'filters');
  await openFold(page, 'pow');
  await page.locator('#pow-dm-min').fill('0');
  await page.locator('.pow-form').getByRole('button', { name: /save pow/i }).click();
  await expect(page.locator('.pow-form .form-msg')).toContainText('0 bits');
  await page.locator('.overlay-close').click();
  await expect(page.locator('.dm-thread-pane')).toContainText('Hey! This is Bob');
});

test('relay reconnect resubscribes the active Geohash chat and recovers missed messages', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'desktop flow');
  const seed = buildSeed();
  await installFakeRelay(page, seed.events);
  await unlock(page, seed);
  await joinChannel(page, 'u4pruy');
  await expect(page.locator('.chat-msg')).toHaveCount(3, { timeout: 10_000 });
  await expect(page.locator('.relay-pill')).toContainText(`${RELAY_COUNT}/${RELAY_COUNT} relays`);
  await page.evaluate(() => (window as any).__heavenTest.dropAll());
  const missed = makeEvent(seed.identities.bob, 20000, [['g', 'u4pruy'], ['n', 'bob']], 'Missed while the relays blinked.', Math.floor(Date.now() / 1000) + 5);
  await seedEvents(page, [missed]);
  await expect(page.locator('.chat-msg', { hasText: 'Missed while the relays blinked.' })).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('.relay-pill')).toContainText(`${RELAY_COUNT}/${RELAY_COUNT} relays`, { timeout: 15_000 });
  await expect(page.locator('.chat-msg')).toHaveCount(4);
});
