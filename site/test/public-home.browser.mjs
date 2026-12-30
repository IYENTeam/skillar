// Run against the built site: PRODUCT_URL=http://localhost:4173 node test/public-home.browser.mjs
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
const { chromium } = await import(process.env.PLAYWRIGHT_PATH || 'playwright');
const url = process.env.PRODUCT_URL || 'http://localhost:4173';
const out = process.env.CAPTURE_DIR;
if (out) await mkdir(out, { recursive: true });
const browser = await chromium.launch();
const fixtureUser = {
  sub: 'test-user', email: 'test@example.test', name: 'Test User',
  picture: '', createdAt: 1, lastLogin: 1,
};

async function checkAccountLink(context, viewport, mobile, colorScheme) {
  let user = null;
  await context.route('**/auth/session', route => route.fulfill({ json: { user } }));
  const page = await context.newPage();
  try {
    for (const signedIn of [false, true]) {
      user = signedIn ? fixtureUser : null;
      const label = signedIn ? '대시보드' : '로그인';
      const destination = signedIn ? '/dashboard/' : '/login/';
      for (const hash of ['', '#connect']) {
        const session = page.waitForResponse(response => new URL(response.url()).pathname === '/auth/session');
        await page.goto(new URL(`/${hash}`, url).href);
        await session;
        if (hash) await page.getByRole('heading', { name: '에이전트에 연결', exact: true }).waitFor();
        const nav = page.getByRole('navigation', { name: '주 메뉴' });
        const link = nav.getByRole('link', { name: label, exact: true });
        await link.waitFor();
        await page.evaluate(() => document.fonts.ready);
        assert.equal(await nav.getByRole('link', { name: signedIn ? '로그인' : '대시보드', exact: true }).count(), 0);
        assert.equal(await link.evaluate(el => {
          const { left, right, top, bottom, width, height } = el.getBoundingClientRect();
          const guide = el.previousElementSibling.getBoundingClientRect();
          return width >= 44 && height >= 44 && guide.right <= left &&
            top >= 0 && bottom <= innerHeight && right <= innerWidth &&
            el.contains(document.elementFromPoint((left + right) / 2, (top + bottom) / 2));
        }), true, `account button is in the initial viewport: ${viewport.width} ${hash || '/'} ${label}`);
        if (out) await page.screenshot({ path: `${out}/${viewport.width}-${colorScheme}-${hash ? 'connect' : 'home'}-${signedIn ? 'dashboard' : 'login'}.png` });
        await Promise.all([
          page.waitForURL(target => target.pathname === destination),
          mobile ? link.tap() : link.click(),
        ]);
        console.log('account link', viewport.width, colorScheme, hash || '/', label, 'PASS (mock session)');
      }
    }
  } finally {
    await page.close();
    await context.unroute('**/auth/session');
  }
}
try {
  for (const mobile of [false, true]) for (const colorScheme of ['light', 'dark']) {
    const device = mobile ? '390x844' : '1440x900';
    const viewport = mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 };
    const context = await browser.newContext({ viewport, colorScheme, isMobile: mobile, hasTouch: mobile, locale: 'ko-KR', permissions: ['clipboard-read', 'clipboard-write'] });
    try {
      await checkAccountLink(context, viewport, mobile, colorScheme);
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      const q = id => page.locator(`#${id}`);
      const activate = locator => mobile ? locator.tap() : locator.click();
      const capture = name => out && page.screenshot({ path: `${out}/${device}-${colorScheme}-${name}.png` });
      await page.goto(url);
      await page.evaluate(() => document.fonts.ready);
      await page.locator('.stage .agent').first().waitFor();
      await capture('first-screen');
      assert.equal(await q('heroConnect').evaluate(el => el.getBoundingClientRect().bottom <= innerHeight), true);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), viewport.width);
      await page.keyboard.press('Tab'); // Skip link
      await page.keyboard.press('Tab'); // Home wordmark
      await page.keyboard.press('Tab'); // Header connection link
      const headerLink = page.getByRole('link', { name: '연결 안내', exact: true });
      assert.equal(await headerLink.evaluate(el => el === document.activeElement && getComputedStyle(el).outlineStyle === 'solid'), true);
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => document.activeElement?.id === 'connectTitle');
      assert.equal(new URL(page.url()).hash, '#connect');
      assert.equal(await q('client').locator('option').count(), 6);
      await page.goto(new URL('/#local', url).href);
      await q('localTitle').waitFor();
      await page.goto(url);
      // Seven sections that scroll like a document, and the address button of the last one is reachable by keyboard.
      assert.equal(await page.locator('.stage').count(), 7);
      assert.equal(await page.evaluate(() => [...document.querySelectorAll('.stage')].every((el, i) => Math.round(el.getBoundingClientRect().top + scrollY) === i * innerHeight)), true);
      await q('copy-address').focus();
      await page.waitForFunction(() => document.querySelector('#copy-address').getBoundingClientRect().bottom <= innerHeight);
      await capture('last-section');
      await activate(q('copy-address'));
      await page.waitForFunction(() => document.querySelector('.said').textContent === '복사했어요');
      assert.equal(await page.evaluate(() => navigator.clipboard.readText()), 'https://skillar.sh/mcp');
      await activate(q('backToTop'));
      await page.waitForFunction(() => scrollY === 0);
      await page.emulateMedia({ reducedMotion: 'reduce' });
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
