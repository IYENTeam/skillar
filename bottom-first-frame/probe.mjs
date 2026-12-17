// Run from the repo root after building site/dist.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import { extname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const modulePath = process.env.PLAYWRIGHT_MODULE;
const { chromium } = await import(modulePath ? pathToFileURL(resolve(modulePath)).href : 'playwright');
const dist = process.cwd() + '/site/dist/';
const user = { sub: 'browser-fixture', name: 'Browser fixture', email: 'fixture@example.com', picture: '', createdAt: 1, lastLogin: 1 };
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
const server = createServer(async (req, res) => {
  const pathname = new URL(req.url, 'http://localhost').pathname;
  try {
    const file = resolve(dist, `.${pathname.endsWith('/') ? `${pathname}index.html` : pathname}`);
    if (!file.startsWith(dist)) throw new Error('Not in build directory');
    let body = await readFile(file);
    if (file.endsWith('.css')) body = body.toString().replace(/@supports\s*\(backdrop-filter:\s*blur\(1px\)\)/g, '@supports (iyen-test-unsupported: invalid)');
    res.writeHead(200, { 'content-type': types[extname(file)] ?? 'application/octet-stream' }).end(body);
  } catch {
    res.writeHead(404).end();
  }
});
server.listen(0, '127.0.0.1');
await once(server, "listening");
const origin = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({executablePath: process.env.CHROME_BIN, args: ['--run-all-compositor-stages-before-draw','--disable-new-content-rendering-timeout']});
const root = await browser.newBrowserCDPSession();
try {
 for (const theme of ['light','dark']) {
  const ctx = await browser.newContext({viewport:{width:390,height:844},colorScheme:theme,serviceWorkers:'block'});
  const dummy=await ctx.newPage();
  const d=await ctx.newCDPSession(dummy);
  const {targetInfo:{browserContextId}}=await d.send('Target.getTargetInfo');
  const pageEvent=ctx.waitForEvent('page');
  await root.send('Target.createTarget',{url:'about:blank',browserContextId,enableBeginFrameControl:true});
  const page=await pageEvent;
  await dummy.close();
  await page.route('**/*', r => new URL(r.request().url()).origin!==origin ? r.abort() : r.request().url().endsWith('/auth/session') ? r.fulfill({json:{user}}) : r.request().url().startsWith(origin+'/api/') ? r.fulfill({json:{schemaVersion:1,ingestEnabled:true,profiles:[],devices:[],packs:[]}}) : r.continue());
  const cdp=await ctx.newCDPSession(page);
  await cdp.send('Network.enable');
  await cdp.send('Network.setCacheDisabled',{cacheDisabled:true});
  await cdp.send('HeadlessExperimental.enable');
  const dir=`${process.env.OUT}/${theme}`;
  await mkdir(dir,{recursive:true});
  const start=performance.now();
  const nav=page.goto(origin+'/sessions/',{waitUntil:'commit'});
  const records=[];
  let prior;
  let found = false;
  for(let i=0;i<200;i++) {
   const elapsed=performance.now()-start;
   const {screenshotData,hasDamage}=await cdp.send('HeadlessExperimental.beginFrame',{screenshot:{format:'png'}});
   const now=await page.evaluate(()=>{
    const el=document.querySelector('.dashboard-quick-nav');
    if (!el || !el.getClientRects().length) return null;
    const {x,y,width,height}=el.getBoundingClientRect();
    const {backgroundColor,backdropFilter,opacity,visibility}=getComputedStyle(el);
    return {x,y,width,height,backgroundColor,backdropFilter,opacity,visibility};
   }).catch(()=>null);
   const rec={i,ms:Math.round(elapsed),hasDamage,screenshot:!!screenshotData,styleAfterFrame:now};
   records.push(rec);
   assert(!hasDamage || screenshotData, 'A changed frame must have a capture');
   if(screenshotData && now && prior) {
    assert(!prior.rec.styleAfterFrame);
    assert(records.slice(prior.rec.i+1,i).every(r=>!r.hasDamage && !r.styleAfterFrame));
    const subsequent = await cdp.send('HeadlessExperimental.beginFrame',{screenshot:{format:'png'}});
    if (subsequent.screenshotData) await writeFile(dir+'/after.png',Buffer.from(subsequent.screenshotData,'base64'));
    await writeFile(dir+'/before.png',Buffer.from(prior.data,'base64'));
    await writeFile(dir+'/first.png',Buffer.from(screenshotData,'base64'));
    await writeFile(dir+'/frames.json',JSON.stringify({chromium:browser.version(),theme,previousCapture:prior.rec,firstCandidate:rec,records},null,2)+'\n');
    console.log(theme,prior.rec,rec);
    found = true;
    break;
   }
   if(screenshotData) prior={rec,data:screenshotData};
   await new Promise(r=>setTimeout(r,16));
  }
  assert(found, 'No first visible frame captured');
  await nav;
  await ctx.close();
 }
} finally { await browser.close(); server.close(); }
