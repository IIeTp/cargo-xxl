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
  const scan=()=>p.locator('#gallery').setInputFiles({name:'label.png',mimeType:'image/png',buffer:label});
  const inputs=p.locator('.weigh input'),first=inputs.first(),pad=p.locator('.weight-pad');
  const tap=name=>pad.getByRole('button',{name,exact:true}).tap();
  const submit=p.locator('.weigh .query button').first();
  await p.goto(origin);
  await p.locator('main:not([inert])').waitFor();
  await scan();await pad.waitFor();
  assert.equal(await inputs.count(),2);
  assert.equal(await first.getAttribute('inputmode'),'none');
  assert.equal(await pad.locator('button').count(),12);
  await p.waitForFunction(()=>document.querySelector('.weight-pad').getBoundingClientRect().bottom<=innerHeight);
  for(const key of ['4','2','1','Удалить цифру','0'])await tap(key);
  assert.equal(await first.inputValue(),'420');assert.equal(writes.length,0);
  await tap('Скрыть');assert.equal(await pad.count(),0);
  await first.tap();await pad.waitFor();
  await submit.tap();await p.waitForFunction(()=>document.getElementById('storeStatus').textContent==='Сохранено на сервере');
  assert.equal(writes[0][ids[0]].grams,420);
  assert.equal(await pad.count(),0);
  await submit.tap();await tap('6');assert.equal(await first.inputValue(),'6');
  await inputs.last().tap();await tap('3');assert.equal(await inputs.last().inputValue(),'3');
  assert.equal(await first.inputValue(),'6');assert.equal(await pad.count(),1);
  await p.setViewportSize({width:1440,height:900});await pad.waitFor({state:'detached'});
  assert.equal(await first.getAttribute('inputmode'),'numeric');
  await p.setViewportSize({width:320,height:568});await first.tap();await pad.waitFor();
  assert.ok(await pad.evaluate(e=>e.scrollWidth<=e.clientWidth));
  await p.locator('#flowMode').tap();await scan();await p.locator('#scanEvent').waitFor();
  assert.equal(await pad.count(),0);assert.equal(writes.length,1);
  assert.deepEqual(errors,[]);
  console.log('PASS',engine.name(),'weight keypad, scan, edit, shared track, hide, resize, continuous mode')
 }finally{await browser.close()}
}
(async()=>{for(const engine of [chromium,firefox])await check(engine)})().catch(err=>{console.error(err);process.exitCode=1});
