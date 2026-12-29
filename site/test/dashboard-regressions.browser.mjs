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
        const card = page.locator('.library-card').filter({ hasText: 'Long description fixture' });
        await card.locator('.library-card__reads').getByText('42', { exact: true }).waitFor();
        await page.evaluate(() => document.fonts.ready);
        assert.equal(await card.locator('.library-card__description').textContent(), description);
        const geometry = await card.evaluate(el => {
          const box = el.getBoundingClientRect();
          const values = [...el.querySelectorAll('.library-card__meta code, .library-card__reads b, .library-card__meta time')];
          return { cardFits: box.left >= 0 && box.right <= innerWidth + 1, values: values.map(value => {
            const bounds = value.getBoundingClientRect();
            return { text: value.textContent, fits: bounds.width > 0 && bounds.left >= box.left && bounds.right <= box.right + 1 };
          }) };
        });
        assert.equal(geometry.values.length, 3);
        assert.deepEqual(geometry.values.slice(0, 2).map(value => value.text), ['42', '@aaaaaaaa']);
        assert.ok(geometry.values[2].text.trim());
        assert.ok(geometry.cardFits && geometry.values.every(value => value.fits), JSON.stringify(geometry));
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
  const packDigest = '9c2e51a7'.repeat(8);
  const pack = { schema_version: 1, kind: 'skill-pack', name: 'release', display_name: 'release', description: 'release', scope: 'release',
    members: ['scope', 'investigate', 'verify'].map((phase, index) => ({ phase, selection: 'required', when: phase,
      uri: `skillar://private/${index + 1}2345678-1234-4123-8123-123456789abc/${digest}/SKILL.md` })),
    uri: 'pack://private/release', digest: packDigest, publication_status: 'published',
    created_by: 'qa', created_at: 1, updated_by: 'qa', updated_at: 1 };
  const settings = { ...fixtures,
    '/api/devices': { devices: [{ deviceId: 'qa-device', createdAt: 1, revokedAt: null, label: 'QA laptop', lastUsedAt: null }] },
    '/api/devices/qa-device/consent': { version: 1, consent: { mode: 'local-only' } },
    '/api/dashboard/profiles': { schemaVersion: 1, ingestEnabled: true, devices: [], profiles: [] },
    '/api/skills/search-provider': { configured: false },
    '/api/packs/search': { packs: [pack], totalMatches: 1, offset: 0, limit: 5 } };
  for (const width of [390, 1448]) {
    const page = await browser.newPage({ viewport: { width, height: 844 }, serviceWorkers: 'block' });
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) return route.abort();
      if (url.pathname in settings) return route.fulfill({ json: settings[url.pathname] });
      if (url.pathname.startsWith('/api/')) return route.fulfill({ status: 404, json: { error: 'not_found' } });
      return route.continue();
    });
    await page.goto(`${origin}/dashboard/?view=settings`);
    await page.locator('.device__consent > summary').click();
    // Every corner of a consent card chooses it, not only its title.
    const cards = page.locator('.consent__modes > div');
    assert.equal(await cards.count(), 3);
    for (const [x, y] of [[0.02, 0.5], [0.98, 0.06], [0.98, 0.95]]) for (const index of [1, 2, 0]) {
      const box = await cards.nth(index).boundingBox();
      await cards.nth(index).click({ position: { x: box.width * x, y: box.height * y } });
      assert.ok(await cards.nth(index).locator('input').isChecked(), `card ${index} at ${x},${y}`);
    }
    const shown = page.locator('.private-packs dd code[title]');
    assert.equal(await shown.textContent(), `${packDigest.slice(0, 8)}…`);
    assert.equal(await shown.getAttribute('title'), packDigest);
    await page.goto(`${origin}/connections/`);
    await page.locator('.connection-row').first().waitFor();
    await page.locator('#dashboard-profile > summary').click();
    await page.locator('#open-connections-tools').click();
    const filters = page.locator('.connections-filters');
    await filters.locator('summary').first().click();
    const search = filters.getByPlaceholder('연결 검색');
    await search.fill('nothing');
    await page.locator('.connections-count[title="0개"]').waitFor();
    await search.fill('');
    await page.locator('.connections-count[title="1개"]').waitFor();
    assert.ok(await search.isVisible(), 'clearing the search keeps the filters open');
    console.log(`${width} settings cards, pack digest and connection filters: pass (mock account and API)`);
    await page.close();
  }
} finally {
  await browser.close();
}
