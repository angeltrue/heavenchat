import { test, expect } from '@playwright/test';
import { installFakeRelay, publishedEvents, pushEvent } from './fake-relay';
import { buildSeed, makeDmWrap, makeEvent } from './seed';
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
  // Touch devices have no hover: every :hover rule must be gated, and tap highlights stay transparent.
  expect(await page.evaluate(() => matchMedia('(hover: hover)').matches)).toBe(false);
  const ungatedHover = await page.evaluate(() => {
    const found: string[] = [];
    const walk = (rules: CSSRuleList, hoverGated: boolean) => {
      for (const rule of Array.from(rules)) {
        if (rule instanceof CSSMediaRule) walk(rule.cssRules, hoverGated || /hover:\s*hover/.test(rule.conditionText));
        else if (rule instanceof CSSStyleRule && /:hover/.test(rule.selectorText) && !hoverGated) found.push(rule.selectorText);
      }
    };
    for (const sheet of Array.from(document.styleSheets)) {
      if (sheet.cssRules) walk(sheet.cssRules, false);
    }
    return found;
  });
  expect(ungatedHover).toEqual([]);
  expect(await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('-webkit-tap-highlight-color'))).toBe('rgba(0, 0, 0, 0)');
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
  // On phones the relay pill is hidden (its label does not fit), so the mode switcher spans the full status row.
  const mobileStatus = await page.evaluate(() => {
    const chip = document.querySelector<HTMLElement>('.mode-chip')!.getBoundingClientRect();
    const bar = document.querySelector<HTMLElement>('.status-bar')!.getBoundingClientRect();
    const relay = document.querySelector<HTMLElement>('.relay-pill')!;
    return { chipLeft: chip.left, chipRight: chip.right, barLeft: bar.left, barRight: bar.right, relayDisplay: getComputedStyle(relay).display };
  });
  expect(mobileStatus.relayDisplay).toBe('none');
  expect(Math.abs(mobileStatus.chipLeft - mobileStatus.barLeft)).toBeLessThanOrEqual(1);
  expect(Math.abs(mobileStatus.chipRight - mobileStatus.barRight)).toBeLessThanOrEqual(1);
  // Home rows have no ... trigger, so they keep compact padding instead of a 44px right gutter.
  expect(await page.locator('.home-msg').first().evaluate((el) => parseFloat(getComputedStyle(el).paddingRight))).toBeLessThanOrEqual(20);
  const homeLineMetrics = await page.locator('.home-msg').first().evaluate((el) => {
    const cs = getComputedStyle(el);
    const badge = el.querySelector('.origin-badge')!.getBoundingClientRect();
    const nick = el.querySelector('.nick')!.getBoundingClientRect();
    return { pt: cs.paddingTop, pb: cs.paddingBottom, fs: cs.fontSize, lh: cs.lineHeight, badgeH: badge.height, nickH: nick.height };
  });
  expect(Math.abs(homeLineMetrics.badgeH - homeLineMetrics.nickH)).toBeLessThanOrEqual(1);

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

  // Touch enters COMMAND through the [ : ] control and focuses the text input (opening the mobile keyboard).
  const cmdButton = page.locator('.composer-command');
  await expect(cmdButton).toBeVisible();
  const cmdBox = await cmdButton.boundingBox();
  expect(cmdBox).not.toBeNull();
  expect(Math.min(cmdBox!.width, cmdBox!.height)).toBeGreaterThanOrEqual(43.5);
  await cmdButton.tap();
  await expect(page.locator('.mode-chip')).toContainText('COMMAND');
  await expect(page.locator('.composer-indicator')).toHaveText(':');
  await expect(page.locator('#composer-input')).toBeFocused();
  await expect(page.locator('#composer-input')).toHaveAttribute('aria-label', 'Command line');
  await page.locator('#composer-input').fill(':help');
  await page.locator('#composer-input').press('Enter');
  const helpMobile = page.locator('.help-panel');
  await expect(helpMobile).toBeVisible({ timeout: 10_000 });
  const helpLogoMetrics = await helpMobile.locator('.help-logo').evaluate((el) => {
    const r = el.getBoundingClientRect();
    return {
      tag: el.tagName.toLowerCase(),
      label: el.getAttribute('aria-label'),
      width: r.width,
      height: r.height,
      overflow: el.scrollWidth - el.clientWidth,
    };
  });
  expect(helpLogoMetrics.tag).toBe('svg');
  expect(helpLogoMetrics.label).toBe('heaven');
  expect(helpLogoMetrics.width).toBeGreaterThan(150);
  expect(helpLogoMetrics.height).toBeGreaterThan(20);
  expect(helpLogoMetrics.overflow).toBeLessThanOrEqual(1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
  expect(await page.evaluate(() => getComputedStyle(document.body, '::after').display)).toBe('none');
  await helpMobile.locator('.overlay-close').tap();
  await expect(helpMobile).toHaveCount(0);
  await expect(page.locator('.mode-chip')).toContainText('NORMAL');
  await expect(cmdButton).not.toHaveClass(/is-active/);
  expect(await cmdButton.evaluate((el) => getComputedStyle(el).backgroundColor)).toBe('rgba(0, 0, 0, 0)');
  // Erasing ':' / emptying the command line returns to NORMAL and clears the [ : ] active state too.
  await cmdButton.tap();
  await expect(page.locator('.mode-chip')).toContainText('COMMAND');
  await page.locator('#composer-input').fill(':');
  await page.locator('#composer-input').press('Backspace');
  await expect(page.locator('.mode-chip')).toContainText('COMMAND');
  await expect(cmdButton).toHaveClass(/is-active/);
  await page.locator('#composer-input').press('Backspace');
  await expect(page.locator('.mode-chip')).toContainText('NORMAL');
  await expect(cmdButton).not.toHaveClass(/is-active/);
  expect(await cmdButton.evaluate((el) => ({ bg: getComputedStyle(el).backgroundColor, color: getComputedStyle(el).color }))).toMatchObject({ bg: 'rgba(0, 0, 0, 0)' });
  // No mode-description line above the composer on any screen size.
  await expect(page.locator('.composer-hint')).toHaveCount(0);
  // Home and channel rows share the same vertical line metrics.
  const chatLineMetrics = await page.locator('.chat-msg').first().evaluate((el) => {
    const cs = getComputedStyle(el);
    const nick = el.querySelector('.nick')!.getBoundingClientRect();
    return { pt: cs.paddingTop, pb: cs.paddingBottom, fs: cs.fontSize, lh: cs.lineHeight, nickH: nick.height };
  });
  expect({ pt: chatLineMetrics.pt, pb: chatLineMetrics.pb, fs: chatLineMetrics.fs, lh: chatLineMetrics.lh }).toEqual({ pt: homeLineMetrics.pt, pb: homeLineMetrics.pb, fs: homeLineMetrics.fs, lh: homeLineMetrics.lh });
  expect(Math.abs(chatLineMetrics.nickH - homeLineMetrics.nickH)).toBeLessThanOrEqual(1);
  // The message menu trigger stays on the text line at the row's right edge (touch target still 44px).
  const firstChatMore = page.locator('.chat-msg .msg-more').first();
  const moreBox = await firstChatMore.boundingBox();
  expect(moreBox).not.toBeNull();
  expect(moreBox!.width).toBeGreaterThanOrEqual(43.5);
  expect(moreBox!.height).toBeGreaterThanOrEqual(43.5);
  const firstFlowBox = (await page.locator('.chat-msg .msg-flow').first().boundingBox())!;
  const firstRowBox = (await page.locator('.chat-msg').first().boundingBox())!;
  const moreCenterY = moreBox!.y + moreBox!.height / 2;
  expect(Math.abs(moreCenterY - (firstFlowBox.y + 10))).toBeLessThanOrEqual(4);
  expect(Math.abs(firstRowBox.x + firstRowBox.width - (moreBox!.x + moreBox!.width))).toBeLessThanOrEqual(3);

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
  const sheetRowHeights = await sheet.locator('.menu-item').evaluateAll((els) => els.map((el) => Math.round(el.getBoundingClientRect().height * 10) / 10));
  expect(sheetRowHeights.length).toBeGreaterThanOrEqual(6);
  expect(Math.max(...sheetRowHeights) - Math.min(...sheetRowHeights)).toBeLessThanOrEqual(1);
  // Tap Hug; a reworded action line is sent as kind 20000.
  await sheet.locator('.menu-item', { hasText: /^Hug/ }).tap();
  await expect(page.locator('.chat-msg.action-line', { hasText: /syncs neural nets with bob#/ })).toBeVisible({ timeout: 10_000 });
  await expect.poll(async () => (await publishedEvents(page)).some((e: any) => e.kind === 20000 && e.content.startsWith('* 🫂 Tester syncs neural nets with bob#') && e.content.endsWith(' *')), { timeout: 10_000 }).toBe(true);

  // When the mobile viewport shrinks (virtual keyboard), a bottom-pinned chat stays pinned to the latest row.
  const nowBulk = Math.floor(Date.now() / 1000);
  const bulk = Array.from({ length: 28 }, (_, i) =>
    makeEvent(seed.identities.carol, 20000, [['g', 'u4pruy'], ['n', 'carol']], `keyboard filler ${i}`, nowBulk + i + 2),
  );
  await page.evaluate((evs) => {
    const t = (window as any).__heavenTest;
    for (const ev of evs) t.push(ev);
  }, bulk);
  const fillerLast = page.locator('.chat-msg', { hasText: 'keyboard filler 27' });
  await expect(fillerLast).toBeVisible({ timeout: 10_000 });
  const chatScroll = page.locator('.chat-wrap .feed-scroll');
  await expect.poll(async () => chatScroll.evaluate((el) => Math.round(el.scrollHeight - el.clientHeight - el.scrollTop))).toBeLessThanOrEqual(4);
  expect(await chatScroll.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeGreaterThan(100);
  const vpBefore = page.viewportSize()!;
  await page.setViewportSize({ width: vpBefore.width, height: Math.max(320, vpBefore.height - 300) });
  await page.evaluate(() => window.dispatchEvent(new Event('resize')));
  await expect.poll(async () => chatScroll.evaluate((el) => Math.round(el.scrollHeight - el.clientHeight - el.scrollTop))).toBeLessThanOrEqual(4);
  await page.setViewportSize(vpBefore);
  await page.evaluate(() => window.dispatchEvent(new Event('resize')));
  await expect.poll(async () => chatScroll.evaluate((el) => Math.round(el.scrollHeight - el.clientHeight - el.scrollTop))).toBeLessThanOrEqual(4);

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
  // Draft survives keyboard dismissal (blur -> NORMAL); tapping send must send it instead of re-opening INSERT.
  await page.locator('.mode-chip').tap();
  await expect(page.locator('.mode-chip')).toContainText('INSERT');
  await page.locator('#composer-input').fill('Touch message from the phone');
  await page.locator('.top-title').tap();
  await expect(page.locator('.mode-chip')).toContainText('NORMAL');
  await expect(page.locator('#composer-input')).toHaveValue('Touch message from the phone');
  await page.locator('.composer-send').tap();
  await expect(page.locator('.mode-chip')).toContainText('NORMAL');
  await expect(page.locator('#toast-root .toast')).toHaveCount(0);
  const own = page.locator('.dm-thread-pane .msg.own', { hasText: 'Touch message from the phone' });
  await expect(own).toBeVisible();
  await expect(own.locator('.dm-status')).toBeHidden({ timeout: 10_000 });
  await expect(page.locator('#composer-input')).toHaveValue('');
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
  await expect(settings.locator('.settings-tab')).toHaveText(['account', 'filters', 'appearance', 'privacy']);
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
  // Privacy > Hide timestamps hides times/day separators and persists locally.
  await settings.locator('.settings-tab', { hasText: 'privacy' }).tap();
  const hideTs = settings.locator('#hide-timestamps');
  await expect(hideTs).toBeVisible();
  await expect(settings.locator('#hide-filtered')).toBeVisible();
  const privacyLayout = await settings.evaluate((root) => {
    return Array.from(root.querySelectorAll<HTMLElement>('.privacy-section .setting-toggle')).map((toggle) => {
      const title = toggle.querySelector<HTMLElement>('.check-title')!.getBoundingClientRect();
      const checkbox = toggle.querySelector<HTMLElement>('input[type="checkbox"]')!.getBoundingClientRect();
      return {
        rowHeight: toggle.getBoundingClientRect().height,
        checkboxHeight: checkbox.height,
        centerDelta: Math.abs(checkbox.top + checkbox.height / 2 - (title.top + title.height / 2)),
      };
    });
  });
  expect(privacyLayout).toHaveLength(2);
  for (const row of privacyLayout) {
    expect(row.rowHeight).toBeGreaterThanOrEqual(43.5);
    expect(row.checkboxHeight).toBeGreaterThanOrEqual(43.5);
    expect(row.centerDelta).toBeLessThanOrEqual(1.5);
  }
  await hideTs.check();
  await expect(page.locator('body')).toHaveClass(/hide-timestamps/);
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('heaven:settings:v1') || '{}').hideTimestamps)).toBe(true);
  await expect(page.locator('.dm-item .dm-item-time').first()).toBeHidden();
  await hideTs.uncheck();
  await expect(page.locator('.dm-item .dm-item-time').first()).toBeVisible();
  // Appearance rows are centered in their 44px touch rows and setting labels align with theme labels.
  await settings.locator('.settings-tab', { hasText: 'appearance' }).tap();
  const appearanceLayout = await settings.evaluate((root) => {
    const option = root.querySelector('.theme-option')!;
    const themeName = option.querySelector('.theme-name')!.getBoundingClientRect();
    const toggle = root.querySelector('.setting-toggle')!;
    const checkTitle = toggle.querySelector('.check-title')!.getBoundingClientRect();
    const checkbox = toggle.querySelector<HTMLElement>('input[type="checkbox"]')!.getBoundingClientRect();
    return {
      alignItems: getComputedStyle(option).alignItems,
      rowHeight: option.getBoundingClientRect().height,
      labelDelta: Math.abs(themeName.left - checkTitle.left),
      toggleHeight: toggle.getBoundingClientRect().height,
      checkboxHeight: checkbox.height,
      checkboxCenterDelta: Math.abs(checkbox.top + checkbox.height / 2 - (checkTitle.top + checkTitle.height / 2)),
    };
  });
  expect(appearanceLayout.alignItems).toBe('center');
  expect(appearanceLayout.rowHeight).toBeGreaterThanOrEqual(43.5);
  expect(appearanceLayout.labelDelta).toBeLessThanOrEqual(2.5);
  expect(appearanceLayout.toggleHeight).toBeGreaterThanOrEqual(43.5);
  expect(appearanceLayout.checkboxHeight).toBeGreaterThanOrEqual(43.5);
  expect(appearanceLayout.checkboxCenterDelta).toBeLessThanOrEqual(1.5);
  await settings.locator('.settings-tab', { hasText: 'filters' }).tap();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
  await page.waitForTimeout(180);
  await page.screenshot({ path: `test-results/screens/${testInfo.project.name}-settings.png` });
  await page.locator('.overlay-close').tap();
  await expect(settings).toHaveCount(0);
});
