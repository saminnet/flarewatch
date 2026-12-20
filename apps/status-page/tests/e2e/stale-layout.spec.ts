import { expect } from '@playwright/test';
import { test } from './fixtures';

for (const path of [
  '/history?type=maintenance&monitor=demo_cloudflare_status',
  '/monitors/demo_cloudflare_docs',
]) {
  test(`stale time and controls fit on narrow screens: ${path}`, async ({ page }) => {
    await page.clock.setFixedTime(new Date(Date.now() + 10 * 60_000));
    await page.goto(path);
    const notice = page.getByRole('status').filter({ hasText: 'Data is stale' });
    await expect(notice.locator('time')).toHaveText(/UTC\+9:30/);
    await page.evaluate(() => document.fonts.ready);
    for (const width of [320, 375, 640, 768]) {
      await page.setViewportSize({ width, height: 720 });
      const overflow = await page.evaluate(() => {
        const root = document.documentElement;
        return root.scrollWidth - root.clientWidth;
      });
      expect(overflow).toBeLessThanOrEqual(0);
      expect(await notice.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(
        true,
      );
    }
  });
}
