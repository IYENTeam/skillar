// Run from a checkout of c232243 after building site/dist. Set OUT, PLAYWRIGHT_MODULE, and CHROME_BIN.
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
const browser = await chromium.launch({executablePath:process.env.CHROME_BIN});
try {
 console.log('Chromium '+browser.version());
 for (const theme of ['light','dark']) for (const route of ['sessions','dashboard']) for (const width of [390,1440]) {
  const ctx=await browser.newContext({viewport:{width,height:844},colorScheme:theme,serviceWorkers:'block'});
  const page=await ctx.newPage();
  await page.route('**/*', r => new URL(r.request().url()).origin!==origin ? r.abort() : r.request().url().endsWith('/auth/session') ? r.fulfill({json:{user}}) : r.request().url().startsWith(origin+'/api/') ? r.fulfill({json:{schemaVersion:1,ingestEnabled:true,profiles:[],devices:[],packs:[]}}) : r.continue());
  const cdp=await ctx.newCDPSession(page);
  await cdp.send('Network.enable');
  await cdp.send('Network.setCacheDisabled',{cacheDisabled:true});
  await cdp.send('Emulation.setCPUThrottlingRate',{rate:4});
  const events=[];
  cdp.on('Tracing.dataCollected',e=>events.push(...e.value));
  const completed=new Promise(r=>cdp.once('Tracing.tracingComplete',r));
  await cdp.send('Tracing.start',{categories:'devtools.timeline,disabled-by-default-devtools.screenshot,blink.user_timing,loading'});
  await page.goto(origin+`/${route}/`+(route==='dashboard'?'#search-provider':''));
  if (route==='sessions') await page.locator('#dash-management-title').waitFor();
  await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
  const surfaces=await page.evaluate(()=>['.app-topbar','.dashboard-quick-nav'].flatMap(sel=>{
   const el=document.querySelector(sel); if (!el || !el.getClientRects().length) return [];
   const {x,y,width,height}=el.getBoundingClientRect();
   const {backgroundColor,backdropFilter}=getComputedStyle(el,sel==='.app-topbar'?'::before':null);
   return [{sel,x,y,width,height,backgroundColor,backdropFilter}];
  }));
  await cdp.send('Tracing.end');
  await completed;
  const frames=events.filter(e=>e.name==='Screenshot' && e.args?.snapshot).sort((a,b)=>a.ts-b.ts);
  const paints=events.filter(e=>['firstPaint','firstContentfulPaint'].includes(e.name)).map(e=>[e.name,e.ts]);
  assert(frames.length>=2);
  const dir=`${process.env.OUT}/${route}-${width}-${theme}`;
  await mkdir(dir,{recursive:true});
  for (const [i,f] of frames.entries()) await writeFile(`${dir}/${String(i).padStart(2,'0')}.jpg`,Buffer.from(f.args.snapshot,'base64'));
  const info={route,width,theme,surfaces,paints,frames:frames.map(f=>f.ts)};
  console.log(JSON.stringify(info));
  await writeFile(dir+'/timings.json',JSON.stringify(info,null,2)+'\n');
  await ctx.close();
 }
} finally { await browser.close(); server.close(); }
