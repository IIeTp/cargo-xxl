// Compare the same credit allocation on the base branch and the proposed UI.
const {chromium}=require('playwright');
const assert=require('node:assert/strict');
const path=require('node:path'),fs=require('node:fs');
const art=require('./parcel-art.cjs');
const out=process.env.PARCEL_TOUR,origin='http://127.0.0.1:18770';
const state={version:1,account:{login:'demo',space:'a'.repeat(24)},orders:[],saved:{},membership:{},loads:{},
 recipients:['Анна','Иван'],payments:[],delivery:{},pdd:{},bankLinks:{},
 ledger:[{id:1,date:'2026-11-06',posted:'2026-11-07',cny:5000,byn:2290,pdd:true,retail:false}]};
for(let i=0;i<72;i++){
 const n=i%4,id='261105-'+String(10000000000001+i);
 const name=['Настольная лампа','Беспроводные наушники','Термокружка','Городской рюкзак'][n];
 const variant=['Оранжевая · USB-C','Шалфей','Синяя · 450 мл','Бежевый'][n];
 const date='2026-11-05 '+new Date(64800000-i*60000).toISOString().slice(11,19);
 state.orders.push([date,id,name,variant,'PDD','',1,[3000,2950,1490,5850][n],'ZTO','TEST7000000'+String(101+i),'sample/'+n+'.png']);
 state.saved[id]={who:state.recipients[n%2],cost:[1351,1348,676,2652][n],currency:'BYN'};
 state.pdd[id]={stage:['signed','completed','transit','signed'][n]}
}
async function profile(browser,html,phase,width){
 const mobile=width===390,viewport={width,height:mobile?844:900},file=path.join(out,'refund-'+phase+'-'+width);
 const p=await browser.newPage({viewport,isMobile:mobile,hasTouch:mobile,recordVideo:{dir:out,size:viewport}});
 const video=p.video(),errors=[];
 p.on('pageerror',err=>errors.push(err.message));
 p.setDefaultTimeout(12000);
 try{
  const cdp=await p.context().newCDPSession(p);
  await cdp.send('Network.enable');
  await cdp.send('Network.setCacheDisabled',{cacheDisabled:true});
  await cdp.send('Network.emulateNetworkConditions',{offline:false,latency:562.5,downloadThroughput:180000,uploadThroughput:84375});
  if(mobile)await cdp.send('Emulation.setCPUThrottlingRate',{rate:4});
  await p.addInitScript(()=>{
   window.shifts=[];
   new PerformanceObserver(group=>{
    for(const e of group.getEntries())window.shifts.push({time:e.startTime,value:e.value,recent:e.hadRecentInput,
     sources:e.sources.map(s=>({node:s.node?.id||s.node?.className||s.node?.nodeName,from:s.previousRect,to:s.currentRect}))})
   }).observe({type:'layout-shift',buffered:true})
  });
  await p.route('**/*',async r=>{
   const url=new URL(r.request().url());
   if(url.hostname==='img.pddpic.com'){
    await new Promise(resolve=>setTimeout(resolve,560));
    return r.fulfill({contentType:'image/svg+xml',body:art(Number(path.basename(url.pathname,'.png')))})
   }
   if(url.origin!==origin)return r.abort();
   if(url.pathname==='/')return r.fulfill({path:path.resolve(html),contentType:'text/html; charset=utf-8'});
   if(url.pathname==='/api/state')return r.fulfill({json:state});
   return r.abort()
  });
  await p.goto(origin+'/#statement-credits',{waitUntil:'networkidle'});
  const rows=p.locator('#refundRows'),cards=rows.locator('.refund-row');
  const choose=i=>mobile?cards.nth(i).locator('img').tap():cards.nth(i).locator('img').click();
  const input=i=>cards.nth(i).locator('.refund-entry input');
  const snapshots=[];
  async function measure(action){
   snapshots.push(await p.evaluate(action=>{
    const box=node=>{const {x,y,width,height}=node.getBoundingClientRect();return {x,y,width,height}};
    const cards=[...document.querySelectorAll('.refund-row')];
    return {action,time:performance.now(),mounted:cards.length,save:box(document.querySelector('#refundSave')),
     photos:cards.slice(0,3).map(c=>box(c.querySelector('img')))}
   },action))
  }
  await p.evaluate(()=>{window.shifts=[]});
  await p.getByText('Связать с покупками').click();
  await cards.first().waitFor();
  await measure('open');
  await p.waitForTimeout(3000);
  await measure('loaded');
  await p.screenshot({path:file+'-open.png'});
  await choose(0);
  await p.waitForTimeout(650);
  await measure('first');
  await input(0).fill('5,01');
  await choose(1);
  await cards.nth(1).locator('select').selectOption('full');
  await p.locator('#refundTitle').click();
  await p.waitForTimeout(3000);
  await measure('both');
  await p.screenshot({path:file+'.png'});
  const shifts=await p.evaluate(()=>window.shifts);
  fs.writeFileSync(file+'.json',JSON.stringify({snapshots,shifts},null,2));
  assert.equal(await p.locator('#refundLeft').innerText(),'4,41 BYN');
  if(phase==='after'){
   assert.ok(snapshots[0].mounted<state.orders.length);
   for(const step of snapshots){
    assert.deepEqual(step.photos,snapshots[0].photos);
    assert.deepEqual(step.save,snapshots[0].save)
   }
   await rows.evaluate(grid=>{grid.scrollTop=grid.scrollHeight});
   await cards.filter({hasText:'TEST7000000172'}).waitFor({state:'attached'});
   assert.equal(await rows.locator('.refund-entry').count(),0);
   await rows.evaluate(grid=>{grid.scrollTop=0});
   assert.equal(await input(0).inputValue(),'5,01');
   assert.equal(await cards.nth(1).locator('select').inputValue(),'full');
   await p.locator('#refundChosen').click();
   assert.equal(await cards.count(),2);
   assert.equal(await input(0).inputValue(),'5,01');
   assert.equal(await p.locator('#refundLeft').innerText(),'4,41 BYN');
   await p.locator('#refundCancel').click()
  }
  assert.deepEqual(errors,[]);
  console.log('PASS refund profile',phase,width,snapshots[0].mounted,shifts.length)
 }finally{
  await p.close();await video.saveAs(file+'.webm');await video.delete()
 }
}
(async()=>{
 fs.mkdirSync(out,{recursive:true});
 const browser=await chromium.launch();
 try{
  for(const width of [390,1440]){
   await profile(browser,process.argv[2],'before',width);
   await profile(browser,process.argv[3],'after',width)
  }
 }finally{await browser.close()}
})().catch(err=>{console.error(err);process.exitCode=1});
