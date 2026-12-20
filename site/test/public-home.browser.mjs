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
      await q('clientSetup').waitFor({ state: 'hidden' });
      if (mobile) {
        await activate(q('heroMore'));
        assert.equal(new URL(page.url()).hash, '');
        await activate(q('heroClients').getByText('Codex'));
        await q('connectTitle').waitFor();
        assert.equal(await q('client').inputValue(), 'Codex');
        await page.goto(url);
        assert.equal(await q('heroMethods').isHidden(), true);
      }
      await q('homeMenu').focus();
      await page.keyboard.press('Enter');
      await page.keyboard.press('Tab');
      assert.equal(await q('homeMenuPanel').locator('a').first().evaluate(el => el === document.activeElement), true);
      await page.keyboard.press('Escape');
      assert.equal(await q('homeMenu').evaluate(el => el === document.activeElement), true);
      const skill = page.locator('.process-skill');
      await q('demoPause').scrollIntoViewIfNeeded();
      await page.waitForFunction(() => document.querySelector('.process-skill').getAnimations().length > 0);
      await activate(q('demoPause'));
      const frozen = await skill.evaluate(async el => {
        const animation = el.getAnimations()[0];
        await animation.ready;
        assertAnimationPaused(animation);
        return animation.currentTime;
        function assertAnimationPaused(a) { if (a.playState !== 'paused') throw new Error(a.playState); }
      });
      await capture('paused');
      await skill.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
      assert.equal(await skill.evaluate(el => el.getAnimations()[0].currentTime), frozen);
      await activate(q('demoPause'));
      await page.waitForFunction(t => document.querySelector('.process-skill').getAnimations()[0].currentTime > t, frozen);
      await capture('resumed');
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await q('demoPause').waitFor({ state: 'hidden' });
      assert.equal(await skill.evaluate(el => el.getAnimations().length), 0);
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
          return bounds.top >= 64 && bounds.bottom <= innerHeight;
        }, selector);
      }
      await capture('example-receipt');
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), viewport.width);
      assert.deepEqual(errors, []);
      console.log(device, colorScheme, 'PASS');
    } finally { await context.close(); }
  }
} finally { await browser.close(); }
