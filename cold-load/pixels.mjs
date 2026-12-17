import { pathToFileURL } from 'node:url';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ? pathToFileURL(process.env.PLAYWRIGHT_MODULE).href : 'playwright');
import {readFile,readdir,writeFile} from 'node:fs/promises';
const browser=await chromium.launch({executablePath:process.env.CHROME_BIN});
const page=await browser.newPage();
for(const name of (await readdir(process.cwd())).filter(x=>/^(sessions|dashboard)-/.test(x))){
 const info=JSON.parse(await readFile(`${name}/timings.json`));
 const hashes=[];
 for(let i=0;i<info.frames.length;i++){
  const shot=await readFile(`${name}/${String(i).padStart(2,'0')}.jpg`,'base64');
  hashes.push(await page.evaluate(async ({shot,width,theme,surfaces})=>{
   const img=new Image();img.src='data:image/jpeg;base64,'+shot; await img.decode();
   const c=document.createElement('canvas'); c.width=img.width;c.height=img.height;const g=c.getContext('2d');g.drawImage(img,0,0);
   const expected=theme==='light'?[250,251,246]:[34,39,31];
   return surfaces.map(s=>{
    const scaleX=img.width/width, scaleY=img.height/844;
    const x=Math.ceil((s.x+3)*scaleX),y=Math.ceil((s.y+3)*scaleY);
    const w=Math.floor((Math.min(s.x+s.width,width)-3)*scaleX)-x,h=Math.floor((s.y+s.height-3)*scaleY)-y;
    const a=g.getImageData(x,y,w,h).data;
    let n=0;for(let j=0;j<a.length;j+=4) if(expected.every((v,k)=>Math.abs(a[j+k]-v)<=4)) n++;
    return Math.round(n/(w*h)*1000)/10;
   });
  },{shot,width:info.width,theme:info.theme,surfaces:info.surfaces}));
 }
 console.log(name,JSON.stringify(hashes));
 await writeFile(`${name}/pixels.json`,JSON.stringify(hashes)+'\n');
}
await browser.close();
