// Run against the built site: PRODUCT_URL=http://localhost:4173 node test/report-address.browser.mjs
// Mock account and API only. CAPTURE_DIR=… also writes captures at 390 and 1448.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
const { chromium } = await import(process.env.PLAYWRIGHT_PATH || 'playwright');
const origin = new URL(process.env.PRODUCT_URL || 'http://localhost:4173').origin;
const out = process.env.CAPTURE_DIR;
if (out) await mkdir(out, { recursive: true });
const now = Date.now(), seconds = Math.floor(now / 1000);
const user = { sub: 'qa', email: 'qa@example.test', name: 'Test User', picture: '', createdAt: 1, lastLogin: 1 };
const expired = '보존 기간이 지나 기록을 볼 수 없습니다', sessionId = 'mock-session-0001';
const longId = 'mockDevice'.repeat(4);
const source = deviceId => ({ deviceId, sourceDomain: 'mcp', sourceSequence: 7, journalThrough: 70, runtimeSequence: 3,
  capturedAtMs: now, receivedAtMs: now, availability: 'ready' });
// The first device has only expired records. The second one has the session, and a long name because it has no label.
// A select is as wide as its widest option, so a third device has a long source name too.
const profiles = [source('first-device'), source(longId), { ...source('MOCKWIDE'.repeat(5)), sourceDomain: 'mock-source-domain-with-a-long-name' }];
const devices = [['first-device', '작업실 맥북', 9], [longId, null, 5]].map(([deviceId, label, age]) => ({ deviceId, label,
  createdAt: seconds - age * 86400, revokedAt: null, lastUsedAt: null, version: 1, consentVersion: 1, consent: { mode: 'local-only' } }));
const connections = [['오래된 토큰', 'pat', 7], ['새 브라우저 연결', 'oauth', 1], ['중간 토큰', 'pat', 3]].map(([name, kind, age], n) => ({
  connectionId: `12345678-1234-4123-8123-12345678900${n}`, name, kind, scopes: ['skills:read'], recordActivity: true,
  createdAt: seconds - age * 86400, expiresAt: seconds + 86400 * 30, revokedAt: null }));
const row = { sessionId, startedMs: null, firstEventMs: now - 60000, lastEventMs: now - 1000, events: 2, reads: 0, searches: 1, runtime: 'claude-code', skills: [] };
const inputRevision = { sequence: 7, journalThrough: 70, runtimeSequence: 3 };
const parts = new Map(), reports = [];
const cursor = seq => `${'a'.repeat(64)}.1.${seq}`;
/** What one opened report asks for, once each and only of the device that has the session. */
const asked = async page => {
  await page.waitForTimeout(1500);
  assert.deepEqual(reports.map(item => item.kind).sort(), ['session-report', 'sessions', 'trace']);
  assert.ok(reports.every(item => item.mine));
  reports.length = 0;
};
const fixture = async name => JSON.parse(await readFile(new URL(`../../local/dashboard/${name}.json`, import.meta.url), 'utf8'));
const fixtures = await fixture('dev-fixtures'), usage = await fixture('dev-fixtures-usage');
const payloads = {
  trace: [{ ts: now - 60000, kind: 'prompt', detail: { text: '예시 요청문' } }],
  sessions: [{ ...fixtures.sessions[0], id: sessionId, runtime: 'claude-code', startedAt: now - 60000, firstPrompt: '예시 요청문' }],
  stats: { ...fixtures.stats, ...usage.stats },
  flows: { generatedAt: now, from: null, to: null, limit: 20, automated: 'exclude', flows: [], nextCursor: null },
};
let signedIn = true;
function answer(path, body) {
  const mine = body?.profile?.deviceId === longId;
  switch (path) {
    case '/auth/session': return { user };
    case '/api/dashboard/profiles': return { schemaVersion: 1, ingestEnabled: true, devices: devices.map(({ version, ...device }) => device), profiles };
    case '/api/devices': return { devices: devices.map(({ consentVersion, ...device }) => device) };
    case '/api/skills': return { revision: 1, skills: [] };
    case '/api/mcp/connections': return { resource: 'https://skillar.sh/mcp', connections };
    case '/api/dashboard/sessions': return { schemaVersion: 1, sessions: mine ? [row] : [], nextCursor: null, rowsRead: 1 };
    case '/api/dashboard/sessions/count': return { schemaVersion: 1, total: mine ? 1 : 0, rowsRead: 1 };
    case '/api/dashboard/sessions/filter-options': return { schemaVersion: 1, runtimes: mine ? [{ runtime: 'claude-code', sessions: 1 }] : [], rowsRead: 1 };
    case '/api/dashboard/sessions/events': return { schemaVersion: 1, nextCursor: null, rowsRead: 1,
      events: mine ? [{ entityKey: 'e1', kind: 'prompt', timestampMs: now - 60000 }, { entityKey: 'e2', kind: 'search', timestampMs: now - 1000 }] : [] };
    case '/api/changes': return { state: 'ok', head: 4, cursor: cursor(4), changes: [], hasMore: false };
    case '/api/dashboard/reports/result': return parts.get(body.jobId);
    case '/api/dashboard/query': {
      reports.push({ kind: body.query.kind, mine });
      const status = { schemaVersion: 1, jobId: body.requestId, generatedAt: now, sourceCapturedAt: now, sourceReceivedAt: now, inputRevision, analysisVersion: 1, stale: false, pending: false };
      if (!mine) return { ...status, state: 'failed', error: 'report_expired', result: null };
      const payload = payloads[body.query.kind];
      if (payload === undefined) return { ...status, state: 'failed', error: 'report_pressure', result: null };
      const bytes = Buffer.from(JSON.stringify({ generatedAt: now, inputRevision, analysisVersion: 1, coverage: { complete: true }, sourceCapturedAt: now, sourceReceivedAt: now, pending: false, payload }));
      const hash = createHash('sha256').update(bytes).digest('hex');
      parts.set(body.requestId, { index: 0, bytes: bytes.length, hash, body: bytes.toString('base64') });
      return { ...status, state: 'complete', error: null, result: { parts: 1, bytes: bytes.length, hash } };
    }
  }
}
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
async function open(width, path) {
  const context = await browser.newContext({ viewport: { width, height: 900 }, serviceWorkers: 'block' });
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === '/auth/session' && !signedIn) return route.fulfill({ json: { user: null } });
    if (!url.pathname.startsWith('/api/') && url.pathname !== '/auth/session') return route.continue();
    const json = answer(url.pathname, route.request().postDataJSON());
    return json === undefined ? route.fulfill({ status: 404, json: { error: 'not_found' } }) : route.fulfill({ json });
  });
  await context.routeWebSocket('**/api/events/ws**', socket => socket.send(JSON.stringify({ type: 'ready', cursor: cursor(4),
    connectionId: new URL(socket.url()).searchParams.get('connectionId'), expiresAtMs: Date.now() + 300000 })));
  const page = await context.newPage();
  await page.goto(origin + path);
  return page;
}
const capture = async (page, name) => { if (out) { await page.evaluate(() => document.fonts.ready); await page.screenshot({ path: `${out}/${name}.png`, fullPage: true }); } };
const report = page => page.locator('[data-pe-screen="session-detail"]').waitFor();
const failures = [];
const check = async (name, run) => { try { await run(); console.log(`pass ${name}`); } catch (error) { failures.push(name); console.log(`FAIL ${name}: ${error.message.split('\n').slice(0, 6).join(' ')}`); } };
try {
  for (const width of [320, 390, 639, 1448]) await check(`filters ${width}`, async () => {
    const page = await open(width, '/sessions/#/sessions');
    await page.locator('[data-hosted-session]').waitFor();
    await page.getByLabel('출처', { exact: true }).selectOption({ index: 2 });
    await page.locator('.hs-runtime option').nth(1).waitFor({ state: 'attached' });
    await page.evaluate(() => document.fonts.ready);
    const box = await page.evaluate(() => {
      const [a, b] = ['.hs-source select', '.hs-runtime select'].map(s => document.querySelector(s).getBoundingClientRect());
      return { sameLine: Math.abs(a.top - b.top) < 2, apart: a.right <= b.left, inside: b.right <= innerWidth,
        cut: getComputedStyle(document.querySelector('.hs-source select')).textOverflow, scroll: document.documentElement.scrollWidth <= innerWidth,
        widths: [Math.round(a.width), Math.round(b.width)], heights: [a.height, b.height] };
    });
    console.log(width, JSON.stringify(box));
    if (width === 390 || width === 1448) await capture(page, `sessions-filters-${width}`);
    assert.ok(box.sameLine && box.apart && box.inside && box.scroll, 'one line');
    if (width < 768) assert.equal(box.cut, 'ellipsis');
    await page.context().close();
  });
  for (const width of [390, 1448]) {
    await check(`report ${width}`, async () => {
      const page = await open(width, '/sessions/#/sessions');
      await page.locator('[data-hosted-session] a').click();
      const button = page.getByRole('link', { name: '세션 보고서 열기' });
      await button.waitFor();
      assert.equal(reports.length, 0, 'the list asks for no report');
      const [tab] = await Promise.all([page.context().waitForEvent('page'), button.click({ button: 'middle' })]);
      await report(tab);
      await asked(tab);
      await tab.close();
      await button.click();
      await report(page);
      await asked(page);
      await page.reload();
      await report(page);
      await asked(page);
      assert.equal(await page.getByText('세션을 불러오지 못했습니다').count(), 0);
      await capture(page, `report-after-reload-${width}`);
      await page.goBack();
      await button.waitFor();
      await page.goForward();
      await report(page);
      const address = new URL(page.url());
      signedIn = false;
      await page.reload();
      await page.waitForURL(url => url.pathname === '/login/');
      assert.equal(new URL(page.url()).searchParams.get('next'), address.pathname + address.hash);
      signedIn = true;
      await page.context().close();
    });
    await check(`old and unknown addresses ${width}`, async () => {
      reports.length = 0;
      const page = await open(width, `/sessions/#/sessions/${sessionId}`);
      await report(page);
      await asked(page);
      assert.match(page.url(), /[?&]source=/);
      await page.context().close();
      const unknown = await open(width, '/sessions/#/sessions/not-kept-anywhere?source=gone%3Amcp');
      await unknown.getByText('어느 기기의 보고서인지 알 수 없습니다').waitFor();
      assert.equal(await unknown.getByText(expired).count(), 0);
      await unknown.waitForTimeout(500);
      assert.equal(reports.length, 0, 'no report without a device');
      await capture(unknown, `report-unknown-device-${width}`);
      await unknown.getByRole('link', { name: '세션 목록으로 가기' }).click();
      await unknown.locator('[data-hosted-session]').waitFor();
      await unknown.context().close();
    });
  }
  await check('connection order', async () => {
    const page = await open(1448, '/connections/');
    const names = target => target.locator('ul.conns > li.conn.connection-card .connection-row-name');
    await names(page).first().waitFor();
    const newest = ['새 브라우저 연결', '중간 토큰'];
    assert.deepEqual((await names(page).allTextContents()).slice(0, 2), newest);
    await capture(page, 'connections-1448');
    await page.locator('#dashboard-profile > summary').click();
    await page.getByRole('button', { name: '연결 도구', exact: true }).click();
    await page.locator('.connections-filters > summary').click();
    const sort = page.locator('.connections-sort');
    await sort.getByLabel('정렬').selectOption({ label: '이름' });
    await sort.getByRole('button', { name: '내림차순' }).click();
    await sort.getByRole('button', { name: '오름차순' }).waitFor();
    const sorted = await names(page).allTextContents();
    assert.equal(sorted.length, devices.length + connections.length);
    assert.deepEqual(sorted, [...sorted].sort((a, b) => a.localeCompare(b, 'ko', { numeric: true })));
    assert.notDeepEqual(sorted.slice(0, 2), newest);
    await page.setViewportSize({ width: 390, height: 900 });
    await names(page).first().waitFor();
    assert.deepEqual(await names(page).allTextContents(), sorted);
    await sort.getByRole('button', { name: '오름차순' }).click();
    await sort.getByRole('button', { name: '내림차순' }).waitFor();
    assert.deepEqual(await names(page).allTextContents(), [...sorted].reverse());
    await page.context().close();
    const narrow = await open(390, '/connections/');
    await names(narrow).first().waitFor();
    await capture(narrow, 'connections-390');
    assert.deepEqual((await names(narrow).allTextContents()).slice(0, 2), newest);
    await narrow.context().close();
  });
} finally { await browser.close(); }
if (failures.length) { console.log(`failed: ${failures.join(', ')}`); process.exitCode = 1; }
