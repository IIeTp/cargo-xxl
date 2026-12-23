// Exercise the real dialog with a slow, synthetic settings response, no credentials.
const {chromium,firefox}=require('playwright');
const assert=require('node:assert/strict');
const path=require('node:path');
const origin='http://127.0.0.1:18770';
const video=process.env.SETTINGS_VIDEOS;
const state={version:1,orders:[],saved:{},loads:{},membership:{},recipients:[],payments:[],delivery:{},ledger:[],bankLinks:{}};
for(let i=0;i<24;i++){
 const id='261105-'+String(10000000000000+i);
 state.orders.push(['2026-11-05 13:15:00',id,'Тестовый товар '+i,'','PDD','',1,2350,'ZTO','TEST700000'+i,'sample/1.png']);
 state.saved[id]={cost:1200,currency:'BYN'}
}
const failures=[];
async function check(browser,width,superUser){
 const mobile=width===390,chrome=browser.browserType()===chromium;
 const viewport={width,height:mobile?844:900};
 const label=[browser.browserType().name(),width,superUser?'owner':'shared'].join('-');
 const record=video&&chrome&&superUser;
 const ctx=await browser.newContext({viewport,hasTouch:mobile,isMobile:mobile&&chrome,
  recordVideo:record?{dir:video,size:viewport}:undefined});
 const page=await ctx.newPage();
 page.setDefaultTimeout(7000);
 page.on('pageerror',err=>failures.push(label+' '+err.message));
 if(chrome){
  const cdp=await ctx.newCDPSession(page);
  await cdp.send('Network.setCacheDisabled',{cacheDisabled:true});
  await cdp.send('Network.emulateNetworkConditions',{offline:false,latency:563,downloadThroughput:180000,uploadThroughput:84375});
  if(mobile)await cdp.send('Emulation.setCPUThrottlingRate',{rate:4});
  await page.addInitScript(()=>{
   window.shifts=[];
   new PerformanceObserver(list=>{
    for(const entry of list.getEntries())window.shifts.push({t:entry.startTime,score:entry.value,input:entry.hadRecentInput,
     nodes:entry.sources.map(s=>s.node?.id||s.node?.parentElement?.id||s.node?.nodeName)})
   }).observe({type:'layout-shift',buffered:true})
  });
 }
 let release;
 const response=new Promise(resolve=>{release=resolve});
 await page.route('**/*',r=>{
  const url=new URL(r.request().url());
  if(url.hostname==='img.pddpic.com')return r.fulfill({contentType:'image/svg+xml',body:'<svg xmlns="http://www.w3.org/2000/svg" width="72" height="72"/>'});
  if(url.origin!==origin)return r.abort();
  if(url.pathname==='/')return r.fulfill({path:path.resolve(__dirname,'../public/index.html'),contentType:'text/html; charset=utf-8'});
  if(url.pathname==='/api/state')return r.fulfill({json:{...state,account:{space:'test',login:'demo',super:superUser}}});
  if(url.pathname==='/api/ai/settings')return response.then(()=>r.fulfill({json:{hasKey:superUser,admins:[],granted:!superUser,shared:!superUser,
   endpoint:'https://api.cloudflare.com/client/v4/accounts/'+'0'.repeat(32)+'/ai/v1/chat/completions',
   model:'@cf/qwen/qwen3.8-27b',prompt:'Тест',reasoning:'off'}}));
  failures.push(label+' unexpected '+url.pathname);return r.abort()
 });
 try{
  await page.goto(origin+'/#orders',{waitUntil:'networkidle'});
  const el=id=>page.locator('#'+id);
  await el('accountMenu').waitFor();
  await page.evaluate(async()=>{await document.fonts.ready;
   const frame=document.getElementById('pageScroll');
   (frame.clientHeight?frame:window).scrollTo(0,320)
  });
  if(record)await page.waitForTimeout(3000);
  const position=ids=>page.evaluate(names=>[scrollY+document.getElementById("pageScroll").scrollTop,...names.flatMap(id=>{
   const rect=document.getElementById(id).getBoundingClientRect();
   return [rect.x,rect.y,rect.width]
  })],ids);
  const background=['accountMenu','rows'],dialog=['settingsDialog','closeSettings','accountLogin'];
  const before=await position(background);
  // Use the visible sticky button directly. Locator.click can scroll it to its original position.
  const icon=await el('accountMenu').boundingBox();
  const pointer=mobile?page.touchscreen:page.mouse;
  const center=[icon.x+icon.width/2,icon.y+icon.height/2];
  if(mobile)await pointer.tap(...center);else await pointer.click(...center);
  await el('settingsDialog').waitFor();
  const during=await position(background),loading=await position(dialog);
  if(record)await page.waitForTimeout(700);
  release();
  await page.waitForFunction(()=>document.getElementById('aiPrompt').value==='Тест');
  const ready=await position(dialog);
  const stable=(name,a,b)=>{
   const delta=Math.max(...a.map((v,i)=>Math.abs(v-b[i])));
   console.log(label,name,delta+'px',a.join(','),'->',b.join(','));
   if(delta>1)failures.push(label+' '+name+' '+delta+'px')
  };
  stable('background',before,during);stable('settings',loading,ready);
  if(record)await page.waitForTimeout(700);
  if(superUser){
   await el('grantsTab').click();stable('grants',ready,await position(dialog));
   await el('modelTab').click()
  }
  await el('closeSettings').click();
  await el('settingsDialog').waitFor({state:'hidden'});
  stable('closed',before,await position(background));
  if(record)await page.waitForTimeout(500);
  if(chrome)console.log(label,'layout-shift',JSON.stringify(await page.evaluate(()=>window.shifts)))
 }finally{
  release();await ctx.close();
  if(record){await page.video().saveAs(path.join(video,label+'.webm'));await page.video().delete()}
 }
}
(async()=>{
 for(const engine of [chromium,firefox]){
  const browser=await engine.launch(engine===chromium?{ignoreDefaultArgs:['--hide-scrollbars']}:undefined);
  try{for(const width of [1440,390])for(const owner of [true,false])await check(browser,width,owner)}
  finally{await browser.close()}
 }
 assert.deepEqual(failures,[])
})().catch(err=>{console.error(err);process.exitCode=1});
