// Feed synthetic frames through the production decoder and UI. Use the same
// temporary C server as test-loads. Only video, timers and speakers are fakes.
import {strict as assert} from 'node:assert';
import {execFileSync} from 'node:child_process';
import vm from 'node:vm';
export async function checkArrivals(parseHTML,base,request,read){
 const {document,window}=parseHTML(await (await request('/')).text());
 const $=id=>document.getElementById(id);
 const image=code=>{
  const png=execFileSync('zint',['-b','CODE128','--quietzones','--scale=2','--notext','--filetype=PNG','--direct','-d',code]);
  return execFileSync('magick',['png:-','-background','white','-gravity','center','-extent','800x96','-depth','8','rgba:-'],{input:png})
 };
 const first=image('YT000001'),second=image('YT000002'),missing=image('YT000003'),blank=Buffer.alloc(800*96*4,255);
 let pixels=first,stops=0,tick,timerId=0,offline=false,now=1,busyUntil=0;
 const overlap=[];
 const canvas={getContext:()=>({fillRect(){},drawImage(){},getImageData(){
  if(now<busyUntil)overlap.push(Math.round(1000*(busyUntil-now)));
  return {data:pixels}
 }})};
 const create=document.createElement.bind(document);
 document.createElement=tag=>tag==='canvas'?canvas:create(tag);
 const calls=[],cues=[];
 const capture=[];
 let unsupported=false;
 const navigator={userAgent:'Mozilla/5.0 (Android 14; Mobile; rv:140.0) Gecko/140.0 Firefox/140.0',mediaDevices:{getUserMedia:async config=>{
  capture.push(config);
  if(unsupported&&config.video.frameRate)throw new DOMException('Fixed camera rate','OverconstrainedError');
  return {getTracks:()=>[{stop(){stops++}}]}
 }}};
 const vid=$('video');
 Object.defineProperties(vid,{videoWidth:{value:800},videoHeight:{value:600},clientWidth:{value:800},clientHeight:{value:600}});
 Object.defineProperties($('scanGuide'),{offsetWidth:{value:800},offsetHeight:{value:96}});
 for(const modal of [$('cameraView'),$('weightSheet')]){
  modal.showModal=()=>{modal.open=true};modal.close=()=>{modal.open=false}
 }
 vid.play=async()=>{};
 window.scrollTo=()=>{};
 window.AudioContext=class{
  state='running';sampleRate=48000;
  get currentTime(){return now}
  createBuffer(channels,size,rate){
   const samples=new Float32Array(size);
   return {duration:size/rate,getChannelData:()=>samples}
  }
  createBufferSource(){return {connect(){},start(t){
   busyUntil=t+this.buffer.duration;
   cues.push(this.buffer)
  }}}
  createGain(){return {gain:{setValueAtTime(){},linearRampToValueAtTime(){}},connect(){}}}
 };
 const sandbox=vm.createContext({document,window,navigator,URL,Blob,AbortSignal,TextDecoder,TextEncoder,atob,console,innerWidth:1000,
  location:new URL(base+'/#arrivals'),setTimeout:(cb,ms)=>{tick=()=>{now+=ms/1000;return cb()};return ++timerId},
  clearTimeout:id=>{if(id===timerId)tick=null},
  fetch:(path,opts)=>{
   if(path==='/api/arrivals'){
    if(offline)throw Error('offline');
    calls.push(JSON.parse(opts.body))
   }
   return request(path,opts)
  }});
 for(const script of document.querySelectorAll('script'))await vm.runInContext(script.textContent,sandbox);
 const event={preventDefault(){}};
 const frame=async (data,n=1)=>{
  pixels=data;
  for(let i=0;i<n;i++){
   const run=tick;tick=null;assert.equal(typeof run,'function','camera must keep reading');await run()
  }
 };
 // The fake speaker never emits "ended". Advance the safety timeout while
 // the scan is awaiting playback, before allowing another camera frame.
 const weighFrame=async (data,close=false)=>{
  const pending=frame(data);
  for(let i=0;!tick&&i<200;i++)await new Promise(resolve=>setTimeout(resolve,5));
  assert.ok(tick&&!$('weightSheet').open,'no weight form or keyboard while the cue plays');
  if(close)$('closeCamera').onclick();
  await tick();await pending
 };
 const before=await read();
 const pending=()=>[...$('rows').children].filter(r=>!r.hidden).length;
 $('chinaFilter').querySelector('[value="pending"]').selected=true;$('chinaFilter').onchange();
 assert.equal(pending(),3);
 assert.equal($('weighPanel').hidden,true);
 assert.equal($('arrivalCount').textContent,'Прибыло 0 из 2');
 const hiddenList=$('arrivalList').firstElementChild;
 assert.ok(hiddenList);
 // Firefox for Android adds a capture intent when any filter starts with image/.
 const gallery=$('gallery');
 let picks=0;
 gallery.onclick=()=>picks++;
 $('choose').onclick();
 const filters=gallery.getAttribute('accept').split(',');
 assert.ok(filters.every(filter=>filter.startsWith('.')),'request saved files without Android capture intents');
 assert.ok(['.jpg','.jpeg','.png','.webp'].every(ext=>filters.includes(ext)));
 assert.ok(!gallery.hasAttribute('capture'));
 gallery.dispatchEvent(new window.Event('cancel',{bubbles:true}));
 assert.equal(picks,1);
 assert.equal(capture.length,0);
 assert.equal(calls.length,0);
 await $('live').onclick();
 assert.ok(!$('scanGuide').hidden,'automatic scanner shows the guide');
 assert.equal(cues.length,0);
 await frame(first,5);
 assert.equal(calls.length,1);assert.equal(cues.length,1);
 assert.equal($('cameraTitle').textContent,'Прибыло 1 из 2');
 assert.equal($('eventKind').textContent,'Посылка прибыла');
 console.log('Live scan budget',JSON.stringify(capture[0]),'rebuilt list',hiddenList!==$('arrivalList').firstElementChild,'changed purchase filter',pending()!==3);
 assert.ok(hiddenList===$('arrivalList').firstElementChild,'no card rebuild behind the live camera');
 assert.equal(pending(),3,'reconcile hidden purchases when leaving the camera');
 assert.equal(capture[0].audio,false);
 const {width,height,frameRate}=capture[0].video;
 assert.equal(width.ideal,1920);
 assert.equal(height.ideal,1080);
 assert.equal(frameRate.ideal,30);
 assert.equal(frameRate.max,30);
 for(const constraint of [width,height,frameRate]){
  assert.equal(constraint.min,undefined,'allow a lower resolution or frame rate');
  assert.equal(constraint.exact,undefined,'allow a lower resolution or frame rate')
 }
 assert.equal($('result').querySelector('.weigh'),null);
 await frame(blank,1);await frame(first,2);assert.equal(calls.length,1);
 const blankStart=now;
 await frame(blank,3);
 assert.ok(now-blankStart>=0.449,'decode at most once per 150 ms while searching');
 await frame(first,4);
 assert.equal($('eventKind').textContent,'Уже отмечена');
 assert.equal(cues.length,2);assert.notEqual(cues[0],cues[1]);
 assert.equal($('cameraTitle').textContent,'Прибыло 1 из 2');
 await frame(missing,5);
 assert.equal(cues.length,3);assert.equal(new Set(cues).size,3);
 assert.equal($('eventKind').textContent,'Трек не найден');
 assert.equal(calls.length,2);
 await frame(second,2);
 assert.equal(cues[3],cues[0],'reuse the first cue when another parcel arrives');
 assert.equal($('cameraTitle').textContent,'Прибыло 2 из 2');
 assert.ok(hiddenList===$('arrivalList').firstElementChild,'repeat and missing must not redraw the list');
 assert.deepEqual(overlap,[],'camera frame read during scanner cue (ms remaining)');
 assert.equal(stops,0);
 await $('live').onclick();assert.equal(stops,1);
 assert.equal($('arrivalCount').textContent,'Прибыло 2 из 2');
 assert.equal($('showUnknown').textContent,'Не найдены · 1');
 assert.equal(pending(),0,'closing the camera applies both receipts, including the shared track');
 assert.equal($('leftCount').textContent,'Всё на месте');
 const received=await read();
 assert.equal(received.version,before.version);
 assert.deepEqual(received.saved,before.saved);
 assert.deepEqual(received.delivery,before.delivery);
 assert.deepEqual(Object.keys(received.arrivals),['YT000001','YT000002']);
 // A single locale formatter can serve all visible receipt labels.
 vm.runInContext(`
  let receiptFormats=0;
  const formatDate=Intl.DateTimeFormat,formatLocal=Date.prototype.toLocaleString;
  Intl.DateTimeFormat=new Proxy(formatDate,{construct(target,args){
   if(args[1]?.minute)receiptFormats++;
   return Reflect.construct(target,args)
  }});
  Date.prototype.toLocaleString=function(...args){
   if(args[1]?.minute)receiptFormats++;
   return formatLocal.apply(this,args)
  }
 `,sandbox);
 $('showReceived').onclick();
 const labels=$('arrivalList').textContent;
 for(const {stamp} of Object.values(received.arrivals)){
  const date=new Date(stamp.replace(' ','T')+'Z');
  const time=date.toLocaleString('ru-RU',{day:'2-digit',month:'2-digit',hour:'2-digit',minute:'2-digit'});
  assert.ok(labels.includes('Прибыла · '+time),labels)
 }
 assert.ok(vm.runInContext('receiptFormats',sandbox)<=1,'allocated a date formatter per receipt');
 vm.runInContext('Intl.DateTimeFormat=formatDate;Date.prototype.toLocaleString=formatLocal',sandbox);
 const undo=$('arrivalList').querySelector('.undo-arrival');await undo.onclick();await undo.onclick();
 assert.equal($('arrivalCount').textContent,'Прибыло 1 из 2');
 assert.ok(!(await read()).arrivals.YT000002);
 assert.equal(pending(),1,'undo puts the in-transit purchase back');
 $('weighMode').onclick();$('track').value='YT000002';$('searchBox').onsubmit(event);
 assert.ok(!(await read()).arrivals.YT000002,'lookup only');
 pixels=second;
 unsupported=true;
 await $('live').onclick();
 assert.equal(capture.length,3,'retry a fixed-rate camera with soft constraints');
 assert.equal(capture.at(-1).video.frameRate,undefined);
 // The manual lookup above is still playing when the camera opens.
 await frame(second);await weighFrame(second);
 assert.equal(stops,1);assert.equal($('lens').hidden,false);
 assert.equal($('weightSheet').open,true);assert.equal($('cameraView').open,true);
 assert.equal(tick,null,'decoder must be paused during weighing');
 assert.equal($('result').querySelectorAll('.weigh').length,1);
 assert.equal($('eventKind').textContent,'Посылка прибыла');
 $('skipWeight').onclick();await frame(second,2);
 assert.equal($('weightSheet').open,false,'a held barcode cannot reopen weighing');
 await frame(blank,3);await frame(second);await weighFrame(second);
 assert.equal($('weightSheet').open,true);
 assert.equal($('eventKind').textContent,'Уже отмечена');
 assert.equal(cues.at(-1),cues[1],'the weighing and continuous modes use the same repeat signal');
 assert.deepEqual(overlap,[],'resuming immediately after skipping weight must respect the cue');
 $('skipWeight').onclick();
 await frame(blank,3);await frame(second);await weighFrame(second,true);
 assert.ok(!$('cameraView').open&&!$('weightSheet').open,'closing during playback must not reopen weighing');
 $('flowMode').onclick();$('sound').onclick();const n=cues.length;
 $('track').value='yt-000 001';await $('searchBox').onsubmit(event);
 assert.equal(cues.length,n);assert.equal($('eventKind').textContent,'Уже отмечена');
 offline=true;
 await $('live').onclick();await frame(second);
 assert.equal($('eventKind').textContent,'Нет подтверждения');assert.equal($('lens').hidden,true);
 offline=false;await $('retryArrival').onclick();assert.equal($('eventKind').textContent,'Уже отмечена');
 // Taking a photo opens a camera without a file chooser or an automatic scan.
 unsupported=false;
 const requests=capture.length,prior=calls.length;
 await $('take').onclick();
 assert.equal(capture.length,requests+1,'open the camera directly for a photo');
 assert.equal(capture.at(-1).video.facingMode.ideal,'environment');
 assert.equal(capture.at(-1).audio,false);
 const photo=capture.at(-1).video;
 assert.ok(photo.width.ideal>1920&&photo.height.ideal>1080,'request full camera detail in photo mode');
 assert.equal(photo.frameRate,undefined,'do not sacrifice resolution to meet the live frame rate');
 assert.equal(photo.resizeMode.ideal,'none','prefer a native uncropped frame');
 assert.ok($('cameraView').open&&!$('shutter').hidden&&!$('shutter').disabled);
 assert.ok($('scanGuide').hidden,'manual photos must show the entire image without a guide');
 assert.doesNotMatch($('cameraHint').textContent,/рамк/);
 assert.equal(tick,null,'wait for an explicit shutter press');
 pixels=Buffer.alloc(800*600*4,255);await $('shutter').onclick();
 assert.equal(calls.length,prior);
 assert.ok($('cameraView').open,'retry a blurry shot without reopening the camera');
 assert.deepEqual([canvas.width,canvas.height],[800,600]);
 first.copy(pixels,800*4*8);await $('shutter').onclick();
 assert.equal(calls.length,prior+1);
 assert.equal($('cameraView').open,false);
 assert.equal($('eventKind').textContent,'Уже отмечена');
 assert.equal(tick,null);
 pixels=blank;
 await $('live').onclick();
 assert.ok(!$('scanGuide').hidden,'automatic scanner restores the guide after a photo');
 assert.deepEqual(capture.at(-1),capture[0],'photo preferences never change the live stream');
 assert.deepEqual([canvas.width,canvas.height],[800,96]);
 $('closeCamera').onclick();
 console.log('PASS: live Code 128 frames, first / repeat / unknown tones, stationary code, continuous loop, standard weighing, no weight edits, mute, undo and retry.');
}
