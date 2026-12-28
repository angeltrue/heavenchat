import { test, expect, type Page } from '@playwright/test';
import { installFakeRelay, publishedEvents } from './fake-relay';
import { buildSeed, makeEvent } from './seed';
import { bootFresh, dismissToast, switchIdentity } from './helpers';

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

test('Vim pass: normal keys, ":" command line, :q, modes, read-only input, Esc leaves channel and / as literal chat text', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'desktop flow');
  const seed = buildSeed();
  const now = Math.floor(Date.now() / 1000);
  const extras = Array.from({ length: 28 }, (_, i) =>
    makeEvent(seed.identities.carol, 1, [['g', 'extrzq']], `Extra geohash note number ${i + 1} with enough words to wrap onto a second line for scrolling.`, now - 3000 + i * 20),
  );
  seed.events.push(...extras);
  await installFakeRelay(page, seed.events);
  await bootFresh(page);
  await switchIdentity(page, seed.identities.me.nsec, 'Tester');
  await expect(page.locator('.home-feed-wrap')).toBeVisible();
  await expect(page.locator('.mode-chip')).toContainText('NORMAL');

  // Notes is the scrollable read-only note browser.
  await page.locator('.footer-nav .nav-btn[aria-label="Notes from every geohash"]').click();
  await expect(page.locator('.top-title')).toHaveText('Notes');
  await expect(page.locator('.feed-scroll .msg').first()).toBeVisible({ timeout: 10_000 });
  const scroll = page.locator('.feed-scroll');
  const metrics = () => scroll.evaluate((el) => ({ top: Math.round(el.scrollTop), max: Math.round(el.scrollHeight - el.clientHeight) }));
  await expect.poll(async () => (await metrics()).max).toBeGreaterThan(120);

  // Real Vim scrolling keys.
  await page.locator('.top-title').click();
  await page.keyboard.press('g');
  await page.keyboard.press('g');
  await expect.poll(async () => (await metrics()).top).toBe(0);
  await page.keyboard.press('j');
  await expect.poll(async () => (await metrics()).top).toBeGreaterThan(30);
  await page.keyboard.press('k');
  await expect.poll(async () => (await metrics()).top).toBe(0);
  await page.keyboard.press('G');
  await expect.poll(async () => { const m = await metrics(); return m.max - m.top; }).toBeLessThanOrEqual(2);
  const bottom = (await metrics()).top;
  await page.keyboard.press('Control+u');
  await expect.poll(async () => (await metrics()).top).toBeLessThan(bottom - 80);
  await page.keyboard.press('Control+d');
  await expect.poll(async () => { const m = await metrics(); return m.max - m.top; }).toBeLessThanOrEqual(2);
  await page.keyboard.press('Control+b');
  await expect.poll(async () => (await metrics()).top).toBeLessThan(bottom - 120);
  await page.keyboard.press('Control+f');
  await expect.poll(async () => { const m = await metrics(); return m.max - m.top; }).toBeLessThanOrEqual(2);
  // h / l scroll horizontally when the active view has horizontal overflow.
  await scroll.evaluate((el) => {
    const probe = document.createElement('div');
    probe.id = 'hscroll-probe';
    probe.style.cssText = 'width:2000px;height:1px';
    el.append(probe);
  });
  expect(await scroll.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeGreaterThan(120);
  await page.keyboard.press('l');
  await expect.poll(async () => scroll.evaluate((el) => Math.round(el.scrollLeft))).toBeGreaterThan(30);
  await page.keyboard.press('h');
  await expect.poll(async () => scroll.evaluate((el) => Math.round(el.scrollLeft))).toBe(0);
  await scroll.evaluate((el) => el.querySelector('#hscroll-probe')?.remove());

  // Read-only Notes input is interactive: i/a enter INSERT, typing works, Send is disabled and Enter cannot send.
  await page.keyboard.press('i');
  await expect(page.locator('.mode-chip')).toContainText('INSERT');
  await expect(page.locator('.composer-indicator')).toHaveText('>');
  await expect(page.locator('#composer-input')).toBeFocused();
  await page.keyboard.type('draft on notes jkG:Z?');
  await expect(page.locator('#composer-input')).toHaveValue('draft on notes jkG:Z?');
  await expect(page.locator('.composer-send')).toBeDisabled();
  await page.locator('#composer-input').press('Enter');
  await expect(page.locator('#toast-root .toast')).toContainText('Notes is read-only');
  await expect(page.locator('#composer-input')).toHaveValue('draft on notes jkG:Z?');
  expect(await page.locator('.msg.own').count()).toBe(0);
  await page.locator('#composer-input').fill('');
  await page.locator('#composer-input').press('Escape');
  await expect(page.locator('.mode-chip')).toContainText('NORMAL');
  await dismissToast(page);
  await page.keyboard.press('a');
  await expect(page.locator('.mode-chip')).toContainText('INSERT');
  await page.locator('#composer-input').press('Escape');
  await expect(page.locator('.mode-chip')).toContainText('NORMAL');

  // '/' is not a command prefix in NORMAL.
  await page.locator('.top-title').click();
  await page.keyboard.press('/');
  await expect(page.locator('.mode-chip')).toContainText('NORMAL');

  // The composer indicator is a non-interactive status span; clicking the input keeps COMMAND mode.
  await expect(page.locator('.composer-prompt')).toHaveCount(0);
  expect(await page.locator('.composer-indicator').evaluate((el) => el.tagName)).toBe('SPAN');
  await page.keyboard.press(':');
  await expect(page.locator('.mode-chip')).toContainText('COMMAND');
  await page.locator('#composer-input').click();
  await expect(page.locator('.mode-chip')).toContainText('COMMAND');
  await expect(page.locator('.composer-indicator')).toHaveText(':');
  await page.keyboard.type('/join u4pruy');
  await page.keyboard.press('Enter');
  await expect(page.locator('#toast-root .toast')).toContainText('Unknown command');
  await expect(page.locator('.mode-chip')).toContainText('COMMAND');
  await page.keyboard.press('Escape');
  await expect(page.locator('.mode-chip')).toContainText('NORMAL');
  await dismissToast(page);

  // Mode chip solidly toggles NORMAL <-> INSERT; clicking the input line in NORMAL does NOT enter INSERT.
  await page.locator('.mode-chip').click();
  await expect(page.locator('.mode-chip')).toContainText('INSERT');
  await expect(page.locator('.composer-indicator')).toHaveText('>');
  await expect(page.locator('#composer-input')).toBeFocused();
  await page.locator('.mode-chip').click();
  await expect(page.locator('.mode-chip')).toContainText('NORMAL');
  await expect(page.locator('.composer-indicator')).toHaveText('>');
  await page.locator('#composer-input').click();
  await expect(page.locator('.mode-chip')).toContainText('NORMAL');
  await expect(page.locator('#composer-input')).not.toBeFocused();
  await page.locator('.mode-chip').click();
  await expect(page.locator('.mode-chip')).toContainText('INSERT');
  await page.locator('.mode-chip').click();
  await expect(page.locator('.mode-chip')).toContainText('NORMAL');
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());

  // :join opens the Geohash chat and returns to NORMAL.
  await page.locator('.top-title').click();
  await page.keyboard.press(':');
  await expect(page.locator('.mode-chip')).toContainText('COMMAND');
  await page.keyboard.type('join u4pruy');
  await page.keyboard.press('Enter');
  await expect(page.locator('.top-title')).toHaveText('#u4pruy');
  await expect(page.locator('.mode-chip')).toContainText('NORMAL');
  await expect(page.locator('.chat-msg')).toHaveCount(3, { timeout: 10_000 });

  // INSERT: '/' is plain text; Enter sends kind-20000 chat, not a note.
  await page.keyboard.press('i');
  await expect(page.locator('.mode-chip')).toContainText('INSERT');
  await page.keyboard.type('/literal slash text');
  await page.keyboard.press('Enter');
  const slashMsg = page.locator('.chat-msg.own', { hasText: '/literal slash text' });
  await expect(slashMsg).toBeVisible({ timeout: 10_000 });
  await expect.poll(async () => (await publishedEvents(page)).some((e: any) => e.kind === 20000 && e.content === '/literal slash text'), { timeout: 10_000 }).toBe(true);
  expect((await publishedEvents(page)).some((e: any) => e.kind === 1)).toBe(false);
  await page.keyboard.press('Escape');
  await expect(page.locator('.mode-chip')).toContainText('NORMAL');

  // :me action emote returns to NORMAL; command history recalls it.
  await page.locator('.top-title').click();
  await page.keyboard.press(':');
  await page.keyboard.type('me tests vim');
  await page.keyboard.press('Enter');
  const vimAction = page.locator('.chat-msg.action-line', { hasText: 'tests vim' });
  await expect(vimAction).toBeVisible({ timeout: 10_000 });
  await expect(vimAction).toContainText('* tests vim *');
  await expect(vimAction).not.toContainText('Tester');
  await expect(page.locator('.mode-chip')).toContainText('NORMAL');
  await page.keyboard.press(':');
  await page.keyboard.press('ArrowUp');
  await expect(page.locator('#composer-input')).toHaveValue('me tests vim');
  await page.keyboard.press('Escape');
  await expect(page.locator('.mode-chip')).toContainText('NORMAL');

  // Esc leaves the geohash channel from NORMAL; from INSERT it first returns to NORMAL.
  await page.keyboard.press('i');
  await expect(page.locator('.mode-chip')).toContainText('INSERT');
  await page.keyboard.press('Escape');
  await expect(page.locator('.mode-chip')).toContainText('NORMAL');
  await expect(page.locator('.top-title')).toHaveText('#u4pruy');
  await page.keyboard.press('Escape');
  await expect(page.locator('.top-title')).toHaveText('Home');
  await expect(page.locator('.home-feed-wrap')).toBeVisible();
  // Re-join with :join and close with :q (Vim quit).
  await runCommand(page, 'join u4pruy');
  await expect(page.locator('.top-title')).toHaveText('#u4pruy');
  await expect(page.locator('.mode-chip')).toContainText('NORMAL');
  await page.locator('.top-title').click();
  await page.keyboard.press(':');
  await page.keyboard.type('q');
  await page.keyboard.press('Enter');
  await expect(page.locator('.top-title')).toHaveText('Home');
  await expect(page.locator('.home-feed-wrap')).toBeVisible();
  await expect(page.locator('.mode-chip')).toContainText('NORMAL');

  // Command pages: :profile, :settings, :blocked, :help all return to NORMAL and close with Esc.
  await runCommand(page, 'profile');
  await expect(page.locator('.profile-panel')).toBeVisible();
  await expect(page.locator('.profile-panel')).toContainText('Tester');
  await expect(page.locator('.mode-chip')).toContainText('NORMAL');
  await page.keyboard.press('Escape');
  await expect(page.locator('.profile-panel')).toHaveCount(0);
  await runCommand(page, 'settings');
  await expect(page.locator('.settings-panel')).toBeVisible();
  await expect(page.locator('.settings-tab.is-active')).toContainText('account');
  await page.keyboard.press('Escape');
  await runCommand(page, 'blocked');
  await expect(page.locator('.settings-panel')).toBeVisible();
  await expect(page.locator('.settings-tab.is-active')).toContainText('filters');
  await page.keyboard.press('Escape');
  await runCommand(page, 'help');
  await expect(page.locator('.help-panel')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('.mode-chip')).toContainText('NORMAL');

  // :dms opens direct messages; :q there returns Home.
  await runCommand(page, 'dms');
  await expect(page.locator('.dms-layout')).toBeVisible();
  await expect(page.locator('.mode-chip')).toContainText('NORMAL');
  await runCommand(page, 'q');
  await expect(page.locator('.top-title')).toHaveText('Home');
  await expect(page.locator('.home-feed-wrap')).toBeVisible();

  // :notes opens the note browser; :refresh re-syncs without duplicates; :clear reloads; :q closes it.
  await runCommand(page, 'notes');
  await expect(page.locator('.top-title')).toHaveText('Notes');
  await expect(page.locator('.feed-scroll .msg').first()).toBeVisible({ timeout: 10_000 });
  const expectedNotes = 9 + extras.length;
  await expect(page.locator('.feed-scroll .msg[data-message-id]')).toHaveCount(expectedNotes, { timeout: 10_000 });
  await runCommand(page, 'refresh');
  await page.waitForTimeout(400);
  await expect(page.locator('.feed-scroll .msg[data-message-id]')).toHaveCount(expectedNotes);
  await dismissToast(page);
  await runCommand(page, 'clear');
  await page.waitForTimeout(300);
  await expect(page.locator('.feed-scroll .msg[data-message-id]')).toHaveCount(expectedNotes, { timeout: 10_000 });
  await runCommand(page, 'q');
  await expect(page.locator('.top-title')).toHaveText('Home');
  await expect(page.locator('.home-feed-wrap')).toBeVisible();

  // :q at Home reports it; :home still works.
  await runCommand(page, 'q');
  await expect(page.locator('#toast-root .toast')).toContainText('Already at home');
  await dismissToast(page);
  await runCommand(page, 'home');
  await expect(page.locator('.top-title')).toHaveText('Home');
  await expect(page.locator('.mode-chip')).toContainText('NORMAL');
});
