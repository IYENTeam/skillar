// Run against the built site: PRODUCT_URL=http://localhost:4173 node test/public-home.browser.mjs
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
const { chromium } = await import(process.env.PLAYWRIGHT_PATH || 'playwright');
const url = process.env.PRODUCT_URL || 'http://localhost:4173';
const out = process.env.CAPTURE_DIR;
if (out) await mkdir(out, { recursive: true });
const browser = await chromium.launch();
try {
  for (const mobile of [false, true]) for (const colorScheme of ['light', 'dark']) {
    const device = mobile ? '375x812' : '1440x900';
    const viewport = mobile ? { width: 375, height: 812 } : { width: 1440, height: 900 };
    const context = await browser.newContext({ viewport, colorScheme, isMobile: mobile, hasTouch: mobile, locale: 'ko-KR', permissions: ['clipboard-read', 'clipboard-write'] });
    try {
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      const q = id => page.locator(`#${id}`);
      const activate = locator => mobile ? locator.tap() : locator.click();
      const capture = name => out && page.screenshot({ path: `${out}/${device}-${colorScheme}-${name}.png` });
      await page.goto(url);
      await page.evaluate(() => document.fonts.ready);
      await page.locator('.example-art').evaluate(img => img.decode());
      if (out) {
        await capture('first-screen');
        await page.screenshot({ path: `${out}/${device}-${colorScheme}-full-page.png`, fullPage: true });
      }
      assert.equal(await q('heroConnect').evaluate(el => el.getBoundingClientRect().bottom <= innerHeight), true);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), viewport.width);
      await page.keyboard.press('Tab'); // Skip link
      await page.keyboard.press('Tab'); // Home wordmark
      await page.keyboard.press('Tab'); // Header connection link
      const headerLink = page.getByRole('link', { name: '연결 안내', exact: true });
      assert.equal(await headerLink.evaluate(el => el === document.activeElement && getComputedStyle(el).outlineStyle === 'solid'), true);
      await page.keyboard.press('Enter');
      await q('connectTitle').waitFor();
      assert.equal(new URL(page.url()).hash, '#connect');
      await page.goto(url);
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await activate(page.getByRole('link', { name: '사용 흐름' }));
      await page.waitForFunction(() => document.activeElement?.id === 'processTitle');
      const demo = q('landingDemo');
      const summary = demo.locator('summary');
      await summary.focus();
      await page.keyboard.press('Enter');
      await demo.getByText('화면 예시예요.').waitFor();
      await activate(summary);
      await demo.getByText('화면 예시예요.').waitFor({ state: 'hidden' });
      await activate(q('backToTop'));
      await page.waitForFunction(() => scrollY === 0 && document.activeElement?.id === 'homeTitle');
      await activate(page.getByRole('link', { name: '연결 안내 보기' }));
      await q('connectTitle').waitFor();
      assert.equal(new URL(page.url()).hash, '#connect');
      await page.goto(url);
      await activate(q('heroConnect'));
      await q('connectTitle').waitFor();
      assert.equal(new URL(page.url()).hash, '#connect');
      await q('client').selectOption('Cursor');
      await activate(q('copy'));
      await page.waitForFunction(() => document.querySelector('#copyStatus').textContent.includes('복사했어요'));
      const clipboard = await page.evaluate(() => navigator.clipboard.readText());
      assert.deepEqual(JSON.parse(clipboard), { mcpServers: { skillar: { url: 'https://skillar.sh/mcp' } } });
      await activate(q('connectHelp'));
      await q('connectStatus').waitFor();
      await activate(q('resetSetup'));
      assert.equal(await q('client').inputValue(), 'Cursor');
      await activate(q('connected'));
      await q('readTitle').waitFor();
      await activate(q('readExample').locator('summary'));
      for (const selector of ['.receipt-example', '.receipt-proof']) {
        const loc = q('readExample').locator(selector);
        await loc.waitFor();
        await page.waitForFunction(sel => {
          const bounds = document.querySelector(sel).getBoundingClientRect();
          return bounds.top >= 0 && bounds.bottom <= innerHeight;
        }, selector);
      }
      await capture('example-receipt');
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), viewport.width);
      assert.deepEqual(errors, []);
      console.log(device, colorScheme, 'PASS');
    } finally { await context.close(); }
  }
} finally { await browser.close(); }
