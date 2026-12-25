// Recognition and weighing use a generated Code 128 and synthetic orders only.
const {chromium,firefox}=require('playwright');
const {execFileSync}=require('node:child_process');
const assert=require('node:assert/strict');
const path=require('node:path');
const origin='http://127.0.0.1:18770',track='TEST7000000004';
const label=execFileSync('zint',['-b','CODE128','--quietzones','--scale=2','--notext','--filetype=PNG','--direct','-d',track]);
const sideLabel=execFileSync('magick',['png:-','-rotate','90','-gravity','east','-background','white','-extent','1280x1600','png:-'],{input:label});
// At 2 source pixels per module these bars blend together in a 2000 px overview.
const smallLabel=execFileSync('magick',['png:-','-sample','50%','-gravity','northwest','-background','white','-extent','4608x3456','png:-'],{input:label});
async function check(engine){
 const browser=await engine.launch();
 try{
  const p=await browser.newPage({viewport:{width:390,height:844},hasTouch:true,
   userAgent:engine===firefox?'Mozilla/5.0 (Android 14; Mobile; rv:140.0) Gecko/140.0 Firefox/140.0':undefined});
  p.setDefaultTimeout(5000);
  const errors=[],writes=[];
  let rejectNext=false;
  p.on('pageerror',e=>errors.push(e.message));
  const ids=['261105-10000000000001','261105-10000000000002'];
  const orders=ids.map((id,i)=>['2026-11-05 13:15:00',id,'Тест '+i,'','PDD','',1,2350,'ZTO',track,'sample/1.png']);
  orders.push(['2026-11-04 11:15:00','261104-10000000000003','Старый заказ','','PDD','',1,null,'ZTO','OLD000003','']);
  const state={version:1,orders,saved:{},membership:{},loads:{},recipients:[],payments:[],delivery:{},ledger:[],bankLinks:{}};
  await p.route('**/*',r=>{
   const req=r.request(),url=new URL(req.url());
   if(url.hostname==='img.pddpic.com')return r.fulfill({contentType:'image/svg+xml',body:'<svg xmlns="http://www.w3.org/2000/svg" width="72" height="72"/>'});
   if(url.origin!==origin)return r.abort();
   if(url.pathname==='/')return r.fulfill({path:path.resolve(__dirname,'../public/index.html'),contentType:'text/html; charset=utf-8'});
   if(url.pathname==='/api/state'){
    if(req.method()==='PUT'){
     if(rejectNext){rejectNext=false;return r.fulfill({status:422,json:{}})}
     writes.push(req.postDataJSON().changes);state.version++
    }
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
  await require('./scanner-audio.cjs')(p,engine.name());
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
  assert.equal(await p.locator('#scanPage select:not(#arrivalFilters select)').count(),0);
  assert.equal(await p.locator('#arrivalScope').count(),0);
  await p.locator('#arrivalSearch').fill('NO-MATCH');
  assert.equal(await p.locator('#arrivalCount').innerText(),'Прибыло 1 из 1');
  await p.locator('#track').fill('old-000003');await p.locator('#enterTrack').tap();
  assert.equal(await p.locator('#eventKind').innerText(),'Отменена');
  await p.locator('#arrivalSearch').fill('');
  assert.match(await p.locator('#eventDetail').innerText(),/Старый заказ/);
  assert.equal(await p.locator('#showUnknown').textContent(),'Не найдены · 0');
  assert.equal(await p.locator('#arrivalCount').innerText(),'Прибыло 1 из 1');
  assert.equal(await inputs.count(),0);assert.equal(writes.length,1);
  assert.equal((await requests()).length,2);
  // A real MediaStream, with generated labels instead of camera hardware.
  await p.setViewportSize({width:390,height:844});
  await p.locator('#weighMode').tap();
  await p.evaluate(async data=>{
   const label=new Image();label.src=data;await label.decode();
   const canvas=document.createElement('canvas');canvas.width=1080;canvas.height=1920;
   const ctx=canvas.getContext('2d');
   window.reads=0;window.largestRead=0;window.cueEvents=[];
   const start=AudioBufferSourceNode.prototype.start;
   AudioBufferSourceNode.prototype.start=function(...args){
    window.cueEvents.push('start');window.audioState=this.context.state;
    const started=performance.now();
    this.addEventListener('ended',()=>{window.cueEvents.push('end');window.cueMs=performance.now()-started});
    return start.apply(this,args)
   };
   const weight=document.getElementById('weightSheet');
   new MutationObserver(()=>{if(weight.open)window.cueEvents.push('weight')})
    .observe(weight,{attributes:true,attributeFilter:['open']});
   const getPixels=CanvasRenderingContext2D.prototype.getImageData;
   CanvasRenderingContext2D.prototype.getImageData=function(...args){
    window.largestRead=Math.max(window.largestRead,args[2]*args[3]);
    window.reads++;return getPixels.apply(this,args)
   };
   window.resolutions=[];
   Object.defineProperty(navigator,'mediaDevices',{value:{getUserMedia:async()=>{
    window.stream=canvas.captureStream(30);
    const track=window.stream.getVideoTracks()[0];
    track.getCapabilities=()=>({width:{max:3840},height:{max:2160}});
    track.applyConstraints=async prefs=>{window.resolutions.push(prefs)};
    const paint=()=>{
     if(!window.stream.active)return;
     ctx.fillStyle='white';ctx.fillRect(0,0,canvas.width,canvas.height);
     ctx.drawImage(label,120,window.edgeLabel?26:840,840,240);requestAnimationFrame(paint)
    };
    paint();return window.stream
   }}})
  },'data:image/png;base64,'+label.toString('base64'));
  await p.locator('#live').tap();
  const camera=p.locator('#cameraView[open]'),sheet=p.locator('#weightSheet[open]');
  await sheet.waitFor({timeout:12000});
  assert.ok(await camera.isVisible());
  const frame=await camera.evaluate(e=>{
   const rect=e.querySelector('video').getBoundingClientRect();
   return {width:rect.width,height:rect.height,x:rect.x,y:rect.y,innerWidth,innerHeight,
    pixels:window.largestRead,cues:window.cueEvents,state:window.audioState,cueMs:window.cueMs}
  });
  console.log('Live camera',engine.name(),frame);
  assert.ok(frame.pixels>0&&frame.pixels<=100000,'bound live pixel readback for a portrait phone');
  assert.deepEqual(frame.cues,['start','end','weight'],'play the cue before opening the keyboard');
  // The earlier gallery scan already weighed the first item. The next one must get focus.
  assert.ok(await first.evaluate(e=>e.readOnly&&e.value==='420'));
  assert.ok(await inputs.last().evaluate(e=>document.activeElement===e&&e.inputMode==='numeric'));
  const paused=await p.evaluate(()=>window.reads);
  await submit.tap();
  assert.ok(await first.evaluate(e=>!e.readOnly&&document.activeElement===e));
  await first.fill('0');await first.press('Enter');
  assert.match(await sheet.locator('.statusline').first().innerText(),/больше нуля/);
  rejectNext=true;
  await first.fill('125');await first.press('Enter');
  await sheet.getByText('Повторить',{exact:true}).waitFor();
  assert.equal(await first.inputValue(),'125');
  assert.ok(await p.evaluate(()=>window.stream.active));
  await submit.tap();
  await p.waitForFunction(()=>document.activeElement===document.querySelectorAll('.weigh input')[1]);
  assert.equal(writes.at(-1)[ids[0]].grams,125);
  assert.equal(await p.evaluate(()=>window.reads),paused,'decoding is paused even when retrying');
  await inputs.last().fill('260');await inputs.last().press('Enter');
  await sheet.waitFor({state:'hidden'});
  assert.equal(writes.at(-1)[ids[1]].grams,260);
  await p.waitForFunction(n=>window.reads>=n+4,paused);
  assert.ok(await camera.isVisible()&&!await sheet.isVisible(),'same label stays suppressed');
  await p.locator('#closeCamera').tap();
  await camera.waitFor({state:'hidden'});
  assert.equal(await p.evaluate(()=>window.stream.active),false);
  assert.deepEqual(await p.evaluate(()=>window.resolutions),[],'live preview keeps its own budget');
  assert.ok(frame.width>=frame.innerWidth-1&&frame.height>=frame.innerHeight-1&&
   Math.abs(frame.x)<=1&&Math.abs(frame.y)<=1,JSON.stringify(frame));
  const pickers=[];
  p.on('filechooser',chooser=>pickers.push(chooser));
  const take=p.getByRole('button',{name:'Сделать фото',exact:true});
  const shutter=p.locator('#shutter:enabled');
  await p.evaluate(()=>{
   window.edgeLabel=true;
   Object.defineProperty(window,'ImageCapture',{value:undefined,configurable:true})
  });
  const beforePhoto=await p.evaluate(()=>window.reads);
  await take.tap();await shutter.waitFor();
  const requested=await p.evaluate(()=>window.resolutions.at(-1));
  assert.deepEqual([requested.width.ideal,requested.height.ideal],[3840,2160]);
  assert.equal(requested.frameRate,undefined);
  assert.ok(await p.locator('#scanGuide').isHidden());
  assert.equal(await p.locator('#video').evaluate(v=>getComputedStyle(v).objectFit),'contain');
  await p.waitForTimeout(500);
  assert.equal(await p.evaluate(()=>window.reads),beforePhoto,'manual mode must not decode before pressing the shutter');
  await p.locator('#closeCamera').tap();
  assert.equal(await p.evaluate(()=>window.stream.active),false);
  await take.tap();await shutter.waitFor();
  await shutter.tap();await camera.waitFor({state:'hidden'});
  await first.waitFor();
  assert.equal(await p.locator('#track').inputValue(),track);
  assert.equal(await p.evaluate(()=>window.largestRead),1080*1920,'full fallback camera frame');
  assert.equal(await p.evaluate(()=>window.stream.active),false);
  await p.evaluate(([base64,detailed])=>{
   window.shots=0;window.options=[];window.originalReads=0;
   const draw=CanvasRenderingContext2D.prototype.drawImage;
   CanvasRenderingContext2D.prototype.drawImage=function(src,...args){
    if(src.naturalWidth===4608&&args.length===8&&args[2]===args[6]&&args[3]===args[7])
     window.originalReads++;
    return draw.call(this,src,...args)
   };
   Object.defineProperty(window,'ImageCapture',{value:class{
    async getPhotoCapabilities(){return {imageWidth:{max:4608},imageHeight:{max:3456}}}
    async takePhoto(options){
     window.shots++;
     window.options.push(options??null);
     if(window.shots===1)return new Promise(resolve=>window.finishPhoto=resolve);
     if(window.shots===3)throw new DOMException('Unsupported pair','NotSupportedError');
     return new Blob([Uint8Array.from(atob(window.shots===2?detailed:base64),c=>c.charCodeAt(0))],{type:'image/png'})
    }
   }})
  },[sideLabel,smallLabel].map(file=>file.toString('base64')));
  await take.tap();await shutter.tap();
  await p.waitForFunction(()=>window.shots===1);
  await p.locator('#closeCamera').tap();
  await p.evaluate(()=>window.finishPhoto(new Blob()));
  await take.tap();await shutter.tap();await first.waitFor({timeout:15000});
  assert.equal(await p.evaluate(()=>window.shots),2);
  const maximum={imageWidth:4608,imageHeight:3456};
  assert.deepEqual(await p.evaluate(()=>window.options),[maximum,maximum]);
  assert.ok(await p.evaluate(()=>window.originalReads>0),'use original details for small barcodes');
  assert.ok(await p.evaluate(()=>window.largestRead<=2000*2000),'avoid a full multi-megapixel RGBA canvas');
  assert.equal(await p.locator('#track').inputValue(),track);
  await take.tap();await shutter.tap();await first.waitFor();
  assert.deepEqual(await p.evaluate(()=>window.options.slice(-2)),[maximum,null],'retry a rejected size as a still');
  assert.equal(await p.locator('#track').inputValue(),track);
  assert.equal(await p.evaluate(()=>window.stream.active),false);
  await p.evaluate(()=>{navigator.mediaDevices.getUserMedia=async()=>{throw new DOMException('Denied','NotAllowedError')}});
  await take.tap();await p.locator('#scanHint').filter({hasText:/Разреши доступ/}).waitFor();
  assert.equal(await camera.isVisible(),false);
  assert.equal(pickers.length,0,'photo mode never opens the file picker');
  await p.evaluate(()=>{
   window.cameraRequests=0;
   navigator.mediaDevices.getUserMedia=async()=>{window.cameraRequests++;throw new Error('No camera on cancel')}
  });
  const choose=async()=>{
   const [picker]=await Promise.all([p.waitForEvent('filechooser'),p.locator('#choose').tap()]);
   assert.equal(await picker.element().getAttribute('id'),'gallery');
   return picker
  };
  await p.locator('#track').fill('TEST123');
  const picker=await choose();
  const accept=await picker.element().getAttribute('accept');
  if(engine===firefox)assert.ok(accept.split(',').every(type=>type.startsWith('.')));
  else assert.equal(accept,'image/*');
  await p.locator('#gallery').dispatchEvent('cancel',{bubbles:true});
  await picker.setFiles([]);
  assert.equal(await p.evaluate(()=>window.cameraRequests),0);
  assert.equal(await camera.isVisible(),false);
  assert.equal(pickers.length,1);
  assert.equal(await p.locator('#track').inputValue(),'TEST123');
  await (await choose()).setFiles({name:'label.png',mimeType:'image/png',buffer:sideLabel});
  await first.waitFor();
  assert.equal(await p.locator('#track').inputValue(),track);
  assert.equal(pickers.length,2);
  const original=await p.evaluate(()=>window.originalReads);
  await (await choose()).setFiles({name:'original.png',mimeType:'image/png',buffer:smallLabel});
  await p.waitForFunction(count=>window.originalReads>count,original,{timeout:15000});
  await first.waitFor();
  assert.equal(await p.locator('#track').inputValue(),track);
  console.log('PASS',engine.name(),'native photo 4608x3456, original tiny bars, max video constraints, retry and gallery');
  console.log('PASS',engine.name(),'full photo, label at top, still capture cancellation, rotated label at right in camera and gallery');
  assert.equal(await p.evaluate(()=>window.cameraRequests),0);
  console.log('PASS',engine.name(),'gallery cancellation, no extra chooser or camera, repeat selection');
  console.log('PASS',engine.name(),'direct camera, cancel, manual capture, access denied and separate gallery');
  assert.deepEqual(errors,[]);
  console.log('PASS',engine.name(),'native numeric input, scan focus, edit, shared track, resize, continuous mode, live pause, retry and resume')
 }finally{await browser.close()}
}
(async()=>{for(const engine of [chromium,firefox])await check(engine)})().catch(err=>{console.error(err);process.exitCode=1});
