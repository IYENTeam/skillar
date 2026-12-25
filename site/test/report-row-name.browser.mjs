// Run against the built site: PRODUCT_URL=http://localhost:4173 node test/report-row-name.browser.mjs
// Mock account and API only. CAPTURE_DIR=… also writes captures at 390 and 1448.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
const { chromium } = await import(process.env.PLAYWRIGHT_PATH || 'playwright');
const origin = new URL(process.env.PRODUCT_URL || 'http://localhost:4173').origin;
const out = process.env.CAPTURE_DIR;
if (out) await mkdir(out, { recursive: true });
const now = Date.now(), sessionId = 'mock-session-0001', digest = 'a'.repeat(64);
const names = ['code-check', 'release-notes-and-changelog', 'long-name-that-does-not-fit-into-one-row-of-the-event-list-x', 'review-operations-delivery'];
const long = names[2];
assert.deepEqual(names.map(name => name.length), [10, 27, 60, 26]);
const id = n => `12345678-1234-4123-8123-12345678900${n}`, uri = n => `skill://private/${id(n)}/${digest}/SKILL.md`;
const at = n => now - 900000 + n * 65000;
// Every name twice in a row: two long neighbours are where the names overlapped.
const steps = [{ ts: at(0), kind: 'prompt', summary: '예시 요청문', detail: { kind: 'prompt', text: '예시 요청문' } },
  { ts: at(0) + 1000, kind: 'search', summary: 'search "release notes" -> 1 candidates in 3 ms', detail: { kind: 'search', eventId: 'search',
    traceId: 't', query: 'release notes', mode: 'automatic', candidates: [], chosen: [], elapsedMs: 3, total: 1 } },
  ...[0, 0, 1, 1, 2, 2, 3, 3].map((n, index) => ({ ts: at(index + 1), kind: 'load', summary: `load ${digest} (${uri(n)}) @aaaaaaaa`,
    detail: { kind: 'load', eventId: `load-${index}`, uri: uri(n), loadId: `load-${index}`, manifestDigest: `sha256:${digest}` } })),
  { ts: at(10), kind: 'read_file', summary: `read ${uri(2)} (10 bytes)`, detail: { kind: 'read_file', eventId: 'file', skillUri: uri(2),
    uri: `skill://private/${id(2)}/${digest}/references/a-long-reference-file-name.md`, bytes: 10 } }];
const inputRevision = { sequence: 7, journalThrough: 70, runtimeSequence: 3 };
const fixture = async name => JSON.parse(await readFile(new URL(`../../local/dashboard/${name}.json`, import.meta.url), 'utf8'));
const fixtures = await fixture('dev-fixtures'), usage = await fixture('dev-fixtures-usage');
const payloads = { trace: steps, stats: { ...fixtures.stats, ...usage.stats },
  sessions: [{ ...fixtures.sessions[0], id: sessionId, runtime: 'claude-code', startedAt: at(0), firstPrompt: '예시 요청문' }],
  flows: { generatedAt: now, from: null, to: null, limit: 20, automated: 'exclude', flows: [], nextCursor: null } };
const parts = new Map();
function answer(path, body) {
  switch (path) {
    case '/auth/session': return { user: { sub: 'qa', email: 'qa@example.test', name: 'Test User', picture: '', createdAt: 1, lastLogin: 1 } };
    case '/api/dashboard/profiles': return { schemaVersion: 1, ingestEnabled: true, devices: [], profiles: [{ deviceId: 'mock-device', sourceDomain: 'mcp',
      sourceSequence: 7, journalThrough: 70, runtimeSequence: 3, capturedAtMs: now, receivedAtMs: now, availability: 'ready' }] };
    case '/api/devices': return { devices: [] };
    case '/api/skills': return { revision: 1, skills: names.map((name, n) => ({ skillId: id(n), name, description: '', head: { digest, revision: 1 }, updatedAt: now })) };
    case '/api/dashboard/reports/result': return parts.get(body.jobId);
    case '/api/dashboard/query': {
      const status = { schemaVersion: 1, jobId: body.requestId, generatedAt: now, sourceCapturedAt: now, sourceReceivedAt: now, inputRevision, analysisVersion: 1, stale: false, pending: false };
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
const failures = [];
try {
  for (const width of [390, 1448]) {
    const page = await browser.newPage({ viewport: { width, height: 900 }, serviceWorkers: 'block' });
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) return route.abort();
      if (!url.pathname.startsWith('/api/') && url.pathname !== '/auth/session') return route.continue();
      const json = answer(url.pathname, route.request().postDataJSON());
      return json === undefined ? route.fulfill({ status: 404, json: { error: 'not_found' } }) : route.fulfill({ json });
    });
    await page.goto(`${origin}/sessions/#/sessions/${sessionId}?source=mock-device%3Amcp`);
    await page.locator('.trace-event-row__skill', { hasText: long }).first().waitFor();
    await page.evaluate(() => document.fonts.ready);
    if (out) await page.screenshot({ path: `${out}/report-rows-${width}.png`, fullPage: true });
    const seen = await page.evaluate(() => {
      const box = node => { const r = node.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right }; };
      const text = node => { const s = getComputedStyle(node); return `${s.fontSize} ${s.lineHeight} ${s.fontWeight}`; };
      return { scroll: document.documentElement.scrollWidth - innerWidth, search: box(document.querySelector('button[data-event-kind="search"]')),
        rows: [...document.querySelectorAll('button.trace-event-row')].map(row => {
          const name = row.querySelector('.trace-event-row__skill'), other = row.querySelector('.trace-event-row__summary');
          return { kind: row.dataset.eventKind, row: box(row), label: text(row.querySelector('.trace-event-row__kind')), time: box(row.querySelector('time')), summary: box(other), ...(name && {
            name: { ...box(name), text: name.textContent, title: name.title, style: text(name), cut: name.scrollWidth > name.clientWidth, overflow: getComputedStyle(name).textOverflow } }) };
        }) };
    });
    const check = (label, run) => { try { run(); console.log(`pass ${width} ${label}`); } catch (error) { failures.push(`${width} ${label}`); console.log(`FAIL ${width} ${label}: ${error.message.split('\n').slice(0, 6).join(' ')}`); } };
    const named = seen.rows.filter(row => row.name), loads = named.filter(row => row.kind === 'load');
    check('every row is there', () => assert.deepEqual([loads.length, named.length], [8, 9]));
    check('no horizontal scroll', () => assert.ok(seen.scroll <= 0, `${seen.scroll} px`));
    check('names are as large as the label beside them', () => { for (const row of named) assert.equal(row.name.style, row.label); });
    check('read rows are as high as a search row', () => { const high = seen.search.bottom - seen.search.top;
      if (width === 390) assert.equal(high, 44);
      for (const { row } of named) assert.equal(row.bottom - row.top, high); });
    check('names stay inside their row', () => { for (const { name, row, time } of named) {
      assert.ok(name.top >= row.top && name.bottom <= row.bottom, `${name.text}: ${name.bottom - name.top} px in ${row.bottom - row.top} px`);
      assert.ok(name.right <= time.left && name.left >= row.left, name.text);
    } });
    check('neighbours do not overlap', () => { for (const [index, row] of seen.rows.slice(1).entries()) {
      const before = seen.rows[index];
      assert.ok(row.row.top >= before.row.bottom - 0.5);
      if (row.name && before.name) assert.ok(row.name.top >= before.name.bottom, `${before.name.text}: ${before.name.bottom - row.name.top} px`);
    } });
    check('the full name is in the title', () => { for (const { name } of named) assert.equal(name.title.split('\n')[0], name.text); });
    check('a read row gives its room to the name', () => { for (const { name, summary } of loads) {
      assert.equal(summary.right - summary.left, 0);
      assert.equal(name.cut, name.text === long, `${name.text}: ${name.right - name.left} px`);
      assert.equal(name.overflow, 'ellipsis');
    } });
    check('a file row still shows its file', () => { const { name, summary } = named.at(-1);
      assert.ok(summary.right - summary.left > 40 && summary.right <= name.left, JSON.stringify({ name, summary })); });
    for (const name of [long, 'review-operations-delivery']) {
      await page.locator('.trace-event-row__skill', { hasText: name }).first().click();
      const opened = page.locator('.tl__name', { hasText: name }).locator('visible=true').first();
      await opened.waitFor();
      const whole = await opened.evaluate(node => ({ cut: node.scrollWidth > node.clientWidth && getComputedStyle(node).overflow !== 'visible',
        right: node.getBoundingClientRect().right, scroll: document.documentElement.scrollWidth - innerWidth }));
      check(`the opened event shows all of ${name.slice(0, 12)}…`, () => assert.ok(!whole.cut && whole.right <= width && whole.scroll <= 0, JSON.stringify(whole)));
      if (out && name === long) await page.screenshot({ path: `${out}/report-opened-${width}.png`, fullPage: true });
      await page.keyboard.press('Escape');
    }
    await page.close();
  }
} finally { await browser.close(); }
if (failures.length) { console.log(`failed: ${failures.join(', ')}`); process.exitCode = 1; }
