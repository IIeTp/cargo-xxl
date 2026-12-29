const bankCost=o=>info(o).cost?currencyText(info(o).cost,info(o).currency):'';
const camera=$('cameraView'),sheet=$('weightSheet'),shutter=$('shutter');
let feed=null,tick=null,epoch=0,readFrame=null;
function cameraTitle(){
 $('cameraTitle').textContent=flowMode?$('arrivalCount').textContent:'Сканирование с весом'
}
function returnResult(){
 if(!sheet.open)return;
 sheet.removeAttribute('aria-busy');$('skipWeight').disabled=false;$('weightBody').inert=false;
 sheet.close();
 $('weighPanel').append($('result'))
}
// A manual lookup or sound preview may still be playing when the camera opens.
function scheduleFrame(interval=150){
 const remaining=currentCue&&audioContext.state==='running'?currentCue.end-audioContext.currentTime:0;
 if(remaining>0)interval=Math.max(interval,Math.ceil(remaining*1000)+5);
 if(interval)tick=setTimeout(readFrame,interval);else readFrame()
}
function resumeCamera(){
 if(!sheet.open||sheet.hasAttribute('aria-busy'))return;
 returnResult();
 $('track').value='';initial();
 if(readFrame)scheduleFrame()
}
function weightViewport(){
 if(!sheet.open||!window.visualViewport)return;
 const {offsetTop,height}=window.visualViewport;
 sheet.style.setProperty('--visible-top',offsetTop+'px');
 sheet.style.setProperty('--visible-height',height+'px');
 // The keyboard may resize the visual viewport after focus has already moved.
 if(sheet.contains(document.activeElement)&&document.activeElement.matches('.weigh input')){
  document.activeElement.form.scrollIntoView({block:'nearest'})
 }
}
window.visualViewport?.addEventListener('resize',weightViewport);
window.visualViewport?.addEventListener('scroll',weightViewport);
function showWeight(){
 clearTimeout(tick);
 $('weightBody').append($('result'));
 $('weightTitle').textContent='Взвешивание';
 $('skipWeight').textContent=$('result').querySelector('.weigh input:not([readonly])')?'Пропустить':'Продолжить';
 sheet.showModal();weightViewport();$('weightBody').scrollTop=0
}
$('skipWeight').onclick=resumeCamera;
sheet.oncancel=e=>{e.preventDefault();resumeCamera()};
$('closeCamera').onclick=()=>{stop();$('scanHint').textContent=helpText};
camera.oncancel=e=>{e.preventDefault();$('closeCamera').click()};

function stop(){
 epoch++;clearTimeout(tick);readFrame=null;
 shutter.disabled=true;shutter.hidden=true;
 returnResult();
 if(camera.open){
  camera.close();
  $('live').after($('scanEvent'))
 }
 if(feed)feed.getTracks().forEach(t=>t.stop());
 feed=null;frame=null;$('video').srcObject=null;$('lens').hidden=true;$('liveText').textContent=flowMode?'Начать сканирование':'Сканировать штрихкод';
 flushScanLists()
}
function switchPage(page){
 if(!$(page.toLowerCase()+'Page').hidden)return;
 // Read the old viewport before changing panel visibility. On the first
 // navigation there is no previous tab to scroll back to the top.
 const opening=document.querySelector('main').hasAttribute('inert');
 if(!opening){
  const scroller=pageScroller();
  if(scroller.scrollTop??window.scrollY)scroller.scrollTo(0,0)
  // Saving scroll state can force layout. Keep the old panels in place
  // for this read and preserve import hashes during the initial opening.
  if(typeof history!=='undefined'){
   const hash={Scan:flowMode?'#arrivals':'',Orders:'#orders',People:'#people',Freight:'#freight',Bank:'#statement'}[page];
   if(location.hash!==hash)history.replaceState(null,'','/'+hash)
  }
 }
 stop();$('scanHint').textContent=helpText;
 if(page==='Scan'&&scanPending)initial();
 if(page==='Scan'&&flowMode)renderArrivals();
 if(page==='Scan'&&!flowMode&&$('result').querySelector('.parcel-header'))lookup($('track').value,{reveal:false});
 if(page==='Freight'){renderLoads();refreshForm()}
 for(const id of ['Scan','Orders','People','Freight','Bank']){
  $(id.toLowerCase()+'Page').hidden=page!==id;$('go'+id).setAttribute('aria-pressed',String(page===id))
 }
 if(page==='Bank'){
  if($('manualBank').hidden)refreshStatement();else drawChoices()
 }
}
for(const id of ['Scan','Orders','People','Freight','Bank'])$('go'+id).onclick=()=>switchPage(id);
function normal(code){
 const text=String(code||'');
 return /[^A-Z0-9]/.test(text)?text.normalize('NFKC').toUpperCase().replace(/[\s-]/g,''):text
}
// All panels need normalized keys for parcel status. Build the groups only
// on the first scan or parcel lookup. Tracking changes reload the workspace.
let tracks,scanPending=true;
const cancelledTracks=new Map();
for(const o of orders)o.trackKey=normal(o.tracking);
function buildTrackIndex(items){
 const index=new Map();
 for(const o of items){
  const key=o.trackKey;
  if(!key)continue;
  // Only use a cancelled import as a fallback when no paid order owns this code.
  if(cancelledImport(o)){cancelledTracks.set(key,o);continue}
  const group=index.get(key);
  if(!group)index.set(key,o);
  else if(Array.isArray(group))group.push(o);
  else index.set(key,[group,o])
 }
 return index
}
const trackIndex=()=>tracks??=buildTrackIndex(orders);
const matches=txt=>trackItems(normal(txt));
function trackItems(key){
 const group=trackIndex().get(key);
 return Array.isArray(group)?group:group?[group]:[]
}
const helpText='Помести штрихкод целиком в рамку по горизонтали.';
function message(title,text){
 const note=el('div','empty');
 const logo=document.querySelector('.brand svg').cloneNode(true);note.append(logo,el('strong','',title),el('p','',text));$('result').replaceChildren(note)
}
function initial(){
 message('Треков в списке · '+trackIndex().size,'Отсканируй посылку, проверь имя получателя и введи вес в граммах.');
 scanPending=false
}
function focusWeight(input){
 input.focus({preventScroll:true});
 if(!compactScan?.matches||document.activeElement!==input)return;
 // Some phones allow an explicit request after the async camera scan. Normal tap-to-type stays enabled.
 try{window.navigator.virtualKeyboard?.show()}catch{}
}
function placeWeightEditor(box,form){
 box.querySelector(camera.open||compactScan?.matches?'.scan-summary':'.scan-load').after(form)
}
function renderParcel(o){
 const card=el('article','parcel-card'),state=parcelState(o);
 card.dataset.id=o.id;
 const cover=parcelCover(o,camera.open?null:()=>showOrder(o,matches(o.tracking)));
 cover.append(el('span','tag '+state,parcelLabel(state)));
 const box=el('div','card-body'),top=el('div','parcel-header');
 top.append(el('small','',o.tracking),el('strong','',yuan(o.amount)));
 box.append(el('h2','item-name',o.title),el('p','item-details',[o.variant,o.qty+' шт.'].filter(Boolean).join(' · ')),top);
 card.append(cover,box);$('result').append(card);
 const summary=el('div','meta scan-summary'),meta=el('div','meta');
 const current=info(o);
 const owner=el('b','',current.who||'Не указан');
 summary.append(el('div','','Получатель'),owner,el('div','','Стоимость покупки'),el('b','',creditedTo(o)?byn(netCost(o)):bankCost(o)||'Нет данных'));
 if(creditedTo(o))meta.append(el('div','','Возврат'),el('b','','+'+byn(creditedTo(o))));
 for(const [k,v] of [['Перевозчик',o.carrier],['Заказ',shopReference(o)],['Оформлен',o.date.slice(0,10).split('-').reverse().join('.')]])meta.append(el('div','',k),el('b','',v));
 if(valueOfOrder(o)!==null){
  if(o.qty>1)meta.append(el('div','','За единицу'),el('b','',unitValue(netCost(o),o.qty,'BYN')));
  if(o.amount)meta.append(el('div','','Курс за 1 ¥'),el('b','',rateFor(o)+' BYN'));
  if(matchesBank(o))meta.append(el('div','',sourceName(o)),el('b','',formatDay(debitOf(o).date)))
 }
 box.append(summary,meta);
 const l=loadFor(o);
 const group=el('button','link wide scan-load',l?loadName(l):'+ В сборный груз');
 group.onclick=()=>l?showLoads(l.id):loadDialog('assign',[o]);box.append(group);
 if(!activeParcel(o)){
  if(weightOf(o))meta.append(el('div','','Вес'),el('b','',grams(weightOf(o))));
  if(freight(o)!==null)meta.append(el('div','','Доставка'),el('b','',byn(freight(o))));
  box.append(el('p','dim',delivered(o)?'Груз доставлен '+loadDate(l.delivered)+'. Повторная приёмка не нужна.':
   'Посылка в истории. Изменить статус можно в «Покупках».'));
  return
 }
 placeWeightEditor(box,weightEditor(o));
 const edit=el('div','receiver'),label=el('label','','Кому отправить');
 const picker=recipientPicker('Получатель · '+o.title,whoKey(o),name=>{
  if(name===whoKey(o))return;
  editInfo(o).who=name;owner.textContent=name||'Не указан';
  refreshLogistics();savedNotice('Получатель обновлён')
 });
 label.htmlFor=picker.box.querySelector('select').id='rec-'+o.id;
 edit.append(label,picker.box);
 const pay=el('button','link wide',valueOfOrder(o)===null?'Ввести списание в BYN':'Изменить сумму списания');
 pay.onclick=()=>{
  if(o.manual){
   if(camera.open)stop();
   if(loadFor(o)&&loadFor(o).status!=='open')return showOrder(o);
   return openManual({edit:o})
  }
  beginPayment(o)
 };
 const change=el('details');change.append(el('summary','','Изменить получателя или списание'),edit,pay);box.append(change)
}
function lookup(raw,{reveal=true,scanned=false}={}){
 if(flowMode)setScanMode(false);
 // A manual receipt may restore a lookup before the first page opens.
 scanPending=false;
 const live=scanned&&!!feed&&camera.open;
 if(!live)stop();
 if(!live)$('scanEvent').hidden=true;
 const result=matches(raw);$('track').value=normal(raw).slice(0,64);
 $('scanHint').textContent=scanned?'Штрихкод прочитан · '+normal(raw):helpText;
 if(!result.length){
  message(scanned?'Штрихкод прочитан':'Трек не найден',
   normal(raw)+' · '+(trackIndex().size?'В покупках нет такого трека. Проверь номер или обнови заказы.':'В базе пока нет треков. Добавь заказы в разделе «Покупки».'));
  offerManual(normal(raw));
  return
 }
 $('result').replaceChildren();if(result.length>1)$('result').append(el('p','dim multi','Один трек · позиций '+result.length+'. Взвесь каждую отдельно.'));for(const o of result)renderParcel(o);
 const again=el('button','wide','Следующая посылка');again.id='again';
 again.onclick=()=>{$('scanEvent').hidden=true;$('track').value='';initial();$('scanHint').textContent=helpText;pageScroller().scrollTo(0,0);$('live').focus({preventScroll:true})};
 if(live)showWeight();else $('result').append(again);
 if(!live&&reveal&&innerWidth<821)$('result').scrollIntoView({block:'start'});
 if(reveal&&scanned){
  const first=$('result').querySelector('.weigh input:not([readonly])');
  if(first){
   focusWeight(first);
   if(compactScan?.matches)requestAnimationFrame(()=>{
    if(document.activeElement===first)first.form.scrollIntoView({block:'nearest'})
   })
  }
 }
}
$('searchBox').onsubmit=e=>{
 e.preventDefault();const input=$('track'),value=input.value;
 if(!flowMode){
  const found=matches(value);
  lookup(value);
  if(normal(value))playTone(!found.length?'missing':found.some(o=>receiptOf(o)||!activeParcel(o))?'repeat':'new');
  return
 }
 if(scanningReceipt||!normal(value))return;
 prepareSound();input.value='';input.focus();return recordScan(value)
};
$('track').oninput=()=>{if(feed)stop();$('scanEvent').hidden=true;$('scanHint').textContent=helpText;initial()};
let frame=null;
function scanRegion(canvas,src,x,y,w,h,width,height,live){
 if(canvas.width!==width)canvas.width=width;
 if(canvas.height!==height)canvas.height=height;
 const ctx=canvas.getContext('2d',{willReadFrequently:true});
 if(!live){ctx.fillStyle='#fff';ctx.fillRect(0,0,width,height)}
 ctx.drawImage(src,x,y,w,h,0,0,width,height);
 const pixels=ctx.getImageData(0,0,width,height);
 return ParcelCode.scan(pixels.data,width,height,live)
}
function scanGuideFrame(src){
 const w=src.videoWidth,h=src.videoHeight;
 if(!w||!h)return '';
 const guide=$('scanGuide'),scaleToScreen=Math.max(src.clientWidth/w,src.clientHeight/h);
 const cropW=Math.min(w,guide.offsetWidth/scaleToScreen);
 const cropH=Math.min(h,guide.offsetHeight/scaleToScreen);
 if(!cropW||!cropH)return '';
 const scale=Math.min(1,1280/Math.max(cropW,cropH));
 const width=Math.max(1,Math.round(cropW*scale));
 // Keep horizontal barcode detail and sample the full guide height.
 // Cap live RGBA readback at 384 KiB even for high-resolution cameras.
 const rows=Math.max(1,Math.round(cropH*scale));
 const height=Math.min(rows,128,Math.floor(96*1024/width));
 frame??=document.createElement('canvas');
 return scanRegion(frame,src,(w-cropW)/2,(h-cropH)/2,cropW,cropH,width,height,true)
}
async function scanStill(src,ticket){
 const w=src.videoWidth||src.naturalWidth,h=src.videoHeight||src.naturalHeight;
 if(!w||!h||ticket!==epoch)return '';
 const canvas=document.createElement('canvas');
 // The overview catches labels spanning multiple tiles. Keep the original for fine bars.
 const scale=Math.min(1,2000/Math.max(w,h));
 const code=scanRegion(canvas,src,0,0,w,h,Math.max(1,Math.round(w*scale)),Math.max(1,Math.round(h*scale)),false);
 if(code||scale===1)return code;
 // Read 1:1, with at least 512 px of overlap and a final tile flush with each edge.
 const width=Math.min(w,1536),height=Math.min(h,1536);
 const columns=Math.ceil((w-width)/1024),rows=Math.ceil((h-height)/1024);
 for(let row=0;row<=rows;row++){
  const y=Math.min(row*1024,h-height);
  for(let col=0;col<=columns;col++){
   await new Promise(resolve=>setTimeout(resolve,0));
   if(ticket!==epoch)return '';
   const x=Math.min(col*1024,w-width);
   const value=scanRegion(canvas,src,x,y,width,height,width,height,false);
   if(value)return value
  }
 }
 return ''
}
async function readPhoto(file,ticket){
 const url=URL.createObjectURL(file);
 try{
  const img=new Image();img.src=url;await img.decode();
  return await scanStill(img,ticket)
 }finally{URL.revokeObjectURL(url)}
}
async function scanPhoto(file){
 if(scanningReceipt)return;
 stop();$('scanEvent').hidden=true;const ticket=epoch;$('track').value='';$('scanHint').textContent='Читаю штрихкод…';initial();
 try{
  const code=await readPhoto(file,ticket);
  if(ticket!==epoch)return;
  if(code){
   $('scanHint').textContent=helpText;await recordScan(code)
  }else $('scanHint').textContent='Не удалось прочитать код. Сними ближе, без бликов и с полями по краям штрихкода.'
 }catch{if(ticket===epoch)$('scanHint').textContent='Фото не открылось. Попробуй JPEG или PNG.'}
}
const gallery=$('gallery');
$('choose').onclick=()=>{
 if(scanningReceipt)return;
 prepareSound();
 // Firefox for Android adds a camera intent for every image/ MIME filter,
 // even without capture. Extension filters use its saved-file path instead.
 if(/Android.*Firefox\//i.test(navigator.userAgent)){
  gallery.setAttribute('accept','.jpg,.jpeg,.jfif,.png,.webp,.avif,.heic,.heif,.gif,.bmp')
 }
 gallery.click()
};
// Leave the current scan intact on cancel or an empty change. Only scanPhoto
// resets it, once an actual file has been selected.
gallery.onchange=()=>{
 const file=gallery.files[0];
 gallery.value='';
 if(file)scanPhoto(file)
};
$('take').onclick=()=>openCamera('photo');
$('live').onclick=()=>openCamera('live');
// Soft preferences let the browser choose a real mode, including on cameras that
// report width and height maxima from different orientations or aspect ratios.
function photoFrame(width,height){
 return {width:{ideal:width},height:{ideal:height},resizeMode:{ideal:'none'}}
}
async function preferPhotoFrame(track){
 if(!track?.getCapabilities||!track.applyConstraints)return;
 try{
  const {width,height}=track.getCapabilities();
  if(!width?.max||!height?.max)return;
  const current=track.getSettings?.();
  if(current?.width===width.max&&current.height===height.max)return;
  await track.applyConstraints(photoFrame(width.max,height.max))
 }catch{
  // The already-open stream stays usable if the camera cannot switch modes.
 }
}
async function takeStill(track,ticket){
 const capture=new window.ImageCapture(track);
 let caps;
 try{caps=await capture.getPhotoCapabilities?.()}catch{}
 if(ticket!==epoch)return;
 const imageWidth=caps?.imageWidth?.max,imageHeight=caps?.imageHeight?.max;
 if(imageWidth&&imageHeight){
  try{return await capture.takePhoto({imageWidth,imageHeight})}
  catch{if(ticket!==epoch)return}
 }
 // Some cameras reject the largest pair but can still produce a native photo.
 return capture.takePhoto()
}
async function capturePhoto(ticket){
 const track=feed.getVideoTracks?.()[0];
 if(window.ImageCapture?.prototype?.takePhoto&&track){
  try{
   const shot=await takeStill(track,ticket);
   if(ticket!==epoch)return '';
   return await readPhoto(shot,ticket)
  }catch{
   // Some cameras expose the API but cannot take a still on this track.
  }
 }
 if(ticket!==epoch)return '';
 // Keep every tile on the same frame, even when the phone moves after capture.
 const video=$('video');
 video.pause?.();
 let code;
 try{code=await scanStill(video,ticket);return code}
 finally{if(!code&&ticket===epoch)await video.play()}
}
shutter.onclick=async()=>{
 if(!feed||shutter.disabled||scanningReceipt)return;
 const ticket=epoch;
 shutter.disabled=true;
 $('cameraHint').textContent='Читаю штрихкод…';
 let code;
 try{code=await capturePhoto(ticket)}
 catch{
  if(ticket===epoch)$('cameraHint').textContent='Кадр недоступен. Попробуй ещё раз.';
  return
 }finally{if(ticket===epoch)shutter.disabled=false}
 if(ticket!==epoch)return;
 if(!code){
  $('cameraHint').textContent='Штрихкод не читается. Поднеси ближе и сними ещё раз.';
  return
 }
 stop();$('scanHint').textContent=helpText;
 return recordScan(code)
};
async function openCamera(mode,onCode=null){
 if(feed||!$('lens').hidden){stop();$('scanHint').textContent=helpText;return}
 if(scanningReceipt)return;
 prepareSound();stop();
 const token=epoch,photo=mode==='photo';
 if(!onCode){initial();$('track').value=''}
 $('scanEvent').hidden=true;$('lens').hidden=false;
 $('liveText').textContent='Остановить камеру';
 shutter.hidden=!photo;
 $('scanGuide').hidden=photo;
 if(photo)$('cameraTitle').textContent='Фото штрихкода';else cameraTitle();
 $('cameraHint').textContent='Разреши доступ к камере';
 $('cameraHint').before($('scanEvent'));camera.showModal();
 try{
  // The video element previews at camera speed. scheduleFrame controls
  // barcode reads independently of the negotiated resolution and rate.
  const video={facingMode:{ideal:'environment'},width:{ideal:1920},height:{ideal:1080}};
  // A high ideal is a preference, not a minimum or a canvas allocation. Refine
  // it from the selected rear camera once permission exposes its capabilities.
  const preferred=photo?{facingMode:video.facingMode,...photoFrame(8192,8192)}
   :{...video,frameRate:{ideal:30,max:30}};
  let stream;
  try{
   stream=await navigator.mediaDevices.getUserMedia({video:preferred,audio:false})
  }catch(error){
   if(token!==epoch||error.name!=='OverconstrainedError')throw error;
   stream=await navigator.mediaDevices.getUserMedia({video,audio:false})
  }
  if(token!==epoch){stream.getTracks().forEach(t=>t.stop());return}
  feed=stream;
  if(photo)await preferPhotoFrame(stream.getVideoTracks?.()[0]);
  if(token!==epoch)return;
  const vid=$('video');vid.srcObject=feed;await vid.play();
  if(token!==epoch)return;
  for(const track of stream.getTracks())track.addEventListener?.('ended',()=>{
   if(token===epoch){stop();$('scanHint').textContent='Камера отключена. Запусти сканирование снова.'}
  });
  if(photo){
   $('cameraHint').textContent='';
   shutter.disabled=false;
   return
  }
  $('scanHint').textContent=flowMode?'После сигнала покажи следующий штрихкод.':helpText;
  $('cameraHint').textContent=onCode?'Наведи камеру на трек-номер':$('scanHint').textContent;
  let candidate='',consecutive=0,held='',blanks=0;
  // Accept a stable code once. A different label can follow immediately.
  // Three empty frames re-arm the same label after it leaves the guide.
  const step=async()=>{
   if(token!==epoch||sheet.open)return;
   let key='';try{key=normal(scanGuideFrame(vid))}catch{}
   if(key){
    blanks=0;consecutive=key===candidate?consecutive+1:1;candidate=key;
    if(held!==key&&consecutive>=(matches(key).length?2:3)&&!scanningReceipt){
     held=key;
     if(onCode){stop();onCode(key);return}
     const cue=await recordScan(key);
     if(cue&&token===epoch){
      // Keep video visible, but do not copy pixels while the cue plays.
      tick=afterCue(cue,step);
      return
     }
    }
   }else{
    consecutive=0;candidate='';
    if(++blanks>=3)held=''
   }
   if(token===epoch&&!sheet.open)scheduleFrame()
  };
  readFrame=step;scheduleFrame(0)
 }catch(error){
  if(token!==epoch)return;
  stop();
  if(onCode)return onCode('',error.name==='NotAllowedError'?'Разреши доступ к камере в настройках сайта.':'Камера недоступна. Введи трек вручную.');
  $('scanHint').textContent=error.name==='NotAllowedError'
   ?'Разреши доступ к камере в настройках сайта или выбери фото из галереи.'
   :'Не удалось открыть камеру. Проверь, свободна ли она, или выбери фото из галереи.'
 }
}
window.addEventListener('pagehide',stop);
document.addEventListener('visibilitychange',()=>{if(document.hidden&&!$('lens').hidden){stop();$('scanHint').textContent=helpText}});
