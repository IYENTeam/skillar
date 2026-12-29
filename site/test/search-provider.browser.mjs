// Run against the built site with `PLAYWRIGHT_MODULE=<path to playwright/index.mjs> node site/test/search-provider.browser.mjs`.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, readFile } from 'node:fs/promises';
import { once } from 'node:events';
import { extname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const modulePath = process.env.PLAYWRIGHT_MODULE;
const { chromium } = await import(modulePath ? pathToFileURL(resolve(modulePath)).href : 'playwright');
const dist = fileURLToPath(new URL('../dist/', import.meta.url));
const path = '/dashboard/?view=settings#search-provider';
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
const evidence = process.env.SCREENSHOT_DIR;
if (evidence) await mkdir(evidence, { recursive: true });
const legacyWorker = process.env.LEGACY_WORKER === "1";
let browser;
try {
  browser = await chromium.launch({ ...(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : {}) });
  for (const colorScheme of ['light', 'dark']) for (const viewport of [{ width: 1280, height: 900 }, { width: 390, height: 844 }]) {
    const page = await browser.newPage({ viewport, colorScheme });
    let model;
    let failLookup = true;
    let releaseLookup;
    const blockedLookup = new Promise(resolve => { releaseLookup = resolve; });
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
            model = request.postDataJSON().SKILLAR_SEARCH_MODEL.trim();
          } else if (method === 'DELETE') {
            changes.push('DELETE');
            model = undefined;
          } else if (failLookup) {
            await blockedLookup;
            failLookup = false;
            return route.fulfill({ status: 503, json: { error: 'unavailable' } });
          }
          return route.fulfill({ json: model ? { configured: true, ...(!legacyWorker && { model }) } : { configured: false } });
        }
        case '/api/skills/search': return route.fulfill({ json: {
          traceId: 'fixture', query: request.postDataJSON().query, mode: 'discovery', elapsedMs: 1,
          candidates: model ? [skill] : [],
          ...(!model ? { abstained: { reason: 'no_overlap', hint: `Configure your search agent provider at https://skillar.sh/dashboard/#search-provider before searching.` } } : {}),
        } });
        default: return route.fulfill({ status: 404, json: { error: 'not_found' } });
      }
    });
    const settings = page.locator('#search-provider');
    const openFromMenu = async () => {
      await page.locator('#dashboard-profile summary').click();
      await page.locator('#dashboard-profile nav[aria-label="\uACC4\uC815 \uBA54\uB274"]').locator(`a[href="${path}"]`).click();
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
    const unconfigured = settings.getByText('검색 프로바이더가 설정되지 않았습니다.', { exact: true });
    const storedModel = settings.locator('dl').filter({ hasText: '현재 저장된 모델' });
    const saveButton = settings.getByRole('button', { name: '저장', exact: true });
    const deleteButton = settings.getByRole('button', { name: '설정 삭제', exact: true });
    const keyField = settings.locator('[name="api-key"]');
    const assertConfigured = async () => {
      if (legacyWorker) {
        await settings.getByText('검색 프로바이더가 설정되어 있습니다. 현재 저장된 모델명은 표시할 수 없습니다.').waitFor();
        assert.equal(await storedModel.count(), 0);
        assert.equal(await unconfigured.count(), 0);
      } else {
        await storedModel.getByText('fixture-model', { exact: true }).waitFor();
      }
      await deleteButton.waitFor();
    };
    const capture = async state => {
      if (evidence) await settings.screenshot({ path: resolve(evidence, `${colorScheme}-${viewport.width}-${state}.png`) });
    };
    await settings.getByText('저장된 설정을 확인하는 중입니다.').waitFor();
    assert.equal(await unconfigured.count(), 0);
    releaseLookup();
    await settings.getByRole('alert').getByText('저장된 설정을 읽지 못했습니다.').waitFor();
    assert.equal(await unconfigured.count(), 0);
    await settings.getByRole('button', { name: '설정 다시 읽기' }).click();
    await unconfigured.waitFor();
    assert.equal(await deleteButton.count(), 0);
    assert.equal(await storedModel.count(), 0);
    await capture('unconfigured');
    await settings.locator('[name="base-url"]').fill('https://provider.example/v1');
    await settings.locator('[name="model"]').fill(' fixture-model ');
    await settings.locator('[name="api-key"]').fill(key);
    await keyField.press('Tab');
    const assertFocus = async button => {
      assert.ok(await button.evaluate(el => el.matches(':focus-visible') &&
        getComputedStyle(el).outlineStyle === 'solid' && parseFloat(getComputedStyle(el).outlineWidth) > 0));
    };
    await assertFocus(saveButton);
    await page.keyboard.press('Enter');
    await assertConfigured();
    assert.equal(await keyField.inputValue(), '');
    assert.equal(await unconfigured.count(), 0);
    await capture('saved');
    await settings.locator('a[href="/skills/"]').click();
    await page.waitForURL(`${origin}/skills/`);
    await search();
    await page.getByText('Fixture result', { exact: true }).waitFor();
    assert.equal(await notice.count(), 0);
    await openFromMenu();
    await assertConfigured();
    assert.equal(await keyField.inputValue(), '');
    assert.equal(await deleteButton.locator('svg[aria-hidden="true"]').count(), 1);
    const [saveBox, deleteBox] = await Promise.all([saveButton.boundingBox(), deleteButton.boundingBox()]);
    if (viewport.width === 390) {
      assert.ok(saveBox.height >= 44 && deleteBox.height >= 44);
      assert.ok(deleteBox.y >= saveBox.y + saveBox.height);
    } else {
      assert.equal(saveBox.y, deleteBox.y);
      assert.ok(deleteBox.x >= saveBox.x + saveBox.width);
    }
    // The approved design fills the save button and draws the delete button with a line only.
    const bg = el => getComputedStyle(el).backgroundColor;
    assert.notEqual(await saveButton.evaluate(bg), await keyField.evaluate(bg));
    assert.ok(await deleteButton.evaluate(el => getComputedStyle(el).borderTopStyle === 'solid' &&
      getComputedStyle(el).borderTopColor !== getComputedStyle(el).backgroundColor));
    await keyField.press('Tab');
    await assertFocus(saveButton);
    await page.keyboard.press('Tab');
    await assertFocus(deleteButton);
    await capture('reopened');
    await page.keyboard.press('Enter');
    await unconfigured.waitFor();
    assert.equal(await storedModel.count(), 0);
    assert.equal(await deleteButton.count(), 0);
    assert.equal(await keyField.inputValue(), '');
    await capture('deleted');
    await settings.locator('a[href="/skills/"]').click();
    await page.waitForURL(`${origin}/skills/`);
    await search();
    await notice.waitFor();
    assert.deepEqual(changes, [{ SKILLAR_SEARCH_BASE_URL: 'https://provider.example/v1',
      SKILLAR_SEARCH_MODEL: ' fixture-model ', SKILLAR_SEARCH_API_KEY: key }, 'DELETE']);
    console.log(`Search provider settings workflow passed at ${viewport.width}px (${colorScheme}, ${legacyWorker ? "legacy" : "model-capable"} Worker)`);
    await page.close();
  }
} finally {
  await browser?.close();
  server.close();
}
