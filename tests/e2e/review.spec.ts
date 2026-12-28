import { test, expect, type Page } from '@playwright/test';
import { DEFAULT_RELAYS } from '../../src/config';
import { buildSeed, makeDmWrap } from './seed';
import { installFakeRelay, pushEvent, setOffline } from './fake-relay';
import { bootFresh, dismissToast, enterInsert, joinChannel, openFold, openSettings, switchIdentity } from './helpers';

const RELAY_COUNT = DEFAULT_RELAYS.length;

function compact(page: Page): boolean {
  return (page.viewportSize()?.width ?? 1200) <= 900;
}

test('review states: random identity, Account settings, Help focus trap, offline recovery and monochrome appearance schemes', async ({ page }, testInfo) => {
  const seed = buildSeed();
  await installFakeRelay(page, seed.events);
  await bootFresh(page);
  await expect(page.locator('.mini-name')).toHaveText(/^angel\d{4}#[0-9a-f]{4}$/);
  const firstBase = (await page.locator('.mini-name').innerText()).split('#')[0]!;

  // Account settings: generated random key can be revealed, then hidden.
  await openSettings(page, 'account');
  await expect(page.locator('.id-name')).toHaveText(new RegExp(`^@${firstBase}#[0-9a-f]{4}$`));
  await expect(page.locator('#set-username')).toHaveValue(firstBase);
  await page.waitForTimeout(120);
  await page.screenshot({ path: `test-results/screens/${testInfo.project.name}-identity.png` });
  await openFold(page, 'keys');
  await page.getByRole('button', { name: /reveal secret key/i }).click();
  await expect(page.locator('.key-code')).toHaveText(/^nsec1[0-9a-z]+$/);
  await expect(page.locator('.key-warning')).toContainText('cannot recover');
  await page.getByRole('button', { name: /^hide$/i }).click();
  await expect(page.locator('.key-code')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(page.locator('.settings-panel')).toHaveCount(0);

  // Help dialog: labelled modal, focus moves inside, Tab is trapped, Escape restores the trigger.
  const helpTrigger = page.locator('.footer-nav .nav-btn[aria-label="Help"]');
  await helpTrigger.click();
  const help = page.locator('.help-panel');
  await expect(help).toBeVisible();
  await expect(help).toHaveAttribute('aria-modal', 'true');
  const helpLogo = await help.locator('.help-logo').evaluate((el) => {
    const r = el.getBoundingClientRect();
    return {
      tag: el.tagName.toLowerCase(),
      label: el.getAttribute('aria-label'),
      overflow: el.scrollWidth - el.clientWidth,
      width: r.width,
      height: r.height,
    };
  });
  expect(helpLogo.tag).toBe('svg');
  expect(helpLogo.label).toBe('heaven');
  expect(helpLogo.overflow).toBeLessThanOrEqual(1);
  expect(helpLogo.width).toBeGreaterThan(150);
  expect(helpLogo.height).toBeGreaterThan(20);
  expect(await page.evaluate(() => getComputedStyle(document.body, '::after').display)).toBe('none');
  expect(await page.evaluate(() => !!document.activeElement?.closest('.overlay-panel'))).toBe(true);
  for (let i = 0; i < 10; i++) {
    await page.keyboard.press('Tab');
    expect(await page.evaluate(() => !!document.activeElement?.closest('.overlay-panel'))).toBe(true);
  }
  await page.waitForTimeout(160);
  await page.screenshot({ path: `test-results/screens/${testInfo.project.name}-help.png` });
  await page.keyboard.press('Escape');
  await expect(help).toHaveCount(0);
  await expect(helpTrigger).toBeFocused();

  // Offline state: relay pill, persistent banner and manual retry; reconnecting restores subscriptions.
  const pill = page.locator('.relay-pill');
  const banner = page.locator('.conn-banner');
  await setOffline(page, true);
  await expect(pill).toHaveAttribute('aria-label', new RegExp(`offline.*0/${RELAY_COUNT}`), { timeout: 8000 });
  await expect(banner).toBeVisible();
  await expect(banner).toContainText('Relays unreachable');
  await page.waitForTimeout(160);
  await page.screenshot({ path: `test-results/screens/${testInfo.project.name}-offline.png` });
  await banner.getByRole('button', { name: /retry now/i }).click();
  await expect(banner).toBeVisible({ timeout: 6000 });
  await setOffline(page, false);
  // Once the network is back, either an automatic retry already reconnected or the banner's button does it.
  if (await banner.count()) await banner.getByRole('button', { name: /retry now/i }).click({ timeout: 1500 }).catch(() => undefined);
  await expect(pill).toHaveAttribute('aria-label', new RegExp(`${RELAY_COUNT}/${RELAY_COUNT} relays`), { timeout: 8000 });
  await expect(banner).toHaveCount(0);
  await expect(page.locator('.home-feed-wrap')).toBeVisible();

  // Appearance: seven renamed monochrome schemes, each 24 distinct shades, persisted with the effects toggle.
  await openSettings(page, 'appearance');
  await expect(page.locator('.theme-option')).toHaveCount(7);
  await expect(page.locator('.theme-option .theme-name')).toHaveText(['Aperture', 'Coldwave', 'Blade Runner', 'Matrix', 'Burning Chrome', 'Vyperpunk', 'Cyberpunk 2077']);
  const before = await page.evaluate(() => getComputedStyle(document.body).getPropertyValue('--c1').trim());
  await page.locator('.theme-option', { hasText: 'Matrix' }).click();
  await expect(page.locator('body')).toHaveAttribute('data-theme', 'matrix');
  const shades = await page.evaluate(() => {
    const cs = getComputedStyle(document.body);
    return Array.from({ length: 24 }, (_, i) => cs.getPropertyValue(`--c${i}`).trim()).filter(Boolean);
  });
  expect(shades).toHaveLength(24);
  expect(new Set(shades).size).toBe(24);
  expect(await page.evaluate(() => getComputedStyle(document.body).getPropertyValue('--c1').trim())).not.toBe(before);
  await page.waitForTimeout(120);
  await page.screenshot({ path: `test-results/screens/${testInfo.project.name}-visual.png` });
  // Effects toggle persists and only removes the scanline/glow layer.
  await page.locator('#visual-effects').uncheck();
  await expect(page.locator('body')).toHaveClass(/crt-off/);
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('heaven:settings:v1') || '{}').effects)).toBe(false);
  await page.locator('#visual-effects').check();
  await expect(page.locator('body')).not.toHaveClass(/crt-off/);
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('heaven:settings:v1') || '{}').effects)).toBe(true);
  // Switch back to the default Aperture amber scheme so later screenshots stay amber.
  await page.locator('.theme-option', { hasText: 'Aperture' }).click();
  await expect(page.locator('body')).toHaveAttribute('data-theme', 'neuromancer');
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('heaven:settings:v1') || '{}').theme)).toBe('neuromancer');
  await page.keyboard.press('Escape');
  await dismissToast(page);
});

test('review states: encrypted DM thread with live reply, reaction and action emote', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name === 'landscape', 'screenshot pass only');
  const seed = buildSeed();
  await installFakeRelay(page, seed.events);
  await bootFresh(page);
  await switchIdentity(page, seed.identities.me.nsec, 'Tester');
  await expect(page.locator('.home-feed-wrap')).toBeVisible();
  const isCompact = compact(page);
  await page.locator('.footer-nav .nav-btn[aria-label="Direct messages"]').click();
  const bobItem = page.locator('.dm-item', { hasText: 'Bob' });
  await expect(bobItem).toBeVisible({ timeout: 10_000 });
  await expect(bobItem.locator('.dm-item-name')).toHaveText(new RegExp(`^Bob#${seed.identities.bob.pk.slice(-4)}$`));
  await bobItem.click();
  const thread = page.locator('.dm-thread-pane');
  await expect(thread).toContainText('Hey! This is Bob', { timeout: 10_000 });
  await expect(page.locator('#toast-root .toast')).toHaveCount(0);
  if (isCompact) {
    await expect(page.locator('.dm-list-pane')).toBeHidden();
    await expect(page.locator('.dm-back')).toBeVisible();
  }

  const send = async (text: string) => {
    await enterInsert(page);
    await page.locator('#composer-input').fill(text);
    if (isCompact) await page.locator('.composer-send').click();
    else await page.locator('#composer-input').press('Enter');
  };

  // :hug resolves to the peer in a 1:1 conversation (commands only via ':' command line).
  await page.locator('.top-title').click();
  await page.keyboard.press(':');
  await page.keyboard.type('hug');
  await page.keyboard.press('Enter');
  await expect(page.locator('.dm-thread-pane .msg.action-line', { hasText: 'syncs neural nets with you' })).toBeVisible({ timeout: 10_000 });

  await send('Reply from the review pass.');
  const own = page.locator('.dm-thread-pane .msg.own', { hasText: 'Reply from the review pass.' });
  await expect(own).toBeVisible();
  await expect(own.locator('.dm-status')).toBeHidden({ timeout: 10_000 });

  const base = Math.floor(Date.now() / 1000);
  const reply = makeDmWrap(seed.identities.bob, seed.identities.me.pk, 'Loud and clear - encrypted back.', { createdAt: base + 5 });
  await pushEvent(page, reply.wrap);
  const bobRow = page.locator('.dm-thread-pane .msg', { hasText: 'Loud and clear' });
  await expect(bobRow).toBeVisible({ timeout: 10_000 });
  const reaction = makeDmWrap(seed.identities.bob, seed.identities.me.pk, '🔥', {
    kind: 7,
    tags: [['e', reply.rumor.id], ['p', seed.identities.me.pk], ['k', '14']],
    createdAt: base + 6,
  });
  await pushEvent(page, reaction.wrap);
  await expect(bobRow.locator('.reaction-chip', { hasText: '🔥' })).toBeVisible({ timeout: 10_000 });

  await page.waitForTimeout(200);
  await page.screenshot({ path: `test-results/screens/${testInfo.project.name}-dms.png` });
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
});

test('phone audit: every visible control has an accessible name and primary controls are ≥44px', async ({ page }, testInfo) => {
  test.skip(!['mobile', 'mobile-small'].includes(testInfo.project.name), 'phone layout audit');
  const seed = buildSeed();
  await installFakeRelay(page, seed.events);
  await bootFresh(page);
  await expect(page.locator('.home-feed-wrap')).toBeVisible();
  await expect(page.locator('.home-msg').first()).toBeVisible({ timeout: 10_000 });

  const audit = async (label: string) => {
    const result = await page.evaluate(() => {
      const inlineExceptions = new Set(['mention', 'msg-link', 'media-caption-link', 'origin-badge', 'nick', 'reaction-chip']);
      const unnamed: string[] = [];
      const undersized: string[] = [];
      const vw = document.documentElement.clientWidth;
      const nodes = Array.from(document.querySelectorAll<HTMLElement>('button, a[href], input, select, textarea, [role="button"], [role="tab"], [role="menuitem"], [role="radio"], [role="option"]'));
      for (const el of nodes) {
        const cs = getComputedStyle(el);
        const r = el.getBoundingClientRect();
        if (cs.display === 'none' || cs.visibility === 'hidden' || r.width === 0 || r.height === 0) continue;
        if (r.bottom < 0 || r.top > window.innerHeight) continue;
        if (cs.opacity === '0') continue;
        const labelledBy = el.getAttribute('aria-labelledby');
        const labels = (el as HTMLInputElement).labels ? Array.from((el as HTMLInputElement).labels!).map((l) => l.textContent ?? '').join(' ') : '';
        const name = (
          el.getAttribute('aria-label') ||
          (labelledBy ? labelledBy.split(/\s+/).map((id) => document.getElementById(id)?.textContent ?? '').join(' ') : '') ||
          labels ||
          el.getAttribute('title') ||
          (el as HTMLInputElement).placeholder ||
          el.innerText ||
          el.textContent ||
          ''
        ).trim();
        if (!name) unnamed.push(`${el.tagName.toLowerCase()}.${el.className || '(no class)'}`);
        const isInline = Array.from(inlineExceptions).some((c) => el.classList.contains(c));
        const isLink = el.tagName === 'A';
        if (!isInline && !isLink && r.width < vw && (r.width < 43.5 || r.height < 43.5)) {
          undersized.push(`${el.tagName.toLowerCase()}.${el.className.split(' ').join('.')} ${Math.round(r.width)}×${Math.round(r.height)}`);
        }
      }
      return { unnamed, undersized };
    });
    expect(result.unnamed, `${label}: controls without accessible names`).toEqual([]);
    expect(result.undersized, `${label}: primary controls under 44px`).toEqual([]);
    return result;
  };

  await audit('home feed');

  // Join a geohash channel via the footer Join control and audit chat + bottom sheet.
  await joinChannel(page, 'u4pruy');
  await expect(page.locator('.chat-msg')).toHaveCount(3, { timeout: 10_000 });
  await audit('channel chat');
  const bobMsg = page.locator('.chat-msg', { hasText: 'hello from the geohash room' }).first();
  await bobMsg.locator('.msg-more').tap();
  const sheet = page.locator('.msg-menu.sheet');
  await expect(sheet).toBeVisible();
  await page.waitForTimeout(200);
  await audit('chat sheet');
  const sheetBox = await sheet.boundingBox();
  const vp = page.viewportSize()!;
  expect(sheetBox!.y + sheetBox!.height).toBeLessThanOrEqual(vp.height + 1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
  await page.keyboard.press('Escape');
  await expect(sheet).toHaveCount(0);

  // Home now lists the persisted channel messages; audit the all-messages feed.
  await page.locator('.footer-nav .nav-btn[aria-label="Home"]').tap();
  await expect(page.locator('.home-msg').first()).toBeVisible();
  await audit('home feed');

  // Notes browser + notes action sheet (has quick reactions).
  await page.locator('.footer-nav .nav-btn[aria-label="Notes from every geohash"]').tap();
  await expect(page.locator('.feed-scroll .msg').first()).toBeVisible({ timeout: 10_000 });
  await audit('notes browser');
  await page.locator('.feed-scroll .msg', { hasText: 'Check out this image' }).first().locator('.msg-more').tap();
  await expect(page.locator('.msg-menu.sheet')).toBeVisible();
  await page.waitForTimeout(200);
  await audit('notes sheet');
  await page.keyboard.press('Escape');
  await expect(page.locator('.msg-menu')).toHaveCount(0);

  // Settings tabs: account / filters / appearance.
  await page.locator('.footer-nav .nav-btn[aria-label="Settings"]').tap();
  await expect(page.locator('.settings-panel')).toBeVisible();
  await page.waitForTimeout(160);
  await audit('settings account');
  await page.locator('.settings-tab', { hasText: 'filters' }).tap();
  await audit('settings filters');
  await page.locator('.settings-tab', { hasText: 'appearance' }).tap();
  await audit('settings appearance');
  await page.locator('.settings-tab', { hasText: 'privacy' }).tap();
  await audit('settings privacy');
  await page.locator('.overlay-close').tap();
  await expect(page.locator('.settings-panel')).toHaveCount(0);
});
