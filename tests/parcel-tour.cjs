// Cold captures for the two viewports. Only local artwork, generated labels and fixture orders.
const {chromium}=require('playwright');
const {execFileSync}=require('node:child_process');
const path=require('node:path'),fs=require('node:fs');
const out=process.env.PARCEL_TOUR,origin='http://127.0.0.1:18770';
const code='TEST7000000004';
const bar=execFileSync('zint',['-b','CODE128','--quietzones','--scale=3','--notext','--filetype=PNG','--direct','-d',code]).toString('base64');
const names=['Настольная лампа','Беспроводные наушники','Термокружка','Городской рюкзак'];
const state={version:1,account:{login:'demo',space:'a'.repeat(24)},orders:[],saved:{},membership:{},loads:{1:{id:1,name:'Ноябрь',status:'open',created:'2026-11-06 09:00:00'}},recipients:['Анна'],payments:[],delivery:{},ledger:[],pdd:{},bankLinks:{}};
const items=names.map((title,i)=>{
 const id='261105-'+String(10000000000001+i),date='2026-11-05',photo='sample/'+i+'.png';
 const variant=['Оранжевая · USB-C','Шалфей','Синяя · 450 мл','Бежевый'][i];
 state.orders.push([date+' 13:15:00',id,title,variant,'PDD','',1,2350,'ZTO',i<2?code:code+i,photo]);
 state.saved[id]={who:'Анна',cost:1050,currency:'BYN'};
 if(i<2)state.membership[id]=1;
 state.pdd[id]={stage:'signed'};
 state.ledger.push({id:i+1,date,posted:date,cny:-2350,byn:-1050,pdd:true,retail:true});
 state.bankLinks[id]={payment:i+1,kind:'exact',share:1050};
 return {title,photo,variant,goodsId:i?null:'900000000101',cost:1050,cny:2350,qty:1,status:i?'transit':'arrived',grams:i?null:420,delivery:i?null:595}
});
const art=require('./parcel-art.cjs');
async function capture(browser,width){
 const mobile=width===390,viewport={width,height:mobile?844:900};
 const p=await browser.newPage({viewport,isMobile:mobile,hasTouch:mobile,recordVideo:{dir:out,size:viewport}});
 const video=p.video(),errors=[];
 p.setDefaultTimeout(13000);
 p.on('pageerror',e=>errors.push(e.message));
 const cdp=await p.context().newCDPSession(p);
 await cdp.send('Network.enable');
 await cdp.send('Network.setCacheDisabled',{cacheDisabled:true});
 await cdp.send('Network.emulateNetworkConditions',{offline:false,latency:562.5,downloadThroughput:180000,uploadThroughput:84375});
 if(mobile)await cdp.send('Emulation.setCPUThrottlingRate',{rate:4});
 await p.addInitScript(bar=>{
  window.shifts=[];
  new PerformanceObserver(group=>{for(const e of group.getEntries())window.shifts.push([e.startTime,e.value,e.hadRecentInput,e.sources.map(x=>x.node?.id||x.node?.className||x.node?.nodeName)])}).observe({type:'layout-shift',buffered:true});
  Object.defineProperty(navigator,'mediaDevices',{value:{getUserMedia:async()=>{
   const canvas=document.createElement('canvas');canvas.width=900;canvas.height=1600;
   const g=canvas.getContext('2d');g.fillStyle='#aa8460';g.fillRect(0,0,900,1600);
   g.fillStyle='#98704a';g.fillRect(350,0,200,1600);
   const img=new Image();img.src='data:image/png;base64,'+bar;await img.decode();
   const stream=canvas.captureStream(12);
   setInterval(()=>{if(!stream.active)return;g.fillStyle='#ac8763';g.fillRect(0,0,5,5)},80);
   window.present=()=>{g.fillStyle='white';g.fillRect(46,540,808,520);g.fillStyle='#333';g.font='36px sans-serif';g.fillText('Cargo XXL',118,636);g.drawImage(img,82,695,736,210);g.fillText('TEST7000000004',300,976)};
   return stream
  }}});
 },bar);
 await p.route('**/*',async r=>{
  const u=new URL(r.request().url());
  if(u.hostname==='img.pddpic.com')return r.fulfill({contentType:'image/svg+xml',body:art(Number(u.pathname.split('/').pop()[0]))});
  if(u.origin!==origin)return r.abort();
  if(u.pathname==='/')return r.fulfill({path:path.resolve(__dirname,'../public/index.html'),contentType:'text/html; charset=utf-8'});
  if(u.pathname==='/api/state')return r.fulfill({json:state});
  if(u.pathname==='/api/report')return r.fulfill({json:{name:'Анна',items,paid:0}});
  if(u.pathname==='/api/arrivals')return r.fulfill({json:{kind:'new',receipt:{id:1,stamp:'2026-11-08 10:11:12'}}});
  return r.abort()
 });
 async function shot(key,ms=850){
  await p.waitForTimeout(ms);
  const shifts=await p.evaluate(()=>window.shifts.splice(0));
  const size=await p.evaluate(()=>document.documentElement.scrollWidth-innerWidth);
  console.log('TOUR',width,key,size,JSON.stringify(shifts).slice(0,350));
  await p.screenshot({path:path.join(out,key+'-'+width+'.png')})
 }
 try{
  await p.goto(origin+'/#orders',{waitUntil:'networkidle'});await shot('orders',3000);
  if(mobile){
   await p.locator('#checkShown').check();
   await shot('selected',350);
   await p.locator('#assignOwner').tap();
   await p.locator('#ownerSheet').waitFor();
   await shot('recipients',350);
   await p.goBack();await p.locator('#ownerSheet').waitFor({state:'hidden'});
   await p.locator('#clearOrders').tap();
   await p.locator('#rows .photo').first().tap();
   await p.locator('#orderView').waitFor();await shot('purchase');
   await p.locator('#detailZoom').tap();
   await p.locator('#photoView').waitFor();await shot('photo');
   await p.goBack();await p.locator('#photoView').waitFor({state:'hidden'});
   await p.goBack();await p.locator('#orderView').waitFor({state:'hidden'})
  }
  for(const [id,key] of [['goBank','ledger'],['goPeople','people'],['goFreight','loads'],['loadRow-1','detail'],['collectParcels','picker']]){
   await p.locator('#'+id).click();
   if(key==='detail'){
    await shot(key,3000);
    const record=()=>p.evaluate(()=>{
     const top=id=>document.getElementById(id).getBoundingClientRect().top;
     return {time:performance.now(),scrollY:scrollY+document.getElementById('pageScroll').scrollTop,add:top('collectParcels'),items:top('loadParcels'),shifts:window.shifts.splice(0)}
    });
    const closed=await record();
    await p.locator('#manageLoad').click();
    await p.waitForTimeout(1000);
    const opened=await record();
    await shot('load-menu',300);
    await p.keyboard.press('Escape');
    await p.waitForTimeout(900);
    const returned=await record();
    fs.writeFileSync(path.join(out,'load-menu-'+width+'.json'),JSON.stringify({closed,opened,returned}));
    await p.locator('#editShipment').click();
    await shot('load-delivery');
    await p.locator('#dismissDelivery').click();
    await p.locator('#loadParcels .check input').first().check();
    await p.locator('#allLoadParcels').check();
    await shot('load-selected');
    await p.locator('#moveLoadParcels').click();
    await shot('load-move');
    await p.locator('#cancelLoad').click();
    await p.locator('#clearLoadPicks').click();
    await p.locator('#loadParcels').evaluate(n=>n.scrollIntoView({block:'center',behavior:'instant'}));
    await shot('shared-parcel');
    continue
   }
   await shot(key)
  }
  await p.locator('#cancelLoad').click();await p.locator('#goScan').click();
  await p.locator('#flowMode').click();await shot('arrivals');
  await p.locator('#weighMode').click();await p.locator('#live').click();
  await p.waitForFunction(()=>window.present&&document.querySelector('video').videoWidth>0);
  await shot('camera');await p.evaluate(()=>window.present());
  await p.locator('.weigh input').first().waitFor();await shot('weight',3000);
  await p.goto(origin+'/#recipient-example');await p.locator('.my-item').first().waitFor();await shot('recipient',1100);
  await p.locator('.my-item').first().click();await p.locator('#reportItem').waitFor();
  await shot('recipient-item',550);
  await p.locator('#reportNext').click();
  await shot('recipient-unweighed',550)
 }finally{
  await p.close();await video.saveAs(path.join(out,'tour-'+width+'.webm'));await video.delete();
  console.log('Page errors',errors)
 }
}
(async()=>{
 fs.mkdirSync(out,{recursive:true});
 await require('./navigation-scroll.cjs')(out,art);
 execFileSync('python3',[path.resolve(__dirname,'../design/build.py')]);
 fs.cpSync(path.resolve(__dirname,'../build/design'),path.join(out,'design'),{recursive:true});
 await require('./design-gallery.cjs')(out);
 const b=await chromium.launch();
 try{
  for(const w of [390,1440])await require('./owner-shift.cjs')(b,out,w);
  for(const w of [390,1440])await capture(b,w)
 }finally{await b.close()}
})().catch(err=>{console.error(err);process.exitCode=1});
