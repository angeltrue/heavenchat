import { test, expect } from '@playwright/test';
import { installFakeRelay, publishedEvents, pushEvent } from './fake-relay';
import { buildSeed, makeDmWrap } from './seed';
import { bootFresh, openFold, switchIdentity } from './helpers';

test('touch flow: random boot, paste key, geohash chat sheet and hug, DMs, full-screen settings', async ({ page }, testInfo) => {
  test.skip(!['mobile', 'mobile-small'].includes(testInfo.project.name), 'phone touch flow');
  const seed = buildSeed();
  await installFakeRelay(page, seed.events);
  await bootFresh(page);
  await expect(page.locator('.mini-name')).toHaveText(/^angel\d{4}#[0-9a-f]{4}$/);
  // Switch to the seeded test identity through Settings > account with touch input.
  await switchIdentity(page, seed.identities.me.nsec, 'Tester');
  await expect(page.locator('.home-feed-wrap')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);

  // Join through the footer Join control with touch input (Home has no join form).
  await expect(page.locator('#home-join-input')).toHaveCount(0);
  await page.locator('.footer-nav .nav-btn[aria-label="Join a geohash channel"]').tap();
  await expect(page.locator('.mode-chip')).toContainText('COMMAND');
  await page.keyboard.type('u4pruy');
  await page.keyboard.press('Enter');
  await expect(page.locator('.top-title')).toHaveText('#u4pruy');
  await expect(page.locator('.chat-msg')).toHaveCount(3, { timeout: 10_000 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
  const channelHeadH = (await page.locator('.topbar').boundingBox())!.height;
  const channelFootH = (await page.locator('.footer').boundingBox())!.height;
  // Footer mode button toggles solidly between NORMAL and INSERT on touch; the composer prompt is a static indicator.
  await page.locator('.mode-chip').tap();
  await expect(page.locator('.mode-chip')).toContainText('INSERT');
  await expect(page.locator('.composer-indicator')).toHaveText('>');
  await page.locator('.mode-chip').tap();
  await expect(page.locator('.mode-chip')).toContainText('NORMAL');
  await expect(page.locator('.composer-indicator')).toHaveText('>');
  // Tapping the composer line in NORMAL must not enter INSERT on touch either.
  await page.locator('#composer-input').tap();
  await expect(page.locator('.mode-chip')).toContainText('NORMAL');

  // Tap a geohash chat message → bottom sheet inside the viewport; reactions are supported.
  const bobMsg = page.locator('.chat-msg', { hasText: 'hello from the geohash room' }).first();
  await bobMsg.locator('.msg-text').tap();
  const sheet = page.locator('.msg-menu.sheet');
  await expect(sheet).toBeVisible();
  const vp = page.viewportSize()!;
  await page.waitForTimeout(260); // let the sheet-up animation settle
  const sheetBox = await sheet.boundingBox();
  expect(sheetBox).not.toBeNull();
  expect(sheetBox!.y + sheetBox!.height).toBeLessThanOrEqual(vp.height + 1);
  expect(sheetBox!.x).toBeGreaterThanOrEqual(0);
  await expect(sheet.locator('.quick-react')).toHaveCount(6);
  // Tap Hug; a reworded action line is sent as kind 20000.
  await sheet.locator('.menu-item', { hasText: /^Hug/ }).tap();
  await expect(page.locator('.chat-msg.action-line', { hasText: /syncs neural nets with bob#/ })).toBeVisible({ timeout: 10_000 });
  await expect.poll(async () => (await publishedEvents(page)).some((e: any) => e.kind === 20000 && e.content.startsWith('* 🫂 Tester syncs neural nets with bob#') && e.content.endsWith(' *')), { timeout: 10_000 }).toBe(true);

  // Footer nav → DMs; open Bob; thread takes over; send via tap; Bob replies live; back to list.
  await page.locator('.footer-nav .nav-btn[aria-label="Direct messages"]').tap();
  await expect(page.locator('.dm-item', { hasText: 'Bob' })).toBeVisible({ timeout: 10_000 });
  await page.locator('.dm-item', { hasText: 'Bob' }).tap();
  await expect(page.locator('.dms-layout.has-peer')).toBeVisible();
  await expect(page.locator('.dm-list-pane')).toBeHidden();
  await expect(page.locator('.dm-thread-pane')).toContainText('Hey! This is Bob');
  await expect(page.locator('#toast-root .toast')).toHaveCount(0);
  await page.locator('#composer-input').tap();
  await expect(page.locator('.mode-chip')).toContainText('NORMAL');
  await page.locator('.mode-chip').tap();
  await expect(page.locator('.mode-chip')).toContainText('INSERT');
  await page.locator('#composer-input').fill('Touch message from the phone');
  await page.locator('.composer-send').tap();
  await expect(page.locator('#toast-root .toast')).toHaveCount(0);
  const own = page.locator('.dm-thread-pane .msg.own', { hasText: 'Touch message from the phone' });
  await expect(own).toBeVisible();
  await expect(own.locator('.dm-status')).toBeHidden({ timeout: 10_000 });
  const reply = makeDmWrap(seed.identities.bob, seed.identities.me.pk, 'Live reply to the phone.');
  await pushEvent(page, reply.wrap);
  await expect(page.locator('.dm-thread-pane')).toContainText('Live reply to the phone.', { timeout: 10_000 });
  await page.waitForTimeout(160);
  await page.screenshot({ path: `test-results/screens/${testInfo.project.name}-dms.png` });
  await page.locator('.dm-back').tap();
  await expect(page.locator('.dm-list-pane')).toBeVisible();
  await expect(page.locator('.dm-thread-pane')).toBeHidden();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);

  expect((await page.locator('.footer').boundingBox())!.height).toBe(channelFootH);
  // Settings opens full-screen with renamed tabs; primary touch targets ≥44.
  await page.locator('.footer-nav .nav-btn[aria-label="Settings"]').tap();
  const settings = page.locator('.settings-panel');
  await expect(settings).toBeVisible();
  await expect(settings.locator('.settings-tab')).toHaveText(['account', 'filters', 'appearance']);
  expect((await page.locator('.overlay-head').boundingBox())!.height).toBe(channelHeadH);
  const box = await settings.boundingBox();
  expect(box).not.toBeNull();
  expect(box!.width).toBeGreaterThanOrEqual(vp.width - 1);
  expect(box!.height).toBeGreaterThanOrEqual(vp.height - 1);
  const closeBox = await page.locator('.overlay-close').boundingBox();
  expect(closeBox!.width).toBeGreaterThanOrEqual(44);
  expect(closeBox!.height).toBeGreaterThanOrEqual(44);
  await settings.locator('.settings-tab', { hasText: 'filters' }).tap();
  await openFold(page, 'pow');
  await expect(page.locator('#pow-bits')).toHaveValue('12');
  await expect(page.locator('#pow-public-min')).toHaveValue('0');
  await expect(page.locator('#pow-dm-min')).toHaveValue('0');
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
  await page.waitForTimeout(180);
  await page.screenshot({ path: `test-results/screens/${testInfo.project.name}-settings.png` });
  await page.locator('.overlay-close').tap();
  await expect(settings).toHaveCount(0);
});
