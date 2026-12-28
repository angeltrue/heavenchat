import { test, expect } from '@playwright/test';
import { generateSecretKey } from 'nostr-tools/pure';
import * as nip19 from 'nostr-tools/nip19';
import { DEFAULT_RELAYS } from '../../src/config';
import { buildSeed } from './seed';
import { installFakeRelay, publishedEvents } from './fake-relay';
import { bootFresh, dismissToast, openFold, openMessageMenu, openSettings } from './helpers';

test('boot: random angel identity, Account settings with consolidated username, keys and signers', async ({ page }, testInfo) => {
  await installFakeRelay(page, []);
  await bootFresh(page);
  await expect(page.locator('.mini-name')).toHaveText(/^angel\d{4}#[0-9a-f]{4}$/);
  const firstHandle = await page.locator('.mini-name').innerText();
  const firstBase = firstHandle.split('#')[0]!;
  await expect(page.locator('.mini-sub')).toContainText('random key');
  await expect(page.locator('.top-title')).toHaveText('Home');
  // Geohash chat hub, minimal header, 6 footer nav items, no sidebar.
  await expect(page.locator('.sidebar')).toHaveCount(0);
  await expect(page.locator('.bottom-nav')).toHaveCount(0);
  await expect(page.locator('.home-feed-wrap')).toBeVisible();
  await expect(page.locator('#home-join-input')).toHaveCount(0);
  await expect(page.locator('.home-join-form')).toHaveCount(0);
  await expect(page.locator('.home-feed-wrap .empty-state')).toHaveCount(0);
  await expect(page.locator('.topbar .logo-btn')).toBeVisible();
  await expect(page.locator('.footer-nav .nav-btn')).toHaveCount(6);
  await expect(page.locator('.relay-pill')).toContainText(`${DEFAULT_RELAYS.length}/${DEFAULT_RELAYS.length} relays`, { timeout: 10_000 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);

  await openSettings(page, 'account');
  await expect(page.locator('.settings-tab')).toHaveText(['account', 'filters', 'appearance', 'privacy']);
  await expect(page.locator('.id-name')).toHaveText(`@${firstHandle}`);
  await expect(page.locator('.identity-card')).toContainText('random key · memory only');
  await expect(page.locator('.identity-card')).toContainText(/npub1/);
  await expect(page.locator('#set-username')).toHaveValue(firstBase);
  await page.waitForTimeout(120);
  await page.screenshot({ path: `test-results/screens/${testInfo.project.name}-account.png` });

  // Consolidated username publishes both kind-0 name and display_name and updates the header suffix form.
  await page.locator('#set-username').fill('alice');
  await page.locator('.username-form').getByRole('button', { name: /save username/i }).click();
  await expect(page.locator('.username-form .form-msg')).toContainText('Username saved.');
  await expect(page.locator('.mini-name')).toHaveText(/^alice#[0-9a-f]{4}$/);
  await expect(page.locator('.id-name')).toHaveText(/^@alice#[0-9a-f]{4}$/);
  await expect.poll(async () => {
    const pub = await publishedEvents(page);
    return pub.some((e: any) => e.kind === 0 && (() => { try { const c = JSON.parse(e.content); return c.name === 'alice' && c.display_name === 'alice'; } catch { return false; } })());
  }, { timeout: 10_000 }).toBe(true);
  await dismissToast(page);

  // Keys and backup live in a collapsed fold; secret key reveals and hides on demand.
  await openFold(page, 'keys');
  await page.getByRole('button', { name: /reveal secret key/i }).click();
  await expect(page.locator('.key-code')).toHaveText(/^nsec1[0-9a-z]+$/);
  await expect(page.locator('.key-warning')).toContainText('cannot recover');
  await page.getByRole('button', { name: /^hide$/i }).click();
  await expect(page.locator('.key-code')).toHaveCount(0);

  // Invalid pasted key: inline error, input never echoed.
  await page.locator('#identity-key-input').fill('not-a-real-key');
  await page.getByRole('button', { name: /use this key/i }).click();
  await expect(page.locator('.identity-form .form-error')).toContainText('Invalid key');
  await expect(page.locator('.identity-form')).not.toContainText('not-a-real-key');

  // Remote signer validation, request flow and cancel.
  await openFold(page, 'remote');
  await page.locator('#bunker-token').fill('https://not-a-bunker');
  await page.getByRole('button', { name: /connect remote signer/i }).click();
  await expect(page.locator('.identity-form .form-error')).toContainText('bunker://');
  await page.getByRole('button', { name: /^connection request$/i }).click();
  await page.getByRole('button', { name: /create request/i }).click();
  await expect(page.locator('textarea[aria-label="Nostr Connect URI"]')).toHaveValue(/^nostrconnect:\/\//);
  await expect(page.locator('.waiting-row')).toContainText('waiting for signer approval');
  await page.getByRole('button', { name: /^cancel$/i }).click();
  await expect(page.locator('.identity-form .form-error')).toContainText('Request cancelled');
  await openFold(page, 'extension');
  await expect(page.locator('.identity-extension')).toContainText('No NIP-07 extension detected');

  // Paste a valid key: identity switches and a new default angel handle is assigned.
  const testKey = nip19.nsecEncode(generateSecretKey());
  await openFold(page, 'keys');
  await page.locator('#identity-key-input').fill(testKey);
  await page.getByRole('button', { name: /use this key/i }).click();
  await expect(page.locator('.settings-panel')).toHaveCount(0, { timeout: 10_000 });
  await expect(page.locator('.app-shell')).toBeVisible();
  await expect(page.locator('.mini-name')).toHaveText(/^angel\d{4}#[0-9a-f]{4}$/);
  await expect(page.locator('.mini-sub')).toContainText('local key');
  await dismissToast(page);
});

test('terminal shell: Home hub, Notes browser, geohash chat rows, ASCII menu and read-only input', async ({ page }, testInfo) => {
  const seed = buildSeed();
  await installFakeRelay(page, seed.events);
  await bootFresh(page);
  await expect(page.locator('.mini-name')).toHaveText(/^angel\d{4}#[0-9a-f]{4}$/);
  await expect(page.locator('.home-feed-wrap')).toBeVisible();
  const width = page.viewportSize()?.width ?? 1200;

  // Notes browser is separate: kind-1 notes only, geohash origin first, geohash-style names, trailing timestamps.
  await page.locator('.footer-nav .nav-btn[aria-label="Notes from every geohash"]').click();
  await expect(page.locator('.top-title')).toHaveText('Notes');
  await expect(page.locator('.feed-scroll .msg').first()).toBeVisible({ timeout: 10_000 });
  expect(await page.locator('.feed-scroll .msg[data-message-id]').count()).toBeGreaterThanOrEqual(8);
  const firstRow = page.locator('.feed-scroll .msg[data-message-id]').first();
  const rowInfo = await firstRow.evaluate((el) => {
    const flow = el.querySelector<HTMLElement>('.msg-flow')!;
    const kids = Array.from(flow.children) as HTMLElement[];
    const badge = el.querySelector<HTMLElement>('.origin-badge')!;
    return {
      firstIsBadge: !!kids[0]?.classList.contains('origin-badges'),
      weight: getComputedStyle(badge).fontWeight,
      textIdx: kids.findIndex((k) => k.classList.contains('msg-text')),
      timeIdx: kids.findIndex((k) => k.classList.contains('msg-time')),
    };
  });
  expect(rowInfo.firstIsBadge).toBe(true);
  expect(Number(rowInfo.weight)).toBeGreaterThanOrEqual(700);
  expect(rowInfo.textIdx).toBeGreaterThanOrEqual(0);
  expect(rowInfo.timeIdx).toBeGreaterThan(rowInfo.textIdx);
  await expect(page.locator('.feed-scroll .msg .nick', { hasText: /alice/i }).first()).toHaveText(new RegExp(`^alice#${seed.identities.alice.pk.slice(-4)}$`));
  // A key without a kind-0 profile or n tag shows anon#last4, never an npub.
  const carolNote = page.locator('.feed-scroll .msg', { hasText: 'gm from a key with no profile' });
  await expect(carolNote.locator('.nick')).toHaveText(new RegExp(`^anon#${seed.identities.carol.pk.slice(-4)}$`));
  expect(await carolNote.innerText()).not.toContain('npub1');
  // Graphical media stays hidden until clicked.
  const mediaRow = page.locator('.feed-scroll .msg', { hasText: 'Check out this image' });
  expect(await mediaRow.locator('img, audio, video').count()).toBe(0);
  await expect(mediaRow.locator('.media-load-btn')).toHaveCount(2);
  await page.waitForTimeout(120);
  await page.screenshot({ path: `test-results/screens/${testInfo.project.name}-notes.png` });

  // Clicking an origin badge opens the Geohash chat (kind 20000), not notes.
  await page.locator('.origin-badge', { hasText: '#u4pruy' }).first().click();
  await expect(page.locator('.top-title')).toHaveText('#u4pruy');
  await expect(page.locator('.chat-msg')).toHaveCount(3, { timeout: 10_000 });
  const chatText = await page.locator('.feed-scroll').innerText();
  expect(chatText).toContain('Morning from geohash chat!');
  expect(chatText).toContain('hello from the geohash room');
  expect(chatText).toContain('no nickname here');
  expect(chatText).not.toContain('A note tagged with two rooms');
  expect(chatText).not.toContain('Morning from #u4pruy');
  await expect(page.locator('.chat-msg .nick')).toHaveText([
    new RegExp(`^alice#${seed.identities.alice.pk.slice(-4)}$`),
    new RegExp(`^bob#${seed.identities.bob.pk.slice(-4)}$`),
    new RegExp(`^anon#${seed.identities.carol.pk.slice(-4)}$`),
  ]);
  await expect(page.locator('.top-sub')).toHaveText('4 here');
  const composerOrder = await page.locator('.composer-form').evaluate((el) => Array.from(el.children).map((c) => c.id || c.className));
  expect(composerOrder.indexOf('composer-input')).toBeLessThan(composerOrder.indexOf('composer-attach'));
  expect(composerOrder.indexOf('composer-attach')).toBeLessThan(composerOrder.indexOf('composer-send'));
  if (width <= 900) {
    expect(composerOrder.indexOf('composer-input')).toBeLessThan(composerOrder.indexOf('composer-command'));
    expect(composerOrder.indexOf('composer-command')).toBeLessThan(composerOrder.indexOf('composer-attach'));
    await expect(page.locator('.composer-command')).toBeVisible();
  } else {
    await expect(page.locator('.composer-command')).toBeHidden();
  }
  const chatOrder = await page.locator('.chat-msg').first().evaluate((el) => {
    const kids = Array.from(el.querySelector<HTMLElement>('.msg-flow')!.children) as HTMLElement[];
    return { text: kids.findIndex((k) => k.classList.contains('msg-text')), time: kids.findIndex((k) => k.classList.contains('msg-time')) };
  });
  expect(chatOrder.time).toBeGreaterThan(chatOrder.text);
  await expect(page.locator('.sidebar')).toHaveCount(0);
  await expect(page.locator('.topbar .brand-word')).toHaveText('heaven');
  const isCompact = width <= 900;
  if (isCompact) {
    for (const sel of ['.footer-nav .nav-btn', '.mode-chip', '.composer-send']) {
      const boxes = await page.locator(sel).evaluateAll((els) => els.map((el) => { const r = el.getBoundingClientRect(); return [r.width, r.height]; }));
      for (const [w, h] of boxes) expect(Math.min(w, h)).toBeGreaterThanOrEqual(43.5);
    }
  }
  // Static composer indicator (not a button); the footer mode chip is the only mode toggle.
  await expect(page.locator('.composer-prompt')).toHaveCount(0);
  expect(await page.locator('.composer-indicator').evaluate((el) => el.tagName)).toBe('SPAN');
  await expect(page.locator('.composer-indicator')).toHaveText('>');
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
  await page.waitForTimeout(150);
  await page.screenshot({ path: `test-results/screens/${testInfo.project.name}-channel.png` });

  // Chat message menu: ASCII rows, reactions supported, JSON viewer, menu popover or bottom sheet.
  const bobMsg = page.locator('.chat-msg', { hasText: 'hello from the geohash room' }).first();
  await openMessageMenu(bobMsg);
  const menu = page.locator('.msg-menu');
  await expect(menu).toBeVisible();
  if (width <= 640) await expect(menu).toHaveClass(/sheet/);
  for (const label of ['Mention', 'Reply', 'Profile', 'Hug', 'Slap', 'Block', 'JSON', 'Copy']) {
    await expect(menu.locator('.menu-label', { hasText: new RegExp(`^${label}$`, 'i') })).toBeVisible();
  }
  await expect(menu.locator('.quick-react')).toHaveCount(6);
  await page.waitForTimeout(160);
  await page.screenshot({ path: `test-results/screens/${testInfo.project.name}-menu.png` });
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();

  // Footer Home returns to the all-messages feed; clicking the composer line never enters INSERT.
  await page.locator('.footer-nav .nav-btn[aria-label="Home"]').click();
  await expect(page.locator('.top-title')).toHaveText('Home');
  await expect(page.locator('.composer-hint')).toContainText('Home is read-only');
  await page.locator('#composer-input').click();
  await expect(page.locator('.mode-chip')).toContainText('NORMAL');
  await expect(page.locator('.composer-indicator')).toHaveText('>');
  await expect(page.locator('#composer-input')).not.toBeFocused();
  // The mode button is the explicit way into INSERT; read-only input still cannot send.
  await page.locator('.mode-chip').click();
  await expect(page.locator('.mode-chip')).toContainText('INSERT');
  await expect(page.locator('.composer-indicator')).toHaveText('>');
  await page.locator('#composer-input').fill('typed on read-only home');
  await expect(page.locator('#composer-input')).toHaveValue('typed on read-only home');
  await expect(page.locator('.composer-send')).toBeDisabled();
  await page.locator('#composer-input').press('Enter');
  await expect(page.locator('#toast-root .toast')).toContainText('Home is read-only');
  await expect(page.locator('#composer-input')).toHaveValue('typed on read-only home');
  expect(await page.locator('.msg.own', { hasText: 'typed on read-only home' }).count()).toBe(0);
  await page.locator('#composer-input').fill('');
  await page.locator('#composer-input').press('Escape');
  await expect(page.locator('.mode-chip')).toContainText('NORMAL');
  await page.locator('#toast-root .toast-close').click();
  await expect(page.locator('#toast-root .toast')).toHaveCount(0);
  // Home collects every geohash message automatically (including the dr5reg seed message) without joining.
  await expect(page.locator('.home-msg')).toHaveCount(4);
  await expect(page.locator('.home-msg .origin-badge')).toHaveText(['#u4pruy', '#u4pruy', '#u4pruy', '#dr5reg']);
  await expect(page.locator('.top-sub')).toHaveText('4 messages');
  await expect(page.locator('.top-sub')).not.toContainText('last 3 days');
  await expect(page.locator('#home-join-input')).toHaveCount(0);
  await expect(page.locator('.home-feed-wrap .empty-state')).toHaveCount(0);
  await page.waitForTimeout(120);
  await page.screenshot({ path: `test-results/screens/${testInfo.project.name}-home.png` });
});
