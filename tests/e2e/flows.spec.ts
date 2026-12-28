import { test, expect, type Page } from '@playwright/test';
import { finalizeEvent, type Event } from 'nostr-tools/pure';
import { validatedDifficulty, minePowCore } from '../../src/nostr/powCore';
import { makeEvent, makeDmWrap, unwrapDmWrap, unwrapLegacyDmWrap } from './seed';
import { buildSeed } from './seed';
import { installFakeRelay, publishedEvents, pushEvent } from './fake-relay';
import { bootFresh, dismissToast, enterInsert, joinChannel, openFold, openMessageMenu, openSettings, switchIdentity } from './helpers';

const suffix = (pk: string): string => pk.slice(-4);

async function runCommand(page: Page, cmd: string): Promise<void> {
  // Escape in NORMAL leaves a geohash channel, so only cancel INSERT/COMMAND modes here.
  const chip = page.locator('.mode-chip');
  const mode = await chip.innerText();
  if (mode.includes('INSERT') || mode.includes('COMMAND')) {
    await page.keyboard.press('Escape');
    await expect(chip).toContainText('NORMAL');
  }
  await page.locator('.top-title').click();
  await page.keyboard.press(':');
  await expect(chip).toContainText('COMMAND');
  await page.keyboard.type(cmd);
  await page.keyboard.press('Enter');
}

test('Geohash chat: join, send kind-20000 with nickname/client tags, mentions, live receive, actions and block', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'desktop flow');
  const seed = buildSeed();
  await installFakeRelay(page, seed.events);
  await bootFresh(page);
  await switchIdentity(page, seed.identities.me.nsec, 'Tester');
  await expect(page.locator('.home-feed-wrap')).toBeVisible();

  await joinChannel(page, 'u4pruy');
  await expect(page.locator('.chat-msg')).toHaveCount(3, { timeout: 10_000 });
  const initialText = await page.locator('.feed-scroll').innerText();
  expect(initialText).not.toContain('A note tagged with two rooms');
  expect(initialText).not.toContain('Morning from #u4pruy');

  // Send a real kind-20000 message signed by the account identity (same key as profile/Settings).
  await enterInsert(page);
  await page.locator('#composer-input').fill('hello from heaven');
  await page.locator('#composer-input').press('Enter');
  const ownRow = page.locator('.chat-msg.own', { hasText: 'hello from heaven' });
  await expect(ownRow).toBeVisible({ timeout: 10_000 });
  await expect.poll(async () => (await publishedEvents(page)).some((e: any) => e.kind === 20000 && e.content === 'hello from heaven'), { timeout: 10_000 }).toBe(true);
  const sent = (await publishedEvents(page)).find((e: any) => e.kind === 20000 && e.content === 'hello from heaven');
  expect(sent.tags).toEqual(expect.arrayContaining([['g', 'u4pruy'], ['n', 'Tester'], ['client', 'heaven']]));
  expect(sent.tags.some((t: string[]) => t[0] === 't' && t[1] === 'teleport')).toBe(false);
  // Outgoing geohash chat is mined to at least 16 NIP-13 bits (NYM first-message floor) and carries an `ms` tag.
  expect(validatedDifficulty(sent)).toBeGreaterThanOrEqual(16);
  expect(sent.tags.find((t: string[]) => t[0] === 'nonce')?.[2]).toBe('16');
  expect(sent.tags.find((t: string[]) => t[0] === 'ms')?.[1]).toMatch(/^[1-9][0-9]{0,15}$/);
  expect(sent.pubkey).toBe(seed.identities.me.pk);
  expect(sent.pubkey).not.toBe(seed.identities.alice.pk);
  await expect(ownRow.locator('.nick')).toHaveText(new RegExp(`^Tester#${sent.pubkey.slice(-4)}$`));
  expect(await ownRow.innerText()).not.toContain('(you)');
  await expect(ownRow.locator('.chat-status')).toBeHidden({ timeout: 10_000 });
  // No kind-1 note is published from the chat channel.
  expect((await publishedEvents(page)).some((e: any) => e.kind === 1)).toBe(false);

  // @mention autocomplete uses current geohash chat participants and inserts plain @name#suffix text.
  await enterInsert(page);
  await page.locator('#composer-input').fill('@ali');
  await expect(page.locator('.ac-popup .ac-label').first()).toHaveText(`@alice#${suffix(seed.identities.alice.pk)}`);
  await page.locator('#composer-input').press('Tab');
  await expect(page.locator('#composer-input')).toHaveValue(new RegExp(`^@alice#${suffix(seed.identities.alice.pk)} $`));
  await page.locator('#composer-input').fill(`hey @alice#${suffix(seed.identities.alice.pk)}`);
  await page.locator('#composer-input').press('Enter');
  await expect.poll(async () => (await publishedEvents(page)).some((e: any) => e.kind === 20000 && e.content === `hey @alice#${suffix(seed.identities.alice.pk)}`), { timeout: 10_000 }).toBe(true);

  // Live geohash message from another peer updates sender name and presence count.
  const now = Math.floor(Date.now() / 1000);
  await pushEvent(page, makeEvent(seed.identities.bob, 20000, [['g', 'u4pruy'], ['n', 'bobby']], 'live reply from Bob', now + 1));
  const liveRow = page.locator('.chat-msg', { hasText: 'live reply from Bob' });
  await expect(liveRow).toBeVisible({ timeout: 10_000 });
  await expect(liveRow.locator('.nick')).toHaveText(new RegExp(`^bobby#${suffix(seed.identities.bob.pk)}$`));

  // Message menu: Hug sends a reworded cyberpunk action line; reactions and the JSON viewer are available.
  await openMessageMenu(liveRow);
  const menu = page.locator('.msg-menu');
  await expect(menu.locator('.quick-react')).toHaveCount(6);
  await expect(menu.locator('.menu-label', { hasText: /^JSON$/ })).toBeVisible();
  await menu.locator('.menu-item', { hasText: /^Hug$/ }).click();
  const hugRow = page.locator('.chat-msg.action-line', { hasText: /syncs neural nets with bobby#/ }).first();
  await expect(hugRow).toBeVisible({ timeout: 10_000 });
  await expect(hugRow).toContainText(`* 🫂 Tester syncs neural nets with bobby#${suffix(seed.identities.bob.pk)} *`);
  await expect.poll(async () => (await publishedEvents(page)).some((e: any) => e.kind === 20000 && e.content === `* 🫂 Tester syncs neural nets with bobby#${suffix(seed.identities.bob.pk)} *`), { timeout: 10_000 }).toBe(true);

  // :slap and :me commands send chat messages, not notes, with both action asterisks visible.
  await runCommand(page, `slap ${seed.identities.bob.npub}`);
  const slapRow = page.locator('.chat-msg.action-line', { hasText: 'neural spike' });
  await expect(slapRow).toBeVisible({ timeout: 10_000 });
  await expect(slapRow).toContainText(`* ⚡ Tester overloads bobby#${suffix(seed.identities.bob.pk)} with a neural spike *`);
  await expect.poll(async () => (await publishedEvents(page)).some((e: any) => e.kind === 20000 && e.content === `* ⚡ Tester overloads bobby#${suffix(seed.identities.bob.pk)} with a neural spike *`), { timeout: 10_000 }).toBe(true);
  await runCommand(page, 'me tests heaven chat');
  const meRow = page.locator('.chat-msg.action-line', { hasText: 'tests heaven chat' });
  await expect(meRow).toBeVisible({ timeout: 10_000 });
  await expect(meRow).toContainText('* tests heaven chat *');
  await expect(meRow).not.toContainText('Tester');
  await expect.poll(async () => (await publishedEvents(page)).some((e: any) => e.kind === 20000 && e.content === '* tests heaven chat *'), { timeout: 10_000 }).toBe(true);

  // Block hides the sender's messages immediately in the active chat.
  await openMessageMenu(liveRow);
  await page.locator('.msg-menu .menu-item', { has: page.locator('.menu-label', { hasText: /^Block$/ }) }).click();
  await expect(page.locator('.chat-msg', { hasText: 'live reply from Bob' })).toHaveCount(0);
  await expect(page.locator('.toast')).toContainText(`Blocked @bobby#${suffix(seed.identities.bob.pk)}`);
  await dismissToast(page);
  await page.waitForTimeout(150);
  await page.screenshot({ path: 'test-results/screens/desktop-chat.png' });
});

test('Notes browser: profile viewer, consolidated username, block/unblock, word filter and PoW incoming filter', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'desktop flow');
  const seed = buildSeed();
  await page.route('https://media.test/**', (route) => route.abort());
  await installFakeRelay(page, seed.events);
  await bootFresh(page);
  await switchIdentity(page, seed.identities.me.nsec, 'Tester');
  await expect(page.locator('.home-feed-wrap')).toBeVisible();

  await page.locator('.footer-nav .nav-btn[aria-label="Notes from every geohash"]').click();
  await expect(page.locator('.top-title')).toHaveText('Notes');
  await expect(page.locator('.feed-scroll .msg').first()).toBeVisible({ timeout: 10_000 });

  // Profile viewer from a note's nickname; avatar loads only on click and shows retry on failure.
  await page.locator('.feed-scroll .msg .nick', { hasText: `alice#${suffix(seed.identities.alice.pk)}` }).first().click();
  const panel = page.locator('.profile-panel');
  await expect(panel).toBeVisible();
  await expect(panel.locator('.profile-name')).toHaveText(new RegExp(`^Alice#${suffix(seed.identities.alice.pk)}$`));
  await expect(panel.locator('.profile-key', { hasText: /^npub$/ })).toHaveCount(1);
  await expect(panel.locator('.profile-key', { hasText: /^hex$/ })).toHaveCount(1);
  await expect(panel).toContainText('Geohash wanderer & tea drinker.');
  await expect(panel).toContainText('alice@example.com');
  await expect(panel).toContainText(/unverified/i);
  await expect(panel.locator('.profile-avatar-img')).toHaveCount(0);
  // Profile label column is wide enough for Lightning address and stays aligned across rows.
  const profileLayout = await panel.evaluate((root) => {
    const rows = Array.from(root.querySelectorAll<HTMLElement>('.profile-row'));
    const keyWidths = rows.map((row) => Math.round(row.querySelector<HTMLElement>('.profile-key')!.getBoundingClientRect().width));
    const first = rows[0];
    const key = first.querySelector<HTMLElement>('.profile-key')!.getBoundingClientRect();
    const val = first.querySelector<HTMLElement>('.profile-val')!.getBoundingClientRect();
    return {
      keyWidths,
      valRightOfKey: val.left > key.right,
      metaTitle: root.querySelector('.profile-meta')?.getAttribute('title') ?? '',
    };
  });
  expect(new Set(profileLayout.keyWidths).size).toBe(1);
  expect(profileLayout.keyWidths[0]).toBeGreaterThan(110);
  expect(profileLayout.valRightOfKey).toBe(true);
  expect(profileLayout.metaTitle.length).toBeGreaterThan(10);
  await panel.getByRole('button', { name: /load avatar/i }).click();
  await expect(panel.getByRole('button', { name: /retry avatar/i })).toBeVisible({ timeout: 8000 });
  await panel.getByRole('button', { name: /^refresh$/i }).click();
  await expect(panel.locator('.profile-name')).toHaveText(new RegExp(`^Alice#${suffix(seed.identities.alice.pk)}$`));
  await page.waitForTimeout(150);
  await page.screenshot({ path: 'test-results/screens/desktop-profile.png' });
  await page.locator('.overlay-close').click();
  await expect(panel).toHaveCount(0);

  // Own profile editor consolidates username and publishes both name + display_name while preserving fields/tags.
  await page.locator('.profile-mini').click();
  const ownPanel = page.locator('.profile-panel');
  await expect(ownPanel).toBeVisible();
  // Own profile omits the redundant bottom npub/hex rows; the top Copy npub action remains.
  await expect(ownPanel.locator('.profile-key', { hasText: /^(npub|hex)$/ })).toHaveCount(0);
  await expect(ownPanel.getByRole('button', { name: /^copy npub$/i })).toBeVisible();
  await expect(page.locator('#own-username')).toHaveValue('Tester');
  await page.locator('#own-username').fill('Tester Prime');
  await page.locator('.profile-edit-form').getByRole('button', { name: /^save$/i }).click();
  await expect(page.locator('#toast-root .toast')).toContainText('Profile saved.', { timeout: 10_000 });
  await expect(page.locator('.mini-name')).toHaveText(new RegExp(`^Tester Prime#${suffix(seed.identities.me.pk)}$`));
  const meta1 = (await publishedEvents(page)).filter((e: any) => e.kind === 0 && e.pubkey === seed.identities.me.pk).pop();
  expect(meta1).toBeTruthy();
  const content1 = JSON.parse(meta1.content);
  expect(content1.name).toBe('Tester Prime');
  expect(content1.display_name).toBe('Tester Prime');
  expect(content1.about).toBe('Original about that must survive a rename.');
  expect(meta1.tags.some((t: string[]) => t[0] === 'imeta')).toBe(true);
  await page.locator('.overlay-close').click();
  await dismissToast(page);

  // Settings > account exposes the single consolidated username field.
  await openSettings(page, 'account');
  await expect(page.locator('#set-username')).toHaveValue('Tester Prime');
  await page.locator('#set-username').fill('Tester Two');
  await page.locator('.username-form').getByRole('button', { name: /save username/i }).click();
  await expect(page.locator('.username-form .form-msg')).toContainText('Username saved.');
  await expect(page.locator('.mini-name')).toHaveText(new RegExp(`^Tester Two#${suffix(seed.identities.me.pk)}$`));
  await expect(page.locator('.id-name')).toHaveText(new RegExp(`^@Tester Two#${suffix(seed.identities.me.pk)}$`));
  const meta2 = (await publishedEvents(page)).filter((e: any) => e.kind === 0 && e.pubkey === seed.identities.me.pk).pop();
  expect(JSON.parse(meta2.content)).toMatchObject({ name: 'Tester Two', display_name: 'Tester Two', about: 'Original about that must survive a rename.' });
  await page.locator('.overlay-close').click();
  await dismissToast(page);

  // Block through the profile viewer; unblock in Settings > filters.
  await page.locator('.feed-scroll .msg .nick', { hasText: `alice#${suffix(seed.identities.alice.pk)}` }).first().click();
  await page.locator('.profile-panel').getByRole('button', { name: /^block$/i }).click();
  await page.locator('.overlay-close').click();
  await expect(page.locator('.feed-scroll .msg', { hasText: 'Morning from #u4pruy' })).toHaveCount(0);
  await openSettings(page, 'filters');
  await openFold(page, 'blocked');
  await expect(page.locator('.settings-content')).toContainText(`Alice#${suffix(seed.identities.alice.pk)}`);
  await page.locator('.blocked-list').getByRole('button', { name: new RegExp(`unblock Alice#${suffix(seed.identities.alice.pk)}`, 'i') }).click();
  await expect(page.locator('.settings-content')).toContainText('No blocked users.');
  await page.locator('.overlay-close').click();
  await expect(page.locator('.feed-scroll .msg', { hasText: 'Morning from #u4pruy' }).first()).toBeVisible();
  await dismissToast(page);

  // Word filter in Settings > filters.
  await openSettings(page, 'filters');
  await openFold(page, 'words');
  await page.locator('.words-input').fill('fog');
  await page.locator('.word-form').getByRole('button', { name: /save words/i }).click();
  await expect(page.locator('.word-filter-block .form-msg')).toContainText('Saved 1 term');
  await page.locator('.overlay-close').click();
  await expect(page.locator('.feed-scroll .msg', { hasText: 'The fog is thick today' })).toHaveCount(0);
  const filtered = page.locator('.feed-scroll .msg-filtered').first();
  await expect(filtered).toContainText('Hidden by filter');
  await filtered.getByRole('button', { name: /reveal/i }).click();
  await expect(page.locator('.feed-scroll .msg', { hasText: 'The fog is thick today' })).toBeVisible();

  // Privacy: Hide filtered messages removes matching rows completely (even previously revealed ones).
  await openSettings(page, 'privacy');
  const hideFiltered = page.locator('#hide-filtered');
  await expect(hideFiltered).not.toBeChecked();
  await hideFiltered.check();
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('heaven:settings:v1') || '{}').hideFiltered)).toBe(true);
  await page.locator('.overlay-close').click();
  await expect(page.locator('.feed-scroll .msg', { hasText: 'The fog is thick today' })).toHaveCount(0);
  await expect(page.locator('.feed-scroll .msg-filtered')).toHaveCount(0);
  await openSettings(page, 'privacy');
  await hideFiltered.uncheck();
  await page.locator('.overlay-close').click();
  await expect(page.locator('.feed-scroll .msg', { hasText: 'The fog is thick today' })).toBeVisible();

  // Proof of work lives in Filters: outgoing bits + restored incoming minimums, persisted in the clean schema.
  await openSettings(page, 'filters');
  await openFold(page, 'pow');
  await expect(page.locator('#pow-bits')).toHaveValue('12');
  await expect(page.locator('#pow-public-min')).toHaveValue('0');
  await expect(page.locator('#pow-dm-min')).toHaveValue('0');
  await page.locator('#pow-bits').fill('99');
  await page.locator('.pow-form').getByRole('button', { name: /save pow/i }).click();
  await expect(page.locator('.pow-form .form-msg')).toContainText('0 to 32');
  await page.locator('#pow-bits').fill('14');
  await page.locator('#pow-public-min').fill('8');
  await page.locator('#pow-dm-min').fill('4');
  await page.locator('.pow-form').getByRole('button', { name: /save pow/i }).click();
  await expect(page.locator('.pow-form .form-msg')).toContainText('14 bits');
  await expect(page.locator('.pow-form .form-msg')).toContainText('8 bits');
  await expect(page.locator('.pow-form .form-msg')).toContainText('4 bits');
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('heaven:settings:v1') || '{}'))).toEqual({
    powBits: 14, powPublicMin: 8, powDmMin: 4, effects: true, theme: 'neuromancer', hideTimestamps: false, hideFiltered: false,
  });
  await dismissToast(page);
  await page.waitForTimeout(120);
  await page.screenshot({ path: 'test-results/screens/desktop-filters.png' });
  await page.locator('.overlay-close').click();

  // Incoming public minimum hides unpowed geohash chat; a mined event passes.
  await joinChannel(page, 'extrzq');
  await expect(page.locator('.top-title')).toHaveText('#extrzq');
  await expect(page.locator('.empty-state')).toBeVisible({ timeout: 8000 });
  await expect(page.locator('.chat-msg')).toHaveCount(0);
  const now = Math.floor(Date.now() / 1000);
  await pushEvent(page, makeEvent(seed.identities.bob, 20000, [['g', 'extrzq'], ['n', 'bob']], 'no pow arrives', now + 1));
  await page.waitForTimeout(300);
  await expect(page.locator('.chat-msg')).toHaveCount(0);
  const base = { pubkey: seed.identities.bob.pk, created_at: now + 2, kind: 20000, tags: [['g', 'extrzq'], ['n', 'bob']], content: 'mined pow chat' };
  const mined = minePowCore(base, 8)!;
  const minedEv = finalizeEvent({ ...base, tags: [...base.tags, ['nonce', mined.nonce, mined.target]] }, seed.identities.bob.sk) as Event;
  await pushEvent(page, minedEv);
  await expect(page.locator('.chat-msg', { hasText: 'mined pow chat' })).toBeVisible({ timeout: 8000 });
  // The quiet empty state disappears as soon as the first message arrives.
  await expect(page.locator('.empty-state')).toHaveCount(0);
  await expect(page.locator('.chat-msg', { hasText: 'no pow arrives' })).toHaveCount(0);

  // Restore defaults: unpowed chat arrives again after refresh.
  await openSettings(page, 'filters');
  await openFold(page, 'pow');
  await page.locator('#pow-bits').fill('12');
  await page.locator('#pow-public-min').fill('0');
  await page.locator('#pow-dm-min').fill('0');
  await page.locator('.pow-form').getByRole('button', { name: /save pow/i }).click();
  await expect(page.locator('.pow-form .form-msg')).toContainText('12 bits');
  await page.locator('.overlay-close').click();
  await pushEvent(page, makeEvent(seed.identities.bob, 20000, [['g', 'extrzq'], ['n', 'bob']], 'unfiltered again', now + 3));
  await expect(page.locator('.chat-msg', { hasText: 'unfiltered again' })).toBeVisible({ timeout: 8000 });
  await dismissToast(page);

  // Blocking from a channel stores the known username; reload restores it and fetches the blocked profile.
  await runCommand(page, `block ${seed.identities.bob.npub}`);
  await expect(page.locator('.toast')).toContainText(`Blocked @bob#${suffix(seed.identities.bob.pk)}`);
  await dismissToast(page);
  const storedBlocked = await page.evaluate(() => JSON.parse(localStorage.getItem('heaven:blocked:v1') || '[]'));
  expect(storedBlocked).toEqual(expect.arrayContaining([expect.objectContaining({ pubkey: seed.identities.bob.pk, name: 'bob' })]));
  await page.reload();
  await expect(page.locator('.app-shell')).toBeVisible({ timeout: 10_000 });
  await openSettings(page, 'filters');
  await openFold(page, 'blocked');
  await expect(page.locator('.blocked-list')).toContainText(`Bob#${suffix(seed.identities.bob.pk)}`, { timeout: 10_000 });
  await expect(page.locator('.blocked-list .setting-sub')).toContainText(seed.identities.bob.npub.slice(0, 10));
  await page.locator('.overlay-close').click();
});

test('NIP-17 DMs: seeded inbound, 12-bit PoW wraps, reply, encrypted reaction, :hug, :msg to any npub and new DM validation', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'desktop flow');
  const seed = buildSeed();
  await installFakeRelay(page, seed.events);
  await bootFresh(page);
  await switchIdentity(page, seed.identities.me.nsec, 'Tester');
  await expect(page.locator('.home-feed-wrap')).toBeVisible();

  await page.locator('.footer-nav .nav-btn[aria-label="Direct messages"]').click();
  const bobItem = page.locator('.dm-item', { hasText: 'Bob' });
  await expect(bobItem).toBeVisible({ timeout: 10_000 });
  await expect(bobItem.locator('.dm-item-name')).toHaveText(new RegExp(`^Bob#${suffix(seed.identities.bob.pk)}$`));
  await bobItem.click();
  const thread = page.locator('.dm-thread-pane');
  await expect(thread).toContainText('Hey! This is Bob', { timeout: 10_000 });
  await expect(page.locator('#toast-root .toast')).toHaveCount(0);

  // Send an encrypted DM; the gift wrap carries 8+ PoW bits and decrypts for Bob.
  await enterInsert(page);
  await page.locator('#composer-input').fill('DM from heaven');
  await page.locator('#composer-input').press('Enter');
  const own = page.locator('.dm-thread-pane .msg.own', { hasText: 'DM from heaven' });
  await expect(own).toBeVisible({ timeout: 10_000 });
  await expect(own.locator('.dm-status')).toBeHidden({ timeout: 10_000 });
  await expect.poll(async () => (await publishedEvents(page)).some((e: any) => e.kind === 1059 && !String(e.content).startsWith('v2:') && e.tags.some((t: string[]) => t[0] === 'p' && t[1] === seed.identities.bob.pk)), { timeout: 10_000 }).toBe(true);
  const wrap = (await publishedEvents(page)).reverse().find((e: any) => e.kind === 1059 && !String(e.content).startsWith('v2:') && e.tags.some((t: string[]) => t[0] === 'p' && t[1] === seed.identities.bob.pk));
  expect(validatedDifficulty(wrap)).toBeGreaterThanOrEqual(12);
  const { rumor } = unwrapDmWrap(wrap, seed.identities.bob.sk);
  expect(rumor.content).toBe('DM from heaven');
  expect(rumor.pubkey).toBe(seed.identities.me.pk);
  // Bitchat/glub legacy v2 wrap is emitted in parallel with the same TLV message id as the standard rumor.
  const legacy = (await publishedEvents(page)).find((e: any) => e.kind === 1059 && String(e.content).startsWith('v2:') && e.tags.some((t: string[]) => t[0] === 'p' && t[1] === seed.identities.bob.pk));
  expect(legacy).toBeTruthy();
  expect(legacy.tags).toEqual([['p', seed.identities.bob.pk]]);
  const legacyOpened = unwrapLegacyDmWrap(legacy, seed.identities.bob.sk);
  expect(legacyOpened.rumor.kind).toBe(14);
  expect(legacyOpened.rumor.tags).toEqual([]);
  expect(legacyOpened.rumor.content.startsWith('bitchat1:')).toBe(true);

  // Live encrypted reply + reaction.
  const base = Math.floor(Date.now() / 1000);
  const reply = makeDmWrap(seed.identities.bob, seed.identities.me.pk, 'Loud and clear - encrypted back.', { createdAt: base + 5 });
  await pushEvent(page, reply.wrap);
  const bobRow = page.locator('.dm-thread-pane .msg', { hasText: 'Loud and clear' });
  await expect(bobRow).toBeVisible({ timeout: 10_000 });
  await expect(bobRow.locator('.nick')).toHaveText(new RegExp(`^Bob#${suffix(seed.identities.bob.pk)}$`));
  const reaction = makeDmWrap(seed.identities.bob, seed.identities.me.pk, '🔥', {
    kind: 7,
    tags: [['e', reply.rumor.id], ['p', seed.identities.me.pk], ['k', '14']],
    createdAt: base + 6,
  });
  await pushEvent(page, reaction.wrap);
  await expect(bobRow.locator('.reaction-chip', { hasText: '🔥' })).toBeVisible({ timeout: 10_000 });

  // :hug defaults to the DM peer and sends a reworded encrypted action rumor.
  await runCommand(page, 'hug');
  const dmHug = page.locator('.dm-thread-pane .msg.action-line', { hasText: 'syncs neural nets with you' });
  await expect(dmHug).toBeVisible({ timeout: 10_000 });
  await expect(dmHug).toContainText('* 🫂 Tester syncs neural nets with you *');
  await expect.poll(async () => (await publishedEvents(page)).some((e: any) => e.kind === 1059), { timeout: 5_000 }).toBe(true);

  // :msg to Carol works without any inbox setup (built-in relays are used by default).
  await runCommand(page, `msg ${seed.identities.carol.npub} hello Carol`);
  const carolOwn = page.locator('.dm-thread-pane .msg.own', { hasText: 'hello Carol' });
  await expect(carolOwn).toBeVisible({ timeout: 10_000 });
  await expect(carolOwn.locator('.dm-status')).toBeHidden({ timeout: 10_000 });
  await expect.poll(async () => (await publishedEvents(page)).some((e: any) => e.kind === 1059 && e.tags.some((t: string[]) => t[0] === 'p' && t[1] === seed.identities.carol.pk)), { timeout: 10_000 }).toBe(true);

  // Invalid :msg target is rejected without creating a conversation.
  await page.locator('.top-title').click();
  await page.keyboard.press(':');
  await expect(page.locator('.mode-chip')).toContainText('COMMAND');
  await page.keyboard.type('msg bob hello');
  await page.keyboard.press('Enter');
  await expect(page.locator('#toast-root .toast-error')).toContainText('Invalid recipient');
  await page.keyboard.press('Escape');
  await expect(page.locator('.mode-chip')).toContainText('NORMAL');
  await dismissToast(page);

  // New DM form rejects a display name / invalid key with inline guidance.
  await page.locator('.footer-nav .nav-btn[aria-label="Direct messages"]').click();
  await page.getByRole('button', { name: /new direct message/i }).click();
  await page.locator('.new-dm-input').fill('bob');
  await page.locator('.new-dm-form').getByRole('button', { name: /open conversation/i }).click();
  await expect(page.locator('.new-dm-form .form-error')).toContainText('Invalid key');
  await page.locator('.new-dm-form').getByRole('button', { name: /^cancel$/i }).click();
  await page.waitForTimeout(160);
  await page.screenshot({ path: 'test-results/screens/desktop-dms.png' });

  // Privacy > Hide filtered messages removes matching DM rows completely instead of showing a placeholder.
  await openSettings(page, 'filters');
  await openFold(page, 'words');
  await page.locator('.words-input').fill('DM from heaven');
  await page.locator('.word-form').getByRole('button', { name: /save words/i }).click();
  await expect(page.locator('.word-filter-block .form-msg')).toContainText('Saved 1 term');
  await page.locator('.overlay-close').click();
  await openSettings(page, 'privacy');
  await page.locator('#hide-filtered').check();
  await page.locator('.overlay-close').click();
  await page.locator('.dm-item', { hasText: 'Bob' }).click();
  await expect(page.locator('.dm-thread-pane')).toContainText('Loud and clear');
  await expect(page.locator('.dm-thread-pane .msg', { hasText: 'DM from heaven' })).toHaveCount(0);
  await expect(page.locator('.dm-thread-pane .msg-filtered')).toHaveCount(0);
});

test('Home all-messages feed, Notes scroll restore and folder separation between chat and notes', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'desktop flow');
  const seed = buildSeed();
  const now = Math.floor(Date.now() / 1000);
  for (let i = 0; i < 24; i++) {
    seed.events.push(makeEvent(seed.identities.carol, 1, [['g', 'extrzq'], ['n', 'carol']], `Extra note ${i + 1} for scrolling with enough words to wrap onto more than one line in the notes browser.`, now - 3000 + i * 20));
  }
  // Standard NIP-25 reaction without a g tag and a compact [react:id8:emoji] control are both fetched on Home and in the channel.
  seed.events.push(makeEvent(seed.identities.carol, 7, [['e', seed.ids.chat1], ['p', seed.identities.alice.pk], ['k', '20000']], '👏', now - 100));
  seed.events.push(makeEvent(seed.identities.alice, 20000, [['g', 'u4pruy'], ['n', 'alice']], `[react:${seed.ids.chat2.slice(0, 8)}:😂]`, now - 90));
  await installFakeRelay(page, seed.events);
  await bootFresh(page);
  await expect(page.locator('.home-feed-wrap')).toBeVisible();

  // Home already logs every geohash message from the relay, even before joining any channel.
  await expect(page.locator('.home-msg')).toHaveCount(4, { timeout: 10_000 });
  await expect(page.locator('.home-msg .origin-badge', { hasText: '#u4pruy' })).toHaveCount(3);
  await expect(page.locator('.home-msg .origin-badge', { hasText: '#dr5reg' })).toHaveCount(1);
  await expect(page.locator('.home-msg', { hasText: 'Morning from geohash chat!' }).locator('.reaction-chip', { hasText: '👏' })).toBeVisible({ timeout: 10_000 });
  await expect(page.locator('.home-msg', { hasText: 'hello from the geohash room' }).locator('.reaction-chip', { hasText: '😂' })).toBeVisible({ timeout: 10_000 });
  await expect(page.locator('#home-join-input')).toHaveCount(0);
  await expect(page.locator('.home-feed-wrap .empty-state')).toHaveCount(0);
  await joinChannel(page, 'u4pruy');
  await expect(page.locator('.chat-msg')).toHaveCount(3, { timeout: 10_000 });
  await expect(page.locator('.chat-msg', { hasText: 'Morning from geohash chat!' }).locator('.reaction-chip', { hasText: '👏' })).toBeVisible({ timeout: 10_000 });
  await expect(page.locator('.chat-msg', { hasText: 'hello from the geohash room' }).locator('.reaction-chip', { hasText: '😂' })).toBeVisible({ timeout: 10_000 });
  await page.locator('.footer-nav .nav-btn[aria-label="Home"]').click();
  await expect(page.locator('.top-title')).toHaveText('Home');
  await expect(page.locator('.home-msg')).toHaveCount(4);
  await expect(page.locator('.home-msg .origin-badge', { hasText: '#u4pruy' })).toHaveCount(3);
  await page.locator('.home-msg .origin-badge').first().click();
  await expect(page.locator('.top-title')).toHaveText('#u4pruy');
  await expect(page.locator('.chat-msg')).toHaveCount(3, { timeout: 10_000 });

  // Notes keeps its own scroll position across a channel visit.
  await page.locator('.footer-nav .nav-btn[aria-label="Notes from every geohash"]').click();
  await expect(page.locator('.feed-scroll .msg').first()).toBeVisible({ timeout: 10_000 });
  const scroll = page.locator('.feed-scroll');
  const maxScroll = await scroll.evaluate((el) => Math.round(el.scrollHeight - el.clientHeight));
  expect(maxScroll).toBeGreaterThan(80);
  const target = Math.min(160, maxScroll);
  await scroll.evaluate((el, top) => { el.scrollTop = top; el.dispatchEvent(new Event('scroll')); }, target);
  await expect.poll(async () => Math.round(await scroll.evaluate((el) => el.scrollTop))).toBeGreaterThan(target - 20);
  // Opening a channel from a geohash badge leaves Notes; returning restores the scroll position.
  await page.locator('.origin-badge[data-geohash="u4pruy"]').first().evaluate((el: HTMLElement) => el.click());
  await expect(page.locator('.top-title')).toHaveText('#u4pruy');
  await expect(page.locator('.chat-msg')).toHaveCount(3, { timeout: 10_000 });
  await page.locator('.footer-nav .nav-btn[aria-label="Notes from every geohash"]').click();
  await expect(page.locator('.top-title')).toHaveText('Notes');
  await expect(page.locator('.feed-scroll .msg').first()).toBeVisible({ timeout: 10_000 });
  await expect.poll(async () => Math.round(await page.locator('.feed-scroll').evaluate((el) => el.scrollTop))).toBeGreaterThan(target - 40);
  // Notes did not receive the ephemeral chat messages.
  expect(await page.locator('.feed-scroll').innerText()).not.toContain('Morning from geohash chat!');
  await expect(page.locator('.feed-scroll .chat-msg')).toHaveCount(0);
});
