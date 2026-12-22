const bankCost=o=>info(o).cost?currencyText(info(o).cost,info(o).currency):'';
let feed=null,tick=null,epoch=0;
function stop(){
 epoch++;clearTimeout(tick);
 if(feed)feed.getTracks().forEach(t=>t.stop());
 feed=null;frame=null;$('video').srcObject=null;$('lens').hidden=true;$('liveText').textContent=flowMode?'Начать сканирование':'Сканировать камерой';
}
function switchPage(page){
 if(!$(page.toLowerCase()+'Page').hidden)return;
 stop();$('scanHint').textContent=helpText;
 if(page==='Scan'&&flowMode)refreshArrivalScope();
 if(page==='Scan'&&!flowMode&&$('result').querySelector('.parcel-header'))lookup($('track').value,{reveal:false});
 if(page==='Freight'){renderLoads();refreshForm()}
 for(const id of ['Scan','Orders','People','Freight','Bank']){
  $(id.toLowerCase()+'Page').hidden=page!==id;$('go'+id).setAttribute('aria-pressed',String(page===id))
 }
 if(page==='Bank'){
  if($('manualBank').hidden)refreshStatement();else drawChoices()
 }
 // Keep the active section on refresh. At startup the hash may still be
 // carrying the extension's import ID or the result of a just-completed import.
 if(typeof history!=='undefined'&&!document.querySelector('main').hasAttribute('inert')){
  const hash={Scan:flowMode?'#arrivals':'',Orders:'#orders',People:'#people',Freight:'#freight',Bank:'#statement'}[page];
  if(location.hash!==hash)history.replaceState(null,'','/'+hash)
 }
 if(window.scrollY)window.scrollTo(0,0)
}
for(const id of ['Scan','Orders','People','Freight','Bank'])$('go'+id).onclick=()=>switchPage(id);
const normal=code=>String(code||'').normalize('NFKC').toUpperCase().replace(/[\s-]/g,'');
const tracks=new Map();
for(const o of orders){
 const key=normal(o.tracking);if(!key||o.amount===null)continue;
 if(!tracks.has(key))tracks.set(key,[]);
 tracks.get(key).push(o);
}
const matches=txt=>tracks.get(normal(txt))||[];
const helpText='Помести штрихкод целиком в рамку по горизонтали.';
function message(title,text){
 const note=el('div','empty');
 const logo=document.querySelector('.brand svg').cloneNode(true);note.append(logo,el('strong','',title),el('p','',text));$('result').replaceChildren(note)
}
function initial(){message('Треков в списке · '+tracks.size,'Отсканируй посылку, проверь имя получателя и введи вес в граммах.')}
function focusWeight(input){
 input.focus({preventScroll:true});
 if(!compactScan?.matches||document.activeElement!==input)return;
 // Some phones allow an explicit request after the async camera scan. Normal tap-to-type stays enabled.
 try{window.navigator.virtualKeyboard?.show()}catch{}
}
function placeWeightEditor(box,form){
 box.querySelector(compactScan?.matches?'.scan-summary':'.scan-load').after(form)
}
function renderParcel(o){
 const box=el('article','box');box.dataset.id=o.id;const top=el('div','parcel-header'),state=parcelState(o);
 top.append(el('b','',o.tracking),el('span','tag '+state,parcelLabel(state)));box.append(top);
 const product=el('div','product'),link=el('a'),img=el('img');link.href=o.source;link.rel='noreferrer noopener';link.target='_blank';img.width=104;img.height=104;img.alt=o.title;previewPhoto(img,o);link.append(img);
 const desc=el('div');desc.append(el('h2','',o.title),el('p','dim',o.variant+' · ×'+o.qty),el('strong','price',yuan(o.amount)));
 product.append(link,desc);box.append(product);
 const summary=el('div','meta scan-summary'),meta=el('div','meta');
 const current=info(o);
 const owner=el('b','',current.who||'Не указан');
 summary.append(el('div','','Получатель'),owner,el('div','','Стоимость покупки'),el('b','',bankCost(o)||'Нет данных'));
 for(const [k,v] of [['Перевозчик',o.carrier],['Заказ',o.id],['Оформлен',o.date.slice(0,10).split('-').reverse().join('.')]])meta.append(el('div','',k),el('b','',v));
 if(valueOfOrder(o)!==null){
  if(o.qty>1)meta.append(el('div','','За единицу'),el('b','',unitValue(valueOfOrder(o),o.qty,'BYN')));
  meta.append(el('div','','Курс за 1 ¥'),el('b','',rateFor(o)+' BYN'));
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
  $('result').append(box);return
 }
 placeWeightEditor(box,weightEditor(o));
 const edit=el('div','receiver'),label=el('label','','Кому отправить');
 const picker=recipientPicker('Получатель · '+o.title,whoKey(o),name=>{
  if(name===whoKey(o))return;
  current.who=name;owner.textContent=name||'Не указан';
  refreshLogistics();savedNotice('Получатель обновлён')
 });
 label.htmlFor=picker.box.querySelector('select').id='rec-'+o.id;
 edit.append(label,picker.box);
 const pay=el('button','link wide',valueOfOrder(o)===null?'Ввести списание в BYN':'Изменить сумму списания');
 pay.onclick=()=>beginPayment(o);
 const change=el('details');change.append(el('summary','','Изменить получателя или списание'),edit,pay);box.append(change);$('result').append(box)
}
function lookup(raw,{reveal=true,scanned=false}={}){
 if(flowMode)setScanMode(false);
 stop();$('scanEvent').hidden=true;const result=matches(raw);$('track').value=normal(raw).slice(0,64);
 $('scanHint').textContent=scanned?'Штрихкод прочитан · '+normal(raw):helpText;
 if(!result.length){
  message(scanned?'Штрихкод прочитан':'Трек не найден',
   normal(raw)+' · '+(tracks.size?'В покупках нет такого трека. Проверь номер или обнови заказы.':'В базе пока нет треков. Добавь заказы в разделе «Покупки».'));
  return
 }
 $('result').replaceChildren();if(result.length>1)$('result').append(el('p','dim multi','Один трек · позиций '+result.length+'. Взвесь каждую отдельно.'));for(const o of result)renderParcel(o);
 const again=el('button','wide','Следующая посылка');again.id='again';
 again.onclick=()=>{$('scanEvent').hidden=true;$('track').value='';initial();$('scanHint').textContent=helpText;window.scrollTo(0,0);$('live').focus({preventScroll:true})};
 $('result').append(again);
 if(reveal&&innerWidth<821)$('result').scrollIntoView({block:'start'});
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
function findCode(src,live){
 const w=src.videoWidth||src.naturalWidth,h=src.videoHeight||src.naturalHeight;
 if(!w||!h)return '';
 // The video element is a centered 4:3 crop. Read the horizontal guide only.
 const cropW=live?Math.min(w,h*4/3):w;
 const cropH=live?Math.min(h,w*3/4)*0.44:h;
 const scale=Math.min(1,(live?1280:2000)/Math.max(cropW,cropH));
 const width=Math.max(1,Math.round(cropW*scale)),height=Math.max(1,Math.round(cropH*scale));
 const canvas=frame||(frame=document.createElement('canvas'));
 if(canvas.width!==width)canvas.width=width;
 if(canvas.height!==height)canvas.height=height;
 const ctx=canvas.getContext('2d',{willReadFrequently:true});
 ctx.fillStyle='#fff';ctx.fillRect(0,0,width,height);
 ctx.drawImage(src,(w-cropW)/2,(h-cropH)/2,cropW,cropH,0,0,width,height);
 const pixels=ctx.getImageData(0,0,width,height);
 if(!live)frame=null;
 return ParcelCode.scan(pixels.data,width,height,live)
}
async function scanPhoto(url){
 if(scanningReceipt)return;
 stop();$('scanEvent').hidden=true;const ticket=epoch;$('track').value='';$('scanHint').textContent='Читаю штрихкод…';initial();
 try{const img=new Image();img.src=url;await img.decode();if(ticket!==epoch)return;
  const code=findCode(img,false);
  if(code){
   $('scanHint').textContent=helpText;await recordScan(code)
  }else $('scanHint').textContent='Не удалось прочитать код. Сними ближе, без бликов и с полями по краям штрихкода.'
 }catch{if(ticket===epoch)$('scanHint').textContent='Фото не открылось. Попробуй JPEG или PNG.'}
 finally{if(url.startsWith('blob:'))URL.revokeObjectURL(url)}
}
for(const [action,input] of [['take','snap'],['choose','gallery']]){
 $(action).onclick=()=>{if(scanningReceipt)return;prepareSound();stop();$(input).click()};
 $(input).onchange=e=>{const f=e.target.files[0];if(f)scanPhoto(URL.createObjectURL(f));e.target.value=''}
}
$('live').onclick=async()=>{
 if(feed||!$('lens').hidden){stop();$('scanHint').textContent=helpText;return}
 if(scanningReceipt)return;
 prepareSound();stop();$('scanEvent').hidden=true;const token=epoch;initial();$('track').value='';$('scanHint').textContent='Разреши камеру и наведи её на штрихкод.';$('lens').hidden=false;$('liveText').textContent='Остановить камеру';
 try{
  const stream=await navigator.mediaDevices.getUserMedia({video:{facingMode:{ideal:'environment'},width:{ideal:1600},height:{ideal:1000}},audio:false});
  if(token!==epoch){stream.getTracks().forEach(t=>t.stop());return}
  feed=stream;const vid=$('video');vid.srcObject=feed;await vid.play();
  if(token!==epoch)return;
  if(compactScan?.matches)document.querySelector('.scanbox').scrollIntoView({block:'start'});
  $('scanHint').textContent=flowMode?'После сигнала покажи следующий штрихкод.':helpText;
  let candidate='',consecutive=0,held='',blanks=0;
  // Accept a stable code once. A different label can follow immediately.
  // Three empty frames re-arm the same label after it leaves the guide.
  const step=async()=>{
   if(token!==epoch)return;
   let key='';try{key=normal(findCode(vid,true))}catch{}
   if(key){
    blanks=0;consecutive=key===candidate?consecutive+1:1;candidate=key;
    if(held!==key&&consecutive>=(matches(key).length?2:3)&&!scanningReceipt){
     held=key;
     await recordScan(key)
    }
   }else{
    consecutive=0;candidate='';
    if(++blanks>=3)held=''
   }
   if(token===epoch)tick=setTimeout(step,150)
  };step()
 }catch{if(token===epoch){stop();$('scanHint').textContent='Нет доступа к камере в этом браузере. Нажми «Сделать фото» или выбери файл из галереи.'}}
};
window.addEventListener('pagehide',stop);
document.addEventListener('visibilitychange',()=>{if(document.hidden&&!$('lens').hidden){stop();$('scanHint').textContent=helpText}});
initial();
