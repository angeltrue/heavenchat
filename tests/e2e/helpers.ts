import { expect, type Locator, type Page } from '@playwright/test';

export function isCompact(page: Page): boolean {
  return (page.viewportSize()?.width ?? 1200) <= 900;
}

export async function bootFresh(page: Page): Promise<void> {
  await page.goto('/');
  await expect(page.locator('.app-shell')).toBeVisible({ timeout: 10_000 });
}

export async function openSettings(page: Page, tab?: string): Promise<void> {
  await page.locator('.footer-nav .nav-btn[aria-label="Settings"]').click();
  await expect(page.locator('.settings-panel')).toBeVisible();
  if (tab) await page.locator('.settings-tab', { hasText: tab }).click();
}

/** Ensure a collapsible settings section is open. */
export async function openFold(page: Page, fold: 'keys' | 'remote' | 'extension' | 'words' | 'blocked' | 'pow'): Promise<void> {
  const details = page.locator(`details.settings-fold[data-fold="${fold}"]`);
  await expect(details).toBeVisible();
  const isOpen = await details.evaluate((el) => (el as HTMLDetailsElement).open);
  if (!isOpen) await details.locator('summary').click();
  await expect(details).toHaveAttribute('open', '');
}

/** Enter INSERT via the mode button (clicking the input line must not enter INSERT). */
export async function enterInsert(page: Page): Promise<void> {
  const chip = page.locator('.mode-chip');
  const mode = await chip.innerText();
  if (mode.includes('COMMAND')) {
    await page.keyboard.press('Escape');
    await expect(chip).toContainText('NORMAL');
  } else if (mode.includes('INSERT')) {
    // Blur exits INSERT back to NORMAL; wait for the async blur handler to settle.
    await page.locator('.top-title').click();
    await expect(chip).toContainText('NORMAL');
  }
  await page.locator('.mode-chip').click();
  await expect(chip).toContainText('INSERT');
  await expect(page.locator('#composer-input')).toBeFocused();
}

export async function dismissToast(page: Page): Promise<void> {
  const close = page.locator('.toast-close');
  if (await close.count()) await close.first().click();
}

/** Paste an existing secret key in Settings > account and wait for the rebuilt session. */
export async function switchIdentity(page: Page, nsec: string, expectedName?: string): Promise<void> {
  await openSettings(page, 'account');
  await openFold(page, 'keys');
  await page.locator('#identity-key-input').fill(nsec);
  await page.getByRole('button', { name: /use this key/i }).click();
  await expect(page.locator('.settings-panel')).toHaveCount(0, { timeout: 10_000 });
  await expect(page.locator('.app-shell')).toBeVisible({ timeout: 10_000 });
  if (expectedName) await expect(page.locator('.mini-name')).toHaveText(new RegExp(`^${expectedName}#[0-9a-f]{4}$`), { timeout: 10_000 });
  await dismissToast(page);
}

/** Open the message action menu from a row's ⋯ trigger. */
export async function openMessageMenu(row: Locator): Promise<void> {
  await row.locator('.msg-more').click();
}

/** Join a geohash channel through the footer Join control (works with touch and keyboard). */
export async function joinChannel(page: Page, geohash: string): Promise<void> {
  await page.locator('.footer-nav .nav-btn[aria-label="Join a geohash channel"]').click();
  await expect(page.locator('.mode-chip')).toContainText('COMMAND');
  await page.keyboard.type(geohash);
  await page.keyboard.press('Enter');
  await expect(page.locator('.top-title')).toHaveText(`#${geohash}`);
  await expect(page.locator('.mode-chip')).toContainText('NORMAL');
}
