// The Android browser toolbar is absent in headless browsers. Measure both
// the visible controls and which scroll frame the gesture actually moves.
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path');
const {firefox,chromium}=require('playwright');
const origin='http://127.0.0.1:18770';

async function toolbarInsets(p,out,label){
 // Desktop automation has no native Android toolbar. Vary only the browser
 // inset reported to the CSS, independently of the visible viewport height.
 await p.locator('#goFreight').click();
 await p.setViewportSize({width:480,height:889});
 await p.evaluate(()=>{
  const styles=[...document.querySelectorAll('style')].filter(s=>s.textContent.includes('env(safe-area-inset-bottom)'));
  if(!styles.length)throw Error('Missing safe area rules');
  for(const s of styles)s.textContent=s.textContent.replaceAll('env(safe-area-inset-bottom)','var(--test-inset,0px)')
 });
 const samples=[];
 for(const [inset,height,y] of [[0,889,0],[56,889,200],[56,833,400],[0,833,180],[0,889,0]]){
  await p.setViewportSize({width:480,height});
  const sample=await p.evaluate(async({inset,y})=>{
   document.documentElement.style.setProperty('--test-inset',inset+'px');
   const root=document.getElementById('pageScroll');
   root.scrollTop=y;
   await new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done)));
   const rect=q=>document.querySelector(q).getBoundingClientRect();
   const nav=rect('.shell nav');
   return {inset,viewport:innerHeight,height:nav.height,bottom:innerHeight-nav.bottom,
    gap:nav.top-root.getBoundingClientRect().bottom,icon:innerHeight-rect('#goFreight svg').bottom}
  },{inset,y});
  samples.push(sample);
  if(inset===56&&height===889)await p.screenshot({path:path.join(out,label+'-inset.png')})
 }
 console.log(label,'browser insets',JSON.stringify(samples));
 for(const s of samples){
  assert.equal(s.height,65);
  assert.equal(s.gap,0);
  assert.equal(s.bottom,0);
  assert.equal(s.icon,samples[0].icon)
 }
}

async function measure(browser,width,out,state,art){
 const phone=width===390,engine=browser.browserType().name(),label='nav-'+engine+'-'+width;
 const viewport={width,height:phone?844:900};
 const p=await browser.newPage({viewport,hasTouch:phone,isMobile:phone&&engine==='chromium',
  recordVideo:{dir:out,size:viewport}});
 const video=p.video(),report=[],errors=[];
 p.setDefaultTimeout(10000);
 p.on('pageerror',e=>errors.push(e.message));
 try{
  if(engine==='chromium'){
   const session=await p.context().newCDPSession(p);
   await session.send('Network.enable');
   await session.send('Network.setCacheDisabled',{cacheDisabled:true});
   await session.send('Network.emulateNetworkConditions',{offline:false,latency:562.5,downloadThroughput:180000,uploadThroughput:84375});
   if(phone)await session.send('Emulation.setCPUThrottlingRate',{rate:4})
  }
  await p.addInitScript(()=>{
   window.shifts=[];
   if(PerformanceObserver.supportedEntryTypes.includes('layout-shift')){
    new PerformanceObserver(batch=>{
     for(const e of batch.getEntries())window.shifts.push({
      time:e.startTime,value:e.value,input:e.hadRecentInput,
      nodes:e.sources.map(s=>[s.node?.id||s.node?.nodeName,s.previousRect,s.currentRect])
     })
    }).observe({type:'layout-shift',buffered:true})
   }
  });
  await p.route('**/*',async r=>{
   const url=new URL(r.request().url());
   if(url.hostname==='img.pddpic.com')return r.fulfill({contentType:'image/svg+xml',body:art(parseInt(path.basename(url.pathname))%4)});
   if(url.origin===origin&&url.pathname==='/')return r.fulfill({path:path.resolve('public/index.html'),contentType:'text/html; charset=utf-8'});
   if(url.origin===origin&&url.pathname==='/api/state')return r.fulfill({json:state});
   return r.abort()
  });
  await p.goto(origin+'/#orders',{waitUntil:'networkidle'});
  await p.waitForTimeout(3000);
  for(const name of ['Orders','Freight','People','Bank','Scan']){
   if(name!=='Orders')await p.locator('#go'+name).click();
   if(name==='Scan')await p.locator('#flowMode').click();
   await p.locator('#'+name.toLowerCase()+'Page').waitFor();
   const result=await p.evaluate(async()=>{
    const rect=q=>document.querySelector(q).getBoundingClientRect();
    const frame=document.getElementById('pageScroll');
    const root=frame?.clientHeight?frame:document.scrollingElement;
    const points=[];
    for(const y of [0,90,260,480,720,560,380,150,300,0]){
     root.scrollTop=y;
     await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
     const nav=rect('.shell nav');
     points.push({scroll:root.scrollTop,documentY:scrollY,top:nav.top,bottom:innerHeight-nav.bottom,
      logo:rect('#accountMenu').top,icons:[...document.querySelectorAll('.shell nav svg')].map(e=>e.getBoundingClientRect().top)})
    }
    return {points,shifts:window.shifts.splice(0)}
   });
   const {points}=result,first=points[0];
   const peak=Math.max(...points.map(s=>s.scroll)),doc=Math.max(...points.map(s=>s.documentY));
   console.log(label,name,{peak,doc,top:first.top,bottom:first.bottom});
   report.push({name,...result});
   if(name==='Orders')assert.ok(peak>=480);
   if(phone)assert.equal(doc,0,'Phone navigation must stay outside the scrolling document');
   else assert.equal(doc,peak);
   for(const s of points){
    assert.ok(phone?Math.abs(s.bottom)<1:s.top>=0&&s.top<100);
    assert.deepEqual([s.logo,s.top,s.icons],[first.logo,first.top,first.icons])
   }
  }
  if(phone)await toolbarInsets(p,out,label);
  assert.deepEqual(errors,[]);
 }finally{
  fs.writeFileSync(path.join(out,label+'.json'),JSON.stringify(report));
  await p.close();await video.saveAs(path.join(out,label+'.webm'));await video.delete()
 }
}
module.exports=async(out,art)=>{
 const state=require('./test-virtual-gallery.cjs').fixture(90);
 await Promise.all([firefox,chromium].map(async engine=>{
  const browser=await engine.launch();
  try{for(const width of [390,1440])await measure(browser,width,out,state,art)}
  finally{await browser.close()}
 }))
};
