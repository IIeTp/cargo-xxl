// Measure the tap itself. CLS normally excludes shifts just after user input.
const path=require('node:path'),fs=require('node:fs');
const assert=require('node:assert/strict');

module.exports=async function ownerShift(browser,out,width){
 const mobile=width===390,viewport={width,height:mobile?844:900};
 const page=await browser.newPage({viewport,isMobile:mobile,hasTouch:mobile,recordVideo:{dir:out,size:viewport}});
 const video=page.video(),file=path.join(out,'owner-'+width);
 page.setDefaultTimeout(10000);
 try{
  const cdp=await page.context().newCDPSession(page);
  await cdp.send('Network.enable');
  await cdp.send('Network.setCacheDisabled',{cacheDisabled:true});
  await cdp.send('Network.emulateNetworkConditions',{offline:false,latency:562.5,downloadThroughput:180000,uploadThroughput:84375});
  if(mobile)await cdp.send('Emulation.setCPUThrottlingRate',{rate:4});
  await page.addInitScript(()=>{
   window.shifts=[];
   new PerformanceObserver(group=>{
    for(const e of group.getEntries())window.shifts.push({
     time:e.startTime,value:e.value,recent:e.hadRecentInput,
     sources:e.sources.map(s=>s.node?.id||s.node?.className||s.node?.nodeName)
    })
   }).observe({type:'layout-shift',buffered:true})
  });
  const url='http://127.0.0.1:18770/live.html?screen=ownerChoose';
  await page.route('**/*',r=>r.request().url()===url?
   r.fulfill({path:path.resolve('build/design/live.html'),contentType:'text/html; charset=utf-8'}):r.abort());
  await page.goto(url,{waitUntil:'networkidle'});
  await page.locator('#ownerSheet[open]').waitFor();
  await page.waitForTimeout(3000);
  const measure=()=>page.evaluate(()=>{
   const rows=document.querySelectorAll('#ownerList label');
   const nodes=['ownerSheet','ownerTitle','ownerPhotos','ownerList','saveOwner'].map(id=>document.getElementById(id));
   nodes.push(rows[0],rows[rows.length-1]);
   return Object.fromEntries(nodes.map(node=>{
    const {x,y,width,height}=node.getBoundingClientRect();
    return [node.id||(node===rows[0]?'first':'last'),{x,y,width,height}]
   }))
  });
  const select=row=>mobile?row.tap():row.click();
  const field=page.locator('#ownerName'),rows=page.locator('#ownerList label');
  const before=await measure();
  await select(rows.last());
  await field.waitFor();
  assert.ok(await field.evaluate(e=>document.activeElement===e));
  await page.waitForTimeout(550);
  const editing=await measure();
  await field.fill('Екатерина');
  await page.waitForTimeout(700);
  const filled=await measure();
  await page.screenshot({path:file+'.png'});
  await select(rows.filter({hasText:'Илья'}));
  await field.waitFor({state:'hidden'});
  await page.waitForTimeout(550);
  const restored=await measure();
  const shifts=await page.evaluate(()=>window.shifts);
  fs.writeFileSync(file+'.json',JSON.stringify({before,editing,filled,restored,shifts},null,2));
  const delta=Math.max(...[editing,filled,restored].flatMap(state=>Object.keys(before).flatMap(id=>
   Object.keys(before[id]).map(k=>Math.abs(before[id][k]-state[id][k])))));
  console.log('Owner sheet',width,'maximum displacement (px)',delta);
  assert.ok(delta<1,'Recipient selection moved '+delta+' px at '+width);
  if(mobile){
   await select(rows.last());
   assert.equal(await field.inputValue(),'Екатерина');
   await page.setViewportSize({width,height:460});
   await page.waitForFunction(()=>{
    const field=document.querySelector('#ownerName'),box=field.closest('.owner-new').getBoundingClientRect();
    const list=field.closest('.owner-choices').getBoundingClientRect();
    return document.activeElement===field&&box.top>=list.top-1&&box.bottom<=list.bottom+1&&
     document.querySelector('#saveOwner').getBoundingClientRect().bottom<=innerHeight
   });
   await page.waitForTimeout(350);
   await page.screenshot({path:file+'-short.png'})
  }
 }finally{
  await page.close();
  await video.saveAs(file+'.webm');
  await video.delete()
 }
};
