// Run against the built site: PRODUCT_URL=http://localhost:4173 node test/dashboard-regressions.browser.mjs
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
const { chromium } = await import(process.env.PLAYWRIGHT_PATH || 'playwright');
const origin = new URL(process.env.PRODUCT_URL || 'http://localhost:4173').origin;
const out = process.env.CAPTURE_DIR;
if (out) await mkdir(out, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
const user = { sub: 'qa', email: 'qa@example.test', name: 'Test User', picture: '', createdAt: 1, lastLogin: 1 };
const skillId = '12345678-1234-4123-8123-123456789abc';
const digest = 'a'.repeat(64);
const description = 'A long description for the mobile row. '.repeat(5) + 'Unbroken'.repeat(65);
const disabledText = '이 환경에서는 활동 기능이 꺼져 있습니다.';
const source = { deviceId: 'qa-device', sourceDomain: 'fixture', sourceSequence: 7, journalThrough: 70,
  runtimeSequence: 3, capturedAtMs: Date.now(), receivedAtMs: Date.now(), availability: 'ready' };
let activityError = 'activity_disabled';
let showUsage = false;
const fixtures = {
  '/auth/session': { user },
  '/api/skills': { revision: 1, skills: [{ skillId, name: 'Long description fixture', description, head: { digest, revision: 1 }, updatedAt: Date.now() - 3600000 }] },
  '/api/dashboard/skill-usage': { schemaVersion: 1, coverage: 'current', rows: [{
    skillUri: `skill://private/${skillId}/${digest}/SKILL.md`, agent: 'claude-code', reads: 42, exposures: 43,
  }] },
  '/api/mcp/connections': { resource: 'https://skillar.sh/mcp', connections: [{ connectionId: skillId, name: 'QA browser approval', kind: 'oauth', scopes: ['skills:read'], recordActivity: false, createdAt: 1, expiresAt: Math.floor(Date.now() / 1000) + 86400, revokedAt: null }] },
};
try {
  for (const width of [390, 1448]) for (const colorScheme of ['light', 'dark']) {
    const page = await browser.newPage({ viewport: { width, height: 844 }, colorScheme, serviceWorkers: 'block' });
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) return route.abort();
      if (url.pathname in fixtures) return route.fulfill({ json: fixtures[url.pathname] });
      if (url.pathname === '/api/dashboard/profiles' && showUsage) {
        return route.fulfill({ json: { schemaVersion: 1, ingestEnabled: false, devices: [], profiles: [source] } });
      }
      if (['/api/devices', '/api/dashboard/profiles'].includes(url.pathname)) {
        return route.fulfill({ status: 404, json: { error: activityError } });
      }
      if (url.pathname.startsWith('/api/')) return route.fulfill({ status: 404, json: { error: 'not_found' } });
      return route.continue();
    });
    for (const path of ['skills', 'dashboard', 'sessions', 'connections']) {
      showUsage = path === 'skills';
      await page.goto(`${origin}/${path}/`);
      if (path === 'skills') {
        const row = page.locator('.skills-table-main tr').filter({ hasText: 'Long description fixture' });
        await row.locator('[data-column="usage"]').getByText('42', { exact: true }).waitFor();
        await page.evaluate(() => document.fonts.ready);
        assert.equal(await row.locator('.skill-table-description').textContent(), description);
        const geometry = await row.evaluate(el => {
          const table = el.closest('table').getBoundingClientRect();
          const scroll = el.closest('.ui-table-scroll').getBoundingClientRect();
          const values = [...el.querySelectorAll('[data-column="version"] code, [data-column="usage"] .skill-table-cell > :last-child, [data-column="updated"] time')];
          return { tableFits: table.right <= scroll.right + 1, values: values.map(value => {
            const bounds = value.getBoundingClientRect();
            return { text: value.textContent, fits: bounds.width > 0 && bounds.left >= scroll.left && bounds.right <= Math.min(innerWidth, scroll.right) + 1 };
          }) };
        });
        assert.equal(geometry.values.length, 3);
        assert.deepEqual(geometry.values.slice(0, 2).map(value => value.text), ['@aaaaaaaa', '42']);
        assert.ok(geometry.values[2].text.trim());
        assert.ok(geometry.tableFits && geometry.values.every(value => value.fits), JSON.stringify(geometry));
      } else {
        await page.getByText(disabledText, { exact: path !== 'connections' }).waitFor();
        assert.equal(await page.getByText('해당 기기가 이 계정에 더 이상 없습니다.').count(), 0);
        if (path === 'connections') await page.locator('.connections-count[title="1개"]').waitFor();
      }
      const menu = page.locator('#dashboard-profile');
      const trigger = menu.locator(':scope > summary');
      await trigger.focus();
      await page.keyboard.press('Enter');
      assert.ok(await menu.evaluate(el => el.open));
      const item = menu.getByRole('link', { name: '기기 관리', exact: true });
      await item.focus();
      assert.ok(await item.evaluate(el => el === document.activeElement));
      await page.keyboard.press('Escape');
      assert.equal(await menu.evaluate(el => el.open), false);
      assert.ok(await trigger.evaluate(el => el === document.activeElement));
      if (out && colorScheme === 'light') await page.screenshot({ path: `${out}/${path}-${width}.png`, fullPage: true });
      console.log(`${width} ${colorScheme} ${path}: pass (mock account and API)`);
    }
    if (width === 390 && colorScheme === 'light') {
      activityError = 'not_found';
      await page.goto(`${origin}/dashboard/`);
      await page.getByText('활동 지표를 불러오지 못했습니다.', { exact: false }).waitFor();
      assert.equal(await page.getByText(disabledText, { exact: true }).count(), 0);
      activityError = 'activity_disabled';
    }
    await page.close();
  }
} finally {
  await browser.close();
}
