// Run against the built site with `PLAYWRIGHT_MODULE=<path to playwright/index.mjs> node site/test/search-provider.browser.mjs`.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { once } from 'node:events';
import { extname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const modulePath = process.env.PLAYWRIGHT_MODULE;
const { chromium } = await import(modulePath ? pathToFileURL(resolve(modulePath)).href : 'playwright');
const dist = fileURLToPath(new URL('../dist/', import.meta.url));
const path = '/dashboard/#search-provider';
const key = 'browser-regression-fixture-key';
const user = { sub: 'browser-fixture', name: 'Browser fixture', email: 'fixture@example.com', picture: '', createdAt: 1, lastLogin: 1 };
const skill = { uri: 'skillar://public/fixture/SKILL.md', name: 'Fixture result', description: 'Fixture',
  digest: 'a'.repeat(64), rank: 1, score: 1, matched: [], invocation: 'automatic' };
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
const server = createServer(async (req, res) => {
  const pathname = new URL(req.url, 'http://localhost').pathname;
  try {
    const file = resolve(dist, `.${pathname.endsWith('/') ? `${pathname}index.html` : pathname}`);
    if (!file.startsWith(dist)) throw new Error('Not in build directory');
    const body = await readFile(file);
    res.writeHead(200, { 'content-type': types[extname(file)] ?? 'application/octet-stream' }).end(body);
  } catch {
    res.writeHead(404).end();
  }
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = `http://127.0.0.1:${server.address().port}`;
let browser;
try {
  browser = await chromium.launch({ ...(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : {}) });
  for (const viewport of [{ width: 1280, height: 900 }, { width: 390, height: 844 }]) {
    const page = await browser.newPage({ viewport });
    let configured = false;
    const changes = [];
    await page.route('**/auth/session', route => route.fulfill({ json: { user } }));
    await page.route('**/api/**', async route => {
      const request = route.request();
      switch (new URL(request.url()).pathname) {
        case '/api/skills': return route.fulfill({ json: { revision: 0, skills: [] } });
        case '/api/dashboard/profiles': return route.fulfill({ json: { schemaVersion: 1, ingestEnabled: false, devices: [], profiles: [] } });
        case '/api/devices': return route.fulfill({ json: { devices: [] } });
        case '/api/skills/search-provider': {
          const method = request.method();
          if (method === 'POST') {
            changes.push(request.postDataJSON());
            configured = true;
          } else if (method === 'DELETE') {
            changes.push('DELETE');
            configured = false;
          }
          return route.fulfill({ json: { configured } });
        }
        case '/api/skills/search': return route.fulfill({ json: {
          traceId: 'fixture', query: request.postDataJSON().query, mode: 'discovery', elapsedMs: 1,
          candidates: configured ? [skill] : [],
          ...(!configured ? { abstained: { reason: 'no_overlap', hint: `Configure your search agent provider at https://skillar.sh${path} before searching.` } } : {}),
        } });
        default: return route.fulfill({ status: 404, json: { error: 'not_found' } });
      }
    });
    const settings = page.locator('#search-provider');
    const openFromMenu = async () => {
      if (viewport.width < 1024) await page.getByRole('button', { name: '\uBA54\uB274 \uC5F4\uAE30' }).click();
      await page.locator('#app-navigation nav[aria-label="\uACC4\uC815 \uBA54\uB274"]').locator(`a[href="${path}"]`).click();
      await page.waitForURL(`${origin}${path}`);
      await settings.waitFor({ state: 'visible' });
    };
    const search = async () => {
      const input = page.locator('form[role="search"] input[type="search"]:visible').first();
      await input.fill('fixture');
      await input.press('Enter');
    };
    const notice = page.getByText('\uAC80\uC0C9\uD558\uB824\uBA74 \uAC80\uC0C9 \uD504\uB85C\uBC14\uC774\uB354\uB97C \uBA3C\uC800 \uC124\uC815\uD558\uC138\uC694.', { exact: true });
    await page.goto(`${origin}/skills/`);
    await search();
    await notice.waitFor();
    await openFromMenu();
    await settings.locator('[name="base-url"]').fill('https://provider.example/v1');
    await settings.locator('[name="model"]').fill('fixture');
    await settings.locator('[name="api-key"]').fill(key);
    await settings.locator('button[type="submit"]').click();
    await settings.locator('button[type="button"]').waitFor();
    await settings.locator('a[href="/skills/"]').click();
    await page.waitForURL(`${origin}/skills/`);
    await search();
    await page.getByText('Fixture result', { exact: true }).waitFor();
    assert.equal(await notice.count(), 0);
    await openFromMenu();
    const deleteButton = settings.locator('button[type="button"]');
    await deleteButton.waitFor();
    assert.equal(await settings.locator('[name="api-key"]').inputValue(), '');
    await deleteButton.click();
    await deleteButton.waitFor({ state: 'detached' });
    await settings.locator('a[href="/skills/"]').click();
    await page.waitForURL(`${origin}/skills/`);
    await search();
    await notice.waitFor();
    assert.deepEqual(changes, [{ SKILLAR_SEARCH_BASE_URL: 'https://provider.example/v1',
      SKILLAR_SEARCH_MODEL: 'fixture', SKILLAR_SEARCH_API_KEY: key }, 'DELETE']);
    console.log(`Search provider settings workflow passed at ${viewport.width}px`);
    await page.close();
  }
} finally {
  await browser?.close();
  server.close();
}
