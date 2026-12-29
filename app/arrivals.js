// One receipt per physical tracking number, separate from weights and payments.
// The response is already keyed by parcel. Keep only its own keys for lookups.
// Skip hashing every tracking number when the workspace has no entries.
function parcelTable(data,present){
 return data&&(present||Object.keys(data).length)?Object.setPrototypeOf(data,null):null
}
let arrivals=parcelTable(initialState.arrivals,initialState.hasArrivals);
const receiptOf=o=>arrivals?.[parcelKey(o)];
function setReceipt(key,receipt){
 if(receipt)(arrivals??=Object.create(null))[key]=receipt;
 else delete arrivals?.[key]
}
const unknownTracks=new Map();
let flowMode=false,receiptTab='Waiting',listLimit=40;
let audioContext=null,cueBuffers=null,currentCue=null,soundOn=true,scanningReceipt=false;
// Hertz, offset and duration in seconds. Keep both notes of the descending
// alert above the bass range, even on a small phone speaker.
const scanTones={
 new:[[1568,0,.17]],
 repeat:[[1175,0,.09],[1175,.14,.09]],
 missing:[[932,0,.12],[622,.15,.16]]
};
const scanPeak=.86;

// Build each entire cue once, before camera capture. During scanning only
// one source needs to start, even for signals containing two notes.
function makeCue(ctx,notes){
 const rate=ctx.sampleRate;
 const [,offset,length]=notes.at(-1);
 const buffer=ctx.createBuffer(1,Math.ceil(rate*(offset+length)),rate);
 const samples=buffer.getChannelData(0);
 for(const [hz,delay,duration] of notes){
  const start=Math.round(rate*delay),count=Math.round(rate*duration);
  for(let i=0;i<count;i++){
   const envelope=Math.min(1,i/(rate*.006),(count-1-i)/(rate*.015));
   samples[start+i]=scanPeak*envelope*Math.sin(2*Math.PI*hz*i/rate)
  }
 }
 return buffer
}
function prepareSound(){
 if(!soundOn)return;
 try{
  const Audio=window.AudioContext||window.webkitAudioContext;
  if(!audioContext||audioContext.state==='closed'){
   currentCue=null;cueBuffers=null;
   audioContext=new Audio({latencyHint:'balanced'})
  }
  if(audioContext.state!=='running')audioContext.resume().catch(soundUnavailable)
  if(!cueBuffers)cueBuffers=Object.fromEntries(Object.entries(scanTones).map(([kind,notes])=>[kind,makeCue(audioContext,notes)]))
 }catch{soundUnavailable()}
}
function soundUnavailable(){
 $('soundLabel').textContent='Звук недоступен';
 $('soundHint').textContent='Браузер заблокировал звук. Проверь разрешения и громкость.'
}
function fadeCue(){
 if(!currentCue)return;
 const {output,end}=currentCue;
 currentCue=null;
 const now=audioContext.currentTime;
 if(now>=end)return;
 // Silence the whole cue, including a second pulse that has not started yet.
 output.gain.setValueAtTime(1,now);
 output.gain.linearRampToValueAtTime(0,now+.006)
}
function playTone(kind){
 if(!soundOn)return;
 prepareSound();
 const ctx=audioContext,buffer=cueBuffers?.[kind];if(!ctx||!buffer)return;
 try{
  fadeCue();
  const source=ctx.createBufferSource(),output=ctx.createGain();
  source.buffer=buffer;source.connect(output);output.connect(ctx.destination);
  const start=ctx.currentTime+.02;
  source.start(start);
  currentCue={output,end:start+buffer.duration};
  return source
 }catch{soundUnavailable()}
}
// A cold or resumed audio output can take longer than the buffer duration.
// Prefer its actual end event, but never block scanning on a stalled device.
function afterCue(source,resume){
 const finish=()=>{clearTimeout(timer);source.onended=null;return resume()};
 const timer=setTimeout(finish,750);
 source.onended=finish;
 return timer
}
$('sound').onclick=()=>{
 soundOn=!soundOn;$('sound').setAttribute('aria-pressed',String(soundOn));
 $('soundLabel').textContent=soundOn?'Звук включён':'Без звука';
 $('soundHint').textContent='';if(soundOn)prepareSound();else fadeCue()
};
for(const button of $('testTones').querySelectorAll('button')){
 button.onclick=()=>{
  if(!soundOn){$('soundHint').textContent='Сначала включи звук сканера.';return}
  $('soundHint').textContent='';playTone(button.dataset.tone)
 }
}

// Keep progress just above the viewfinder on a phone.
const compactScan=window.matchMedia?.('(max-width:820px)');
function placeSummary(){
 const target=compactScan?.matches?$('cameraView'):$('arrivalTabs');
 target.before($('arrivalSummary'));
 for(const form of $('result').querySelectorAll('.weigh'))placeWeightEditor(form.parentElement,form)
}
compactScan?.addEventListener('change',placeSummary);
placeSummary();
function setScanMode(flow){
 if(flowMode===flow)return;
 stop();flowMode=flow;
 $('flowMode').setAttribute('aria-pressed',String(flow));
 $('weighMode').setAttribute('aria-pressed',String(!flow));
 $('scanSubtitle').textContent=flow?'Сканируй подряд без ввода веса.':'Укажи вес каждой позиции в посылке.';
 $('weighPanel').hidden=flow;$('flowPanel').hidden=!flow;$('arrivalSummary').hidden=!flow;
 $('scanEvent').hidden=true;$('scanHint').textContent=helpText;
 $('track').value='';$('enterTrack').textContent=flow?'Отметить':'Найти';
 $('liveText').textContent=flow?'Начать сканирование':'Сканировать штрихкод';
 initial();if(flow)renderArrivals();
 if(typeof history!=='undefined'&&!document.querySelector('main').hasAttribute('inert')){
  history.replaceState(null,'',flow?'/#arrivals':'/')
 }
}
$('flowMode').onclick=()=>setScanMode(true);
$('weighMode').onclick=()=>setScanMode(false);
function openArrivalScanner(){
 receiptTab='Waiting';listLimit=40;
 switchPage('Scan');setScanMode(true)
}
const receiptTabs=['Waiting','Received','Unknown'];
for(const name of receiptTabs)$('show'+name).onclick=()=>{receiptTab=name;listLimit=40;renderArrivals()};
let arrivalOverview;
function overview(){
 if(arrivalOverview)return arrivalOverview;
 // The progress counter excludes archived and cancelled parcels. Their tracks
 // are still recognised by the scanner without reopening them.
 const grouped=parcels(actual.filter(o=>!delivered(o)&&billable(o)));
 const received=[],waiting=[];
 let noCode=0;
 for(const items of grouped){
  if(receiptOf(items[0]))received.push(items);
  else{waiting.push(items);if(!items[0].trackKey)noCode++}
 }
 return arrivalOverview={total:grouped.length,received,waiting,noCode}
}
let receiptFormat;
function receiptTime(r){
 const date=new Date(r.stamp.replace(' ','T')+'Z');
 if(Number.isNaN(date.getTime()))return date.toString();
 receiptFormat??=new Intl.DateTimeFormat('ru-RU',{day:'2-digit',month:'2-digit',hour:'2-digit',minute:'2-digit'});
 return receiptFormat.format(date)
}
const arrivalFilters=listFilters('arrival',renderArrivals,{
 fields:[personField,chinaField,loadField],
 sort:[['default','По порядку'],...productSort.slice(1,3)]
});
function renderArrivals(){
 if(!flowMode)return;
 const data=overview(),{total,received,waiting,noCode}=data,got=received.length;
 $('arrivalCount').textContent='Прибыло '+got+' из '+total;
 if(camera.open)cameraTitle();
 $('leftCount').textContent=total&&!waiting.length?'Всё на месте':'Осталось · '+waiting.length;
 $('arrivalBar').max=total||1;$('arrivalBar').value=got;
 $('arrivalNote').textContent=receiptTab==='Unknown'?'Эти треки не засчитаны. Список хранится до обновления страницы.':
  noCode?'Без трека · '+noCode+'. Обнови данные из магазина, чтобы их отсканировать.':'Один трек считается одной посылкой.';
 // The scanner and progress above always use every parcel, even with a filter.
 const filters=arrivalFilters.read();
 // An unknown track has no linked purchase, recipient or price.
 arrivalFilters.host.classList.toggle('search-only',receiptTab==='Unknown');
 if(receiptTab==='Received'&&!data.ordered){
  received.sort((a,b)=>receiptOf(b[0]).id-receiptOf(a[0]).id);
  data.ordered=true
 }
 const filtering=filters.query||filters.filtered;
 const pending=filtering?waiting.filter(row=>matchesGroup(row,filters)):waiting;
 const arrived=filtering?received.filter(row=>matchesGroup(row,filters)):received;
 const unknown=[...unknownTracks].reverse().filter(([code])=>filterText(filters.query,code));
 for(const [i,name] of receiptTabs.entries()){
  const b=$('show'+name);b.setAttribute('aria-pressed',String(receiptTab===name));
  b.textContent=['Ожидаются','Прибыли','Не найдены'][i]+' · '+[pending.length,arrived.length,unknown.length][i]
 }
 const list=$('arrivalList');
 let rows=receiptTab==='Waiting'?pending:receiptTab==='Unknown'?unknown:arrived;
 if(receiptTab!=='Unknown'&&filters.sort!=='default'){
  if(!filtering)rows=rows.slice();
  sortProducts(rows,filters.sort,items=>items)
 }
 if(!rows.length||receiptTab==='Unknown'){arrivalGallery.clear();list.replaceChildren()}
 else if(list.querySelector('.arrival-item,.empty'))list.replaceChildren();
 if(!rows.length){
  const sourceSize={Waiting:waiting.length,Received:got,Unknown:unknownTracks.size}[receiptTab];
  const text=sourceSize?'Посылки не найдены. Измени условия поиска или сбрось фильтры.':receiptTab==='Unknown'?'Неизвестных треков нет':!total?'Нет посылок для проверки':
   receiptTab==='Waiting'?'Все посылки прибыли':'Пока нет отметок о прибытии';
  list.append(el('div','empty',text));return
 }
 if(receiptTab==='Unknown'){
  for(const [code,count] of rows.slice(0,listLimit)){
   const row=el('div','arrival-item');
   row.append(el('b','',code),el('small','','Попыток · '+count));list.append(row)
  }
  if(rows.length>listLimit){
   const more=el('button','link wide','Показать ещё');more.onclick=()=>{listLimit+=40;renderArrivals()};list.append(more)
  }
  return
 }
 const items=rows.flat();
 arrivalGallery.set(rows.map(group=>({group,items})))
}
const arrivalGallery=createGallery($('arrivalList'),({group,items})=>{
 const o=group[0],receipt=receiptOf(o);
 const {card:row,desc,body}=shipmentCard(group,{kind:'arrival-card',list:items,ignore:'.undo-arrival'});
 if(!o.tracking)desc.prepend(el('small','no-track','Без трека'));
 if(receipt){
  desc.append(el('small','','Прибыла · '+receiptTime(receipt)));
  if(parcelState(o)==='delivered'||!o.trackKey){
   body.append(el('small','',parcelState(o)==='delivered'?'Доставлена':'Изменить в покупках'));return row
  }
  const undo=el('button','undo-arrival','Снять отметку');
  undo.type='button';
  undo.onclick=async()=>{
   if(scanningReceipt)return;
   if(!undo.dataset.confirm){undo.dataset.confirm='1';undo.textContent='Подтвердить';return}
   stop();undo.disabled=true;
   await recordScan(o.tracking,receipt.id);undo.disabled=false
  };
  body.append(undo)
 }
 return row
});
function scanFeedback(kind,title,code,detail=''){
 const e=$('scanEvent');e.hidden=false;e.dataset.kind=kind;
 $('eventKind').textContent=title;$('eventCode').textContent=code;
 $('eventDetail').textContent=detail;$('eventDetail').hidden=!detail;
 $('retryArrival').hidden=kind!=='error'
}
// The server confirms each scan immediately. Only the two galleries behind
// the camera can wait until it closes. Group changes by physical parcel.
const changedTracks=new Set();
let unknownChanged=false;
function rememberArrival(key,r){
 arrivalOverview=null;
 const received=arrivals&&Object.hasOwn(arrivals,key);
 setReceipt(key,r);
 if(parcelStatuses&&Object.hasOwn(parcelStatuses,key))parcelStatuses[key]=r?'arrived':'transit';
 for(const o of trackItems(key))o.parcelStatus=null;
 changedTracks.add(key);
 if(!camera.open){flushScanLists();return}
 if(flowMode&&r&&!received&&matches(key).some(o=>!delivered(o)&&billable(o))){
  const bar=$('arrivalBar');
  bar.value++;
  $('arrivalCount').textContent='Прибыло '+bar.value+' из '+bar.max;
  cameraTitle()
 }
}
function flushScanLists(){
 if(!changedTracks.size&&!unknownChanged)return;
 if(changedTracks.size){
  invalidateStatement();
  for(const key of changedTracks)for(const o of matches(key))showReceipt(o);
  if(orderView.open&&currentOrder&&changedTracks.has(parcelKey(currentOrder)))refreshDetailStatus(currentOrder);
  changedTracks.clear();
  if(peopleScope.value.startsWith('parcel:')||$('peopleChina').value==='pending')renderPeople();
  if($('orderSort').value==='arrival')$('orderSort').onchange();else update()
 }
 unknownChanged=false;
 renderArrivals()
}
function showReceipt(o){
 if(!o.ui)return;
 labelParcel(o.ui.badge,o);
 if(!o.ui.arrival)return;
 const r=receiptOf(o);
 o.ui.arrival.hidden=!r||delivered(o)||!billable(o);
 o.ui.arrival.textContent=r?'Прибыла · '+receiptTime(r):''
}
async function recordScan(raw,undoId=0){
 const key=normal(raw),items=matches(key);
 if(!key||scanningReceipt)return;
 const continuous=flowMode;
 const token=epoch;
 scanningReceipt=true;
 $('enterTrack').disabled=true;
 try{
  const cancelled=continuous&&!items.length&&cancelledTracks.get(key);
  let data=cancelled?{kind:'inactive',status:'cancelled'}:{kind:'missing'};
  if(items.length){
   const request={tracking:key,action:undoId?'undo':'arrive',id:undoId};
   const r=await fetch('/api/arrivals',{method:'POST',headers:requestHeaders,body:JSON.stringify(request),cache:'no-store',signal:AbortSignal.timeout(6000)});
   if(!r.ok)throw Error(String(r.status));
   data=await r.json()
  }
  const {kind,receipt}=data;
  const o=items.find(activeParcel)||items[0]||cancelled;
  const detail=o?[loadFor(o)?.name||'Без груза',o.title,items.length>1?'Позиций · '+items.length:''].filter(Boolean).join(' · '):'';
  if(kind==='inactive'){
   if(token!==epoch)return;
   const label=parcelLabels[data.status]||'В архиве';
   if(!continuous)message(label,key+' · Изменить статус можно в покупках.');
   scanFeedback('repeat',label,key,continuous?detail:'Статус сохранён. Для изменения открой покупку.');
   return playTone('repeat')
  }
  if(kind==='new'||kind==='repeat'){
   if(!receipt?.id)throw Error('receipt');
   rememberArrival(key,receipt)
  }else if(kind==='undone')rememberArrival(key,null);
  else if(kind==='missing'){
   unknownTracks.set(key,(unknownTracks.get(key)||0)+1);
   if(camera.open)unknownChanged=true;else renderArrivals()
  }else if(kind!=='delivered')throw Error('status');
  if(token!==epoch)return;
  if(kind==='undone'){scanFeedback('notice','Отметка снята',key);return}
  const missing=kind==='missing',archived=kind==='delivered';
  const label=missing?'Трек не найден':archived?'Уже доставлена':kind==='repeat'?'Уже отмечена':'Посылка прибыла';
  const weighLive=!continuous&&!missing&&camera.open;
  if(!continuous&&!missing&&!weighLive)lookup(key,{scanned:true});
  if(!continuous&&missing){message('Трек не найден',key+' · Проверь номер или обнови покупки.');offerManual(key)}
  scanFeedback(kind,label,key,missing?'Проверь номер или обнови покупки.':detail);
  const source=playTone(archived?'repeat':kind);
  if(!weighLive)return source;
  if(source)await new Promise(resolve=>afterCue(source,resolve));
  if(token===epoch)lookup(key,{scanned:true})
 }catch(e){
  if(token!==epoch){notify('Не удалось подтвердить отметку · '+key);return}
  stop();
  scanFeedback('error','Нет подтверждения',key,e.message==='409'?'Отметка уже изменилась. Обнови страницу.':'Проверь связь с сервером и повтори запись.');
  $('retryArrival').hidden=e.message==='409';
  $('retryArrival').onclick=()=>{prepareSound();return recordScan(key,undoId)}
 }finally{
  scanningReceipt=false;$('enterTrack').disabled=false
 }
}
