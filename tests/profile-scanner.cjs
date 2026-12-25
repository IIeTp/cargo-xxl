// Run both builds against the same 1080p30 portrait video, including two short
// labels away from the guide centre. No camera, user data or external requests.
const {chromium,firefox}=require('playwright');
const {execFileSync}=require('node:child_process');
const assert=require('node:assert/strict');
const path=require('node:path');
const {fixture}=require('./test-virtual-gallery.cjs');
const origin='http://127.0.0.1:18770',state=fixture(200);
const labels=state.orders.slice(0,6).map((order,i)=>{
 order[9]='TEST700000000'+i;
 const png=execFileSync('zint',['-b','CODE128','--quietzones','--scale=2','--notext','--filetype=PNG','--direct','-d',order[9]]);
 return 'data:image/png;base64,'+png.toString('base64')
});
async function profile(browser,html,mode){
 const page=await browser.newPage({viewport:{width:390,height:844},hasTouch:true});
 page.setDefaultTimeout(9000);
 const writes=[],errors=[];
 page.on('pageerror',e=>errors.push(e.message));
 await page.route('**/*',route=>{
  const req=route.request(),url=new URL(req.url());
  if(url.hostname==='img.pddpic.com')return route.fulfill({contentType:'image/svg+xml',body:'<svg xmlns="http://www.w3.org/2000/svg" width="72" height="72"/>'});
  if(url.origin!==origin)return route.abort();
  if(url.pathname==='/')return route.fulfill({path:path.resolve(html),contentType:'text/html; charset=utf-8'});
  if(url.pathname==='/api/state')return route.fulfill({json:state});
  if(url.pathname==='/api/arrivals'){
   writes.push(req.postDataJSON().tracking);
   return route.fulfill({json:{kind:'new',receipt:{id:writes.length,stamp:'2026-11-08 10:11:12'}}})
  }
  return route.abort()
 });
 await page.goto(origin+(mode==='flow'?'/#arrivals':'/'));
 await page.locator('main:not([inert])').waitFor();
 await page.evaluate(async labels=>{
  const images=await Promise.all(labels.map(async src=>{const img=new Image();img.src=src;await img.decode();return img}));
  const canvas=document.createElement('canvas');canvas.width=1080;canvas.height=1920;
  const g=canvas.getContext('2d');
  g.scale(canvas.width/900,canvas.height/1600);
  window.present=i=>{
   g.fillStyle='white';g.fillRect(0,0,900,1600);
   if(i>=0)g.drawImage(images[i],100,i<4?700:i===4?672:886,700,i<4?200:42)
  };
  window.present(-1);
  Object.defineProperty(navigator,'mediaDevices',{value:{getUserMedia:async()=>{
   const stream=canvas.captureStream(30);
   const id=setInterval(()=>stream.active?g.fillRect(0,0,2,2):clearInterval(id),33);
   return stream
  }}});
  const now=()=>performance.now();
  const stats=window.stats={read:[],code:[],blank:[],ackToCue:[],cueWall:[],pixels:0,ended:0,hidden:0,formAtCue:0,overlap:0};
  let drawAt,ackAt;
  const proto=CanvasRenderingContext2D.prototype,draw=proto.drawImage,read=proto.getImageData;
  proto.drawImage=function(...args){
   if(args[0] instanceof HTMLVideoElement)drawAt=now();
   return draw.apply(this,args)
  };
  proto.getImageData=function(...args){
   const image=read.apply(this,args);
   if(drawAt!==undefined){
    if(stats.ackToCue.length>stats.ended)stats.overlap++;
    stats.read.push(now()-drawAt);
    stats.pixels=Math.max(stats.pixels,image.width*image.height);
    stats.width=image.width;
    drawAt=undefined
   }
   return image
  };
  const reader=window.ParcelCode;
  window.ParcelCode={scan(...args){
   const t=now(),result=reader.scan(...args);
   stats[result?'code':'blank'].push(now()-t);
   return result
  }};
  const json=Response.prototype.json;
  Response.prototype.json=async function(){
   const data=await json.call(this);
   if(data?.receipt)ackAt=now();
   return data
  };
  const start=AudioBufferSourceNode.prototype.start;
  AudioBufferSourceNode.prototype.start=function(...args){
   stats.audio=this.context.state;
   const started=now();
   stats.ackToCue.push(started-ackAt);
   if(document.getElementById('weightSheet').open)stats.formAtCue++;
   this.addEventListener('ended',()=>{stats.ended++;stats.cueWall.push(now()-started)});
   return start.apply(this,args)
  };
  const observer=new MutationObserver(records=>stats.hidden+=records.length);
  for(const id of ['arrivalList','rows'])observer.observe(document.getElementById(id),{childList:true,subtree:true})
 },labels);
 await page.locator('#live').tap();
 await page.waitForFunction(()=>window.stats.blank.length>=4);
 await page.evaluate(()=>window.stats.hidden=0);
 for(let i=0;i<labels.length;i++){
  await page.evaluate(i=>window.present(i),i);
  try{await page.waitForFunction(n=>window.stats.ended>=n,i+1)}
  catch(error){
   console.log('Scan timeout',browser.browserType().name(),html,mode,i,errors,writes,await page.evaluate(()=>window.stats));
   throw error
  }
  if(mode==='weigh')await page.locator('#skipWeight').tap()
 }
 const metrics=await page.evaluate(()=>window.stats);
 await page.locator('#closeCamera').tap();
 await page.close();
 assert.deepEqual(errors,[]);
 assert.deepEqual(writes,state.orders.slice(0,6).map(o=>o[9]));
 const results={};
 for(const [key,value] of Object.entries(metrics)){
  if(!Array.isArray(value)){results[key]=value;continue}
  assert.ok(value.length&&value.every(Number.isFinite),key);
  value.sort((a,b)=>a-b);
  results[key+'Ms']={n:value.length,median:value[Math.floor(value.length/2)],max:value.at(-1)}
 }
 console.log('SCAN_PROFILE',browser.browserType().name(),html,mode,JSON.stringify(results,(_,v)=>typeof v==='number'?+v.toFixed(2):v))
 if(html==='public/index.html'){
  assert.ok(metrics.width>=800,'keep horizontal detail across the barcode');
  assert.ok(metrics.pixels<=100000,'bound readback independently of preview resolution');
  assert.equal(metrics.overlap,0,'no pixel read while playback is pending');
  assert.equal(metrics.hidden,0,'no hidden gallery updates');
  assert.equal(metrics.formAtCue,0,'no keyboard at the start of playback')
 }
}
(async()=>{
 for(const engine of [firefox,chromium]){
  const browser=await engine.launch();
  try{
   for(const mode of ['flow','weigh'])for(const html of process.argv.slice(2))await profile(browser,html,mode)
  }finally{await browser.close()}
 }
})().catch(err=>{console.error(err);process.exitCode=1});
