// Exercise the real dialog with a slow, synthetic settings response, no credentials.
const {chromium,firefox}=require('playwright');
const assert=require('node:assert/strict');
const path=require('node:path');
const origin='http://127.0.0.1:18770';
const video=process.env.SETTINGS_VIDEOS;
const state={version:1,orders:[],saved:{},loads:{},membership:{},recipients:[],payments:[],delivery:{},ledger:[],bankLinks:{}};
for(let i=0;i<52;i++){
 const id='261105-'+String(10000000000000+i);
 state.orders.push(['2026-11-05 13:15:00',id,'Тестовый товар '+i,'','PDD '+i,'',1,2350,'ZTO','TEST700000'+i,'sample/1.png']);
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
 let release,registration=false;
 const batches=[];
 const response=new Promise(resolve=>{release=resolve});
 await page.route('**/*',r=>{
  const url=new URL(r.request().url());
  if(url.hostname==='img.pddpic.com')return r.fulfill({contentType:'image/svg+xml',body:'<svg xmlns="http://www.w3.org/2000/svg" width="72" height="72"/>'});
  if(url.origin!==origin)return r.abort();
  if(url.pathname==='/')return r.fulfill({path:path.resolve(__dirname,'../public/index.html'),contentType:'text/html; charset=utf-8'});
  if(url.pathname==='/api/state')return r.fulfill({json:{...state,account:{space:'test',login:'demo',super:superUser,granted:!superUser,aiReady:true,aiBatchSize:50}}});
  if(url.pathname==='/api/ai/translate'){
   batches.push(r.request().postDataJSON().items);
   return r.fulfill({json:{job:String(batches.length)}})
  }
  if(url.pathname==='/api/ai/result'){
   const rows=batches[Number(r.request().postDataJSON().job)-1];
   return r.fulfill({json:{items:Object.fromEntries(rows.map((_,i)=>['p'+(i+1),{title:'Лампа',variant:''}]))}})
  }
  if(url.pathname==='/api/registration'&&superUser){
   assert.equal(r.request().method(),'POST');
   assert.equal(r.request().headers()['x-cargo-space'],'test');
   assert.deepEqual(r.request().postDataJSON(),{enabled:!registration});
   registration=!registration;
   return r.fulfill({json:{enabled:registration}})
  }
  if(url.pathname==='/api/ai/settings')return response.then(()=>r.fulfill({json:{hasKey:superUser,admins:[],granted:!superUser,shared:!superUser,
   aiReady:true,aiBatchSize:50,
   ...(superUser?{registrationOpen:registration,grantAll:true,
    endpoint:'https://api.cloudflare.com/client/v4/accounts/'+'0'.repeat(32)+'/ai/v1/chat/completions',
    model:'@cf/qwen/qwen3.8-27b',reasoning:'off',prompt:'Тест'}:{
    endpoint:'https://api.openai.com/v1/chat/completions',model:'',reasoning:'',prompt:'',defaultPrompt:'Шаблон'})}}));
  failures.push(label+' unexpected '+url.pathname);return r.abort()
 });
 try{
  await page.goto(origin+'/#orders',{waitUntil:'networkidle'});
  const el=id=>page.locator('#'+id);
  await el('accountMenu').waitFor();
  // Start a bulk translation before opening settings or saving a key.
  if(!superUser&&!mobile){
   await el('checkShown').check();
   await el('translateSelected').click();
   assert.equal(await el('runAI').innerText(),'Перевести · 52');
   await el('runAI').click();
   await el('translationForm').waitFor({timeout:15000});
   assert.equal(await el('newTitle').inputValue(),'Лампа');
   assert.deepEqual(batches.map(rows=>rows.length),[50,2]);
   assert.equal(new Set(batches.flat().map(row=>row.id)).size,52);
   await el('closeTranslation').click();
   await el('clearOrders').click()
  }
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
  await el('aiPrompt').waitFor();
  const ready=await position(dialog);
  const stable=(name,a,b)=>{
   const delta=Math.max(...a.map((v,i)=>Math.abs(v-b[i])));
   console.log(label,name,delta+'px',a.join(','),'->',b.join(','));
   if(delta>1)failures.push(label+' '+name+' '+delta+'px')
  };
  stable('background',before,during);stable('settings',loading,ready);
  if(record)await page.waitForTimeout(700);
  if(superUser){
   assert.equal(await el('aiPrompt').inputValue(),'Тест');
   await el('grantsTab').click();stable('grants',ready,await position(dialog));
   assert.equal(await el('registrationOpen').isChecked(),false);
   await el('registrationOpen').check();
   await el('publicModelWarning').waitFor();
   assert.equal(registration,true);
   assert.equal(await el('grantAll').isChecked(),true);
   await el('registrationOpen').uncheck();
   await el('publicModelWarning').waitFor({state:'hidden'});
   assert.equal(registration,false);
   stable('registration',ready,await position(dialog));
   await el('modelTab').click()
  }else{
   assert.equal(await el('grantsTab').isVisible(),false);
   assert.equal(await el('registrationOpen').isVisible(),false);
   assert.equal(await el('useShared').inputValue(),'shared');
   assert.equal(await el('aiKey').isVisible(),false);
   assert.equal(await el('aiPrompt').isEditable(),true);
   assert.equal(await el('aiPrompt').inputValue(),'');
   assert.equal(await el('sharedPromptHint').isVisible(),true);
   assert.ok(await el('aiForm').evaluate(form=>form.checkValidity()));
   await el('useShared').selectOption('own');
   assert.equal(await el('aiKey').isVisible(),true);
   assert.equal(await el('aiPrompt').inputValue(),'Шаблон');
   await el('useShared').selectOption('shared');
   assert.equal(await el('aiPrompt').inputValue(),'');
   assert.equal(await el('aiKey').isVisible(),false)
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
async function checkSignup(browser){
 const page=await browser.newPage({viewport:{width:360,height:740}});
 page.setDefaultTimeout(5000);
 let closed=false;
 await page.route('**/*',route=>{
  const url=new URL(route.request().url());
  if(url.origin!==origin)return route.abort();
  if(url.pathname==='/')return route.fulfill({path:path.resolve(__dirname,'../public/index.html'),contentType:'text/html; charset=utf-8'});
  if(url.pathname==='/api/state')return route.fulfill({status:401,json:{setup:false,closed}});
  if(url.pathname==='/api/register'){
   assert.deepEqual(route.request().postDataJSON(),{login:'example',password:'only-in-tests-123'});
   closed=true;
   return route.fulfill({status:403,json:{ok:false}})
  }
  return route.abort()
 });
 try{
  await page.goto(origin);
  const toggle=page.locator('#changeLoginMode');
  await toggle.click();
  assert.equal(await page.locator('#gateTitle').innerText(),'Регистрация');
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  await page.locator('#loginName').fill('example');
  await page.locator('#loginPassword').fill('only-in-tests-123');
  await page.locator('#loginRepeat').fill('different');
  await page.locator('#loginSubmit').click();
  await page.getByText('Пароли не совпадают.').waitFor();
  await page.locator('#loginRepeat').fill('only-in-tests-123');
  await page.locator('#loginSubmit').click();
  await page.getByText(/Регистрация закрыта/).waitFor();
  assert.ok(closed);
  assert.equal(await toggle.isVisible(),false);
  assert.equal(await page.locator('#loginPassword').inputValue(),'');
  await page.reload();
  await page.locator('#loginSubmit').waitFor();
  assert.equal(await toggle.isVisible(),false)
 }finally{await page.close()}
}
(async()=>{
 for(const engine of [chromium,firefox]){
  const browser=await engine.launch(engine===chromium?{ignoreDefaultArgs:['--hide-scrollbars']}:undefined);
  try{
   await checkSignup(browser);
   for(const width of [1440,390])for(const owner of [true,false])await check(browser,width,owner)
  }
  finally{await browser.close()}
 }
 assert.deepEqual(failures,[])
})().catch(err=>{console.error(err);process.exitCode=1});
