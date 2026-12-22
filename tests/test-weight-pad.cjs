// Recognition and weighing use a generated Code 128 and synthetic orders only.
const {chromium,firefox}=require('playwright');
const {execFileSync}=require('node:child_process');
const assert=require('node:assert/strict');
const path=require('node:path');
const origin='http://127.0.0.1:18770',track='TEST7000000004';
const label=execFileSync('zint',['-b','CODE128','--quietzones','--scale=2','--notext','--filetype=PNG','--direct','-d',track]);
async function check(engine){
 const browser=await engine.launch();
 try{
  const p=await browser.newPage({viewport:{width:390,height:844},hasTouch:true});
  p.setDefaultTimeout(5000);
  const errors=[],writes=[];
  p.on('pageerror',e=>errors.push(e.message));
  const ids=['261105-10000000000001','261105-10000000000002'];
  const orders=ids.map((id,i)=>['2026-11-05 13:15:00',id,'Тест '+i,'','PDD','',1,2350,'ZTO',track,'sample/1.png']);
  const state={version:1,orders,saved:{},membership:{},loads:{},recipients:[],payments:[],delivery:{},ledger:[],bankLinks:{}};
  await p.route('**/*',r=>{
   const req=r.request(),url=new URL(req.url());
   if(url.hostname==='img.pddpic.com')return r.fulfill({contentType:'image/svg+xml',body:'<svg xmlns="http://www.w3.org/2000/svg" width="72" height="72"/>'});
   if(url.origin!==origin)return r.abort();
   if(url.pathname==='/')return r.fulfill({path:path.resolve(__dirname,'../public/index.html'),contentType:'text/html; charset=utf-8'});
   if(url.pathname==='/api/state'){
    if(req.method()==='PUT'){writes.push(req.postDataJSON().changes);state.version++}
    return r.fulfill({json:state})
   }
   if(url.pathname==='/api/arrivals'&&req.postDataJSON().tracking===track)
    return r.fulfill({json:{kind:'new',receipt:{id:1,stamp:'2026-11-08 10:11:12'}}});
   errors.push(req.method()+' '+url.pathname);return r.abort()
  });
  // Headless browsers have no OS keyboard. Check the focus, platform request and native hints.
  await p.addInitScript(()=>{
   window.keyboardRequests=[];
   Object.defineProperty(navigator,'virtualKeyboard',{value:{show(){
    window.keyboardRequests.push(document.activeElement.id);
    throw new Error('Keyboard requires a tap')
   }}})
  });
  const scan=()=>p.locator('#gallery').setInputFiles({name:'label.png',mimeType:'image/png',buffer:label});
  const inputs=p.locator('.weigh input'),first=inputs.first();
  const submit=p.locator('.weigh .query button').first();
  const requests=()=>p.evaluate(()=>window.keyboardRequests);
  await p.goto(origin);
  await p.locator('main:not([inert])').waitFor();
  await scan();await first.waitFor();
  assert.equal(await inputs.count(),2);
  assert.deepEqual(await requests(),['weight-'+ids[0]]);
  assert.ok(await first.evaluate(e=>document.activeElement===e));
  for(const field of await inputs.all()){
   assert.equal(await field.getAttribute('inputmode'),'numeric');
   assert.equal(await field.getAttribute('pattern'),'[0-9]*');
   assert.equal(await field.getAttribute('enterkeyhint'),'done')
  }
  assert.equal(await p.locator('.weigh button').count(),2);
  await first.tap();await first.fill('0');await first.press('Enter');
  assert.match(await p.locator('.weigh .statusline').first().innerText(),/больше нуля/);
  assert.equal(writes.length,0);
  await first.fill('420');await first.press('Enter');
  await p.waitForFunction(()=>document.getElementById('storeStatus').textContent==='Сохранено на сервере');
  assert.equal(writes[0][ids[0]].grams,420);
  assert.ok(await first.evaluate(e=>e.readOnly));
  await submit.tap();
  assert.ok(await first.evaluate(e=>document.activeElement===e&&e.selectionEnd-e.selectionStart===3));
  assert.equal((await requests()).length,2);
  await p.setViewportSize({width:1440,height:900});
  await p.waitForSelector('.scan-load + .weigh');
  assert.equal(await first.inputValue(),'420');
  await p.setViewportSize({width:320,height:568});
  await p.waitForSelector('.scan-summary + .weigh');
  assert.ok(await first.evaluate(e=>e.form.scrollWidth<=e.form.clientWidth));
  await p.locator('#flowMode').tap();await scan();await p.locator('#scanEvent').waitFor();
  assert.equal(await inputs.count(),0);assert.equal(writes.length,1);
  assert.equal((await requests()).length,2);
  assert.deepEqual(errors,[]);
  console.log('PASS',engine.name(),'native numeric input, scan focus, edit, shared track, resize, continuous mode')
 }finally{await browser.close()}
}
(async()=>{for(const engine of [chromium,firefox])await check(engine)})().catch(err=>{console.error(err);process.exitCode=1});
