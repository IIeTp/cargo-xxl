const importDialog=$('pddDialog'),importStatus=$('pddStatus');
let pddItems=[],importBusy=false,pddTask=null;
const pddTranslations=new Map();
const marketPrefixes=new Map([['1688','a8-'],['taobao','tb-'],['dewu','dw-']]);
function marketImage(market,path){
 if(typeof path!=='string'||path.length>512||path.includes('..'))return false;
 if(!path)return true;
 const match=path.match(/^https:\/\/((?:[a-z0-9-]+\.)+)(alicdn|poizon|dewu)\.com\/[a-zA-Z0-9_.~%+/@,=-]+$/);
 return !!match&&(market==='dewu'?match[2]!=='alicdn':match[2]==='alicdn')
}
function validMarket(r){
 const id=v=>typeof v==='string'&&/^[a-zA-Z0-9_-]{1,36}$/.test(v);
 if(!marketPrefixes.has(r.market)||!id(r.account)||r.account.length>24||!id(r.orderId)||!id(r.lineId)||
    typeof r.id!=='string'||!r.id.startsWith(marketPrefixes.get(r.market))||!/^[a-z0-9]{2}-[a-f0-9]{32}$/.test(r.id)||
    !marketImage(r.market,r.path))return false;
 const a=r.parcels;
 return a===undefined||Array.isArray(a)&&a.length>1&&a.length<=100&&a.every((p,i)=>
  typeof p?.tracking==='string'&&/^[A-Z0-9]{6,48}$/.test(p.tracking)&&typeof p.carrier==='string'&&
  p.carrier.length<=96&&!/[\x00-\x1f\x7f]/.test(p.carrier)&&Number.isInteger(p.qty)&&p.qty>0&&
  (i?p.tracking>a[i-1].tracking:p.tracking===r.tracking))&&a.reduce((n,p)=>n+p.qty,0)===r.qty
}
function validPdd(r){
 const field=(s,max)=>typeof s==='string'&&s.length<=max&&!/[\x00-\x1f\x7f]/.test(s);
 return r&&r.paid===true&&(r.stage===undefined||['waiting','transit','signed','completed','refunded'].includes(r.stage))&&
  ['goodsId','skuId'].every(k=>r[k]===undefined||typeof r[k]==='string'&&/^\d{1,32}$/.test(r[k]))&&field(r.original,512)&&r.original.trim()&&field(r.sku,512)&&field(r.carrier,96)&&
  field(r.tracking,48)&&/^(?:[a-zA-Z0-9]{6,48})?$/.test(r.tracking)&&
  (r.market?validMarket(r):field(r.id,31)&&/^\d{6}-\d{10,24}$/.test(r.id))&&field(r.date,19)&&/^20\d\d-\d\d-\d\d \d\d:\d\d:\d\d$/.test(r.date)&&
  (r.market||field(r.path,512)&&/^[\w.-][\w./-]{2,511}$/.test(r.path)&&!r.path.includes('..')&&!r.path.includes('//'))&&
  Number.isSafeInteger(r.cny)&&r.cny>0&&r.cny<=999999999&&Number.isInteger(r.qty)&&r.qty>0&&r.qty<=9999
}
const importFields={stage:'Статус в Китае',parcels:'Состав посылок',goodsId:'ID товара',skuId:'ID варианта',tracking:'Трек',carrier:'Перевозчик',cny:'Цена',qty:'Количество',date:'Оформлен',original:'Название',sku:'Вариант',path:'Фото'};
const optionalPddFields=['stage','goodsId','skuId','tracking','carrier','sku','parcels','path'];
const importGroups={
 add:['pddAdd','Новые','Выбрать новые','Выбери получателей. Название можно сократить или перевести.'],
 update:['pddUpdate','Изменения','Выбрать обновления','Отметь нужные заказы. Получатели, вес, цены в BYN и твои переводы сохранятся.'],
 force:['pddForce','Без изменений','Обновить принудительно','Данные совпадают. Для повторной записи и сверки с выпиской отметь нужные заказы.']
};
const pddPageSize=100,pddLimitBytes=32*1024*1024;
let pddGroup='add',pddPage=0,pddNames,pddVisible=[];
function comparePdd(rows,orders){
 const existing=new Map(orders.map(o=>[o.id,o])),unique=new Map(),conflicts=new Set();
 const fields=Object.keys(importFields);
 const same=(key,a,b)=>key==='parcels'?JSON.stringify(a)===JSON.stringify(b):a===b;
 // The preview and translation work per commercial item. Scanning works per allocation.
 // A page may omit the native line id present in a later file. Never
 // auto-select an unknown line of an existing order with uncertain identity.
 const orderKey=o=>o.market+'/'+o.account+'/'+o.orderId;
 const existingOrders=new Set(),provisional=new Set();
 const enteredTracks=new Map(),enteredOrders=new Map();
 for(const o of orders)if(o.manual){
  if(o.tracking)enteredTracks.set(normal(o.tracking),o);
  if(o.manual.reference)enteredOrders.set(o.manual.shop+'/'+o.manual.reference,o)
 }else if(o.market){
  existingOrders.add(orderKey(o));
  if(o.lineId.startsWith('item-'))provisional.add(orderKey(o))
 }
 const split=new Map();
 for(const o of orders)if(o.parts>1||o.line&&o.line!==o.id){
  if(!split.has(o.line))split.set(o.line,[]);
  split.get(o.line).push(o)
 }
 for(const [line,units] of split){
  units.sort((a,b)=>a.part-b.part);
  existing.set(line,{...units[0],refresh:units.some(o=>o.refresh),amount:units.reduce((s,o)=>s+o.amount,0),qty:units.reduce((s,o)=>s+o.qty,0),
   parcels:units.map(({tracking,carrier,qty})=>({tracking,carrier,qty}))})
 }
 for(const row of rows){
  const first=unique.get(row.id);
  if(!first){unique.set(row.id,{...row});continue}
  for(const key of fields){
   if(optionalPddFields.includes(key)&&(!first[key]||!row[key]))first[key]||=row[key];
   else if(!same(key,first[key],row[key]))conflicts.add(row.id)
  }
 }
 const items=[];
 let cancelled=0;
 for(const row of unique.values()){
  if(conflicts.has(row.id))continue;
  const old=existing.get(row.id);
  if(old?.amount===null){cancelled++;continue}
  const before=old&&Object.fromEntries(fields.map(k=>[k,k==='cny'?old.amount:old[k]]));
  const diff=old?fields.filter(k=>!same(k,before[k],row[k])&&(!optionalPddFields.includes(k)||row[k])):[];
  const shouldRefresh=old?.refresh===true||row.stage==='refunded'&&old?.stage!=='refunded';
  const uncertain=!old&&row.market&&existingOrders.has(orderKey(row))&&
   (row.lineId.startsWith('item-')||provisional.has(orderKey(row)));
  // A shared label is a reason to compare, never proof that two goods are identical.
  const manual=!old&&(enteredOrders.get(marketplaceName(row.market)+'/'+shopNumber(row))||
   (row.parcels||[row]).map(p=>enteredTracks.get(normal(p.tracking))).find(Boolean));
  const selected=old?shouldRefresh&&diff.length>0&&diff.every(k=>['stage','tracking','carrier','goodsId','skuId'].includes(k)):!uncertain&&!manual;
  items.push({row,old,before,diff,selected,uncertain,manual,kind:!old?'add':diff.length?'update':'force'})
 }
 return {items,cancelled,duplicates:rows.length-unique.size,conflicts:[...conflicts]}
}
function importSelected(){return pddItems.filter(x=>x.selected)}
let pddMatches=[];
const incomingFilters=listFilters('incoming',()=>showImportGroup(pddGroup),{
 fields:[['person','Получатель',()=>[['','Все получатели'],[noWho,'Без получателя'],...[...pddNames].sort((a,b)=>a.localeCompare(b,'ru')).map(name=>[name,name])],'orderPerson'],
  chinaField,['track','Трек',[['all','Все треки'],['known','Есть трек'],['missing','Без трека']]]],
 sort:[['default','По порядку'],['new','Сначала новые'],...productSort.slice(1,3)]
});
function matchesImport(item,filters){
 const {row,old}=item,person=old?whoKey(old):item.who||'';
 if(filters.person&&filters.person!==(person||noWho))return false;
 const track=row.tracking||old?.tracking,stage=row.stage||old?.stage||'unknown';
 if(filters.track!=='all'&&!!track!==(filters.track==='known'))return false;
 if(filters.china==='pending'){
  if(!['waiting','transit'].includes(stage)||old&&(!activeParcel(old)||arrivedOrder(old)))return false
 }else if(filters.china!=='all'&&stage!==filters.china)return false;
 return filterText(filters.query,shopNumber(row),row.account,marketplaceName(row.market),row.parcels?.map(p=>p.tracking).join(' '),track,person,row.original,row.sku,incomingTitle(row),old?.title,
  importTitle(item),item.translation?.title,item.translation?.variant)
}
function importTotals(){
 const chosen=importSelected(),adds=chosen.filter(x=>x.kind==='add'),forced=chosen.filter(x=>x.kind==='force').length;
 const group=pddMatches;
 const count=group.filter(x=>x.selected).length;
 $('pddAll').disabled=!group.length;
 $('pddAll').checked=count>0&&count===group.length;
 $('pddAll').indeterminate=count>0&&count<group.length;
 const totals=[];
 const purchases=adds.filter(x=>x.row.stage!=='refunded');
 if(purchases.length)totals.push('Добавить '+purchases.length+' на '+yuan(purchases.reduce((sum,x)=>sum+x.row.cny,0)));
 if(adds.length>purchases.length)totals.push('Возвраты · '+(adds.length-purchases.length));
 if(chosen.length>adds.length+forced)totals.push('Обновить '+(chosen.length-adds.length-forced));
 if(forced)totals.push('Принудительно '+forced);
 const hidden=pddItems.filter(item=>item.selected&&item.kind===pddGroup).length-count;
 if(hidden)totals.push('Выбрано вне фильтра · '+hidden);
 $('pddTotal').textContent=totals.join(' · ')||'Ничего не выбрано';
 const remaining=adds.filter(x=>!x.translation).length;
 const offer=!!initialState.account?.aiReady&&remaining>0;
 const wants=offer&&$('pddAi').checked;
 $('pddAiChoice').hidden=!offer||!!pddTask;
 $('pddAiLabel').textContent=(remaining===adds.length?'Перевести новые товары':'Перевести оставшиеся')+' · '+remaining;
 const save=$('pddSave'),hint=$('pddHint');
 save.disabled=importBusy||(!pddTask&&!chosen.length);
 save.dataset.busy=String(!!pddTask);
 save.textContent=pddTask?'Остановить':wants?'Перевести и проверить':'Сохранить в покупках';
 hint.dataset.error='false';
 if(pddTask){hint.textContent='В запросе · '+pddTask.size+' · Готово '+pddTask.current+' из '+pddTask.count;return}
 const tips=[];
 if(chosen.some(x=>x.row.stage==='refunded'))tips.push('Возвраты попадут в историю без начислений получателю.');
 if(wants){
  if(remaining<adds.length)tips.push('Переведено · '+(adds.length-remaining)+' из '+adds.length+'.');
  const groupSize=aiBatchSize();
  tips.push(remaining>groupSize?'Названия и варианты отправятся группами до '+groupSize+' позиций.':'Модель получит названия и варианты выбранных товаров.');
  tips.push('Сохранение после проверки.')
 }
 else if(adds.length>remaining)tips.push('Переведено · '+(adds.length-remaining)+' из '+adds.length+'. Проверь названия и варианты.');
 if(chosen.some(x=>x.kind==='update'&&linkFor(x.old)&&x.diff.some(k=>k==='date'||k==='cny')))
  tips.push('Дата или сумма изменится. Сумма банка и связь с выпиской сохранятся.');
 else if(!wants&&ledger.length)tips.push('Сверка с выпиской запустится автоматически.');
 hint.textContent=tips.join(' ')||'Сохранятся только отмеченные заказы.'
}
function openImport(){
 if(importBusy)return;
 switchPage('Orders');
 if(!importDialog.open)importDialog.showModal()
}
let previewSequence=0;
function pddReset(){
 previewSequence++;
 pddTask=null;pddTranslations.clear();$('pddAi').checked=true;
 pddItems=[];pddVisible=[];pddMatches=[];pddNames=new Set(recipientNames);incomingFilters.clear();
 importGallery.clear();$('pddIntro').hidden=false;
 $('pddSummary').hidden=$('pddCommit').hidden=true;
 importStatus.textContent='Pinduoduo, Taobao, 1688 и Dewu · Выбери заказы в расширении или загрузи JSON.'
}
function pddDifference(item,key){
 const line=el('div','pdd-diff');
 function value(v){
  if(key==='stage')return el('span','',shopLabels[v]||'—');
  if(key==='parcels')return el('span','',v?.map(p=>p.tracking+' × '+p.qty).join(' · ')||'—');
  if(key==='path'&&v){
   const a=el('a','','Открыть фото ↗');a.href=shopPhoto(v);a.target='_blank';a.rel='noreferrer noopener';return a
  }
  return el('span','',key==='cny'?yuan(v):key==='date'?pdfDate(v.slice(0,10))+' '+v.slice(11):String(v||'—'))
 }
 line.append(el('small','',importFields[key]),value(item.before[key]),el('span','arrow','→'),value(item.row[key]));
 return line
}
function incomingTitle(row){
 return typeof row.title==='string'&&row.title.trim()&&row.title.length<=512?row.title.trim():row.original
}
function showDraft(item){
 if(!item.translation||!item.title||item.fields)return;
 const {row,translation}=item;
 const name=item.title.value.trim();
 if((!name||name===row.original)&&!/[А-Яа-яЁё]/.test(name))item.title.value=translation.title;
 item.units.textContent='Количество · '+row.qty+' шт.';
 const fields=el('div','pdd-translation');
 const field=el('label','','Вариант'),input=el('input');
 input.maxLength=512;input.value=translation.variant;
 input.setAttribute('aria-label','Вариант '+row.id);
 input.oninput=()=>{translation.variant=input.value};
 field.append(input);fields.append(field);
 item.fields=fields;
 const source=el('details','pdd-source');
 source.append(el('summary','','Оригинал · '+marketplaceName(row.market)),el('div','',[row.original,row.sku].filter(Boolean).join(' · ')));
 item.title.after(fields,source)
}
// Preserve drafts independently of the current page and the mounted window.
const importGallery=createGallery($('pddRows'),renderImportItem,{release:item=>{
 if(item.title)item.editedTitle=item.title.value;
 item.pendingName=item.picker?.draft();
 item.picker=item.title=item.fields=item.units=item.check=null
}});
const importTitle=item=>(item.title?.value??item.editedTitle??'').trim();
function renderImportItem(item){
 const {row,kind,old}=item,side=el('div','pdd-side');
 const {card:box,body:details,check}=parcelCard([{path:row.path}],{
  kind:'pdd-row',bodyClass:'card-body',interactive:true,select:{
   checked:item.selected,label:(kind==='add'?'Добавить ':kind==='update'?'Обновить ':'Принудительно обновить ')+row.id,
   change:checked=>{item.selected=checked;importTotals()}
  }
 });
 item.check=check;
 if(kind==='add'){
  const title=el('input');title.value=item.editedTitle??incomingTitle(row);
  title.maxLength=512;title.setAttribute('aria-label','Название товара '+row.id);
  item.title=title;
  item.picker=recipientPicker('Получатель '+row.id,item.who||'',name=>{item.who=name},pddNames);
  item.picker.restore(item.pendingName);item.pendingName=null;
  details.append(title);
  if(item.manual)details.append(el('small','pdd-caution','Есть ручная запись «'+item.manual.title+'» с таким заказом или треком. Выбери только если это другой товар.'));
  else if(item.uncertain)details.append(el('small','pdd-caution','Этот заказ уже есть. Номер позиции не подтверждён. Сравни с покупками перед добавлением.'));
  side.append(el('small','','Получатель'),item.picker.box)
 }else{
  details.append(el('strong','item-name',old.title));side.append(el('small','',whoKey(old)||'Без получателя'));
  if(bankCost(old))side.append(el('strong','',bankCost(old)))
 }
 details.append(el('small','',pdfDate(row.date.slice(0,10))+' · '+shopReference(row)+(row.account?' · '+row.account:'')));
 if(kind==='update'){
  const diff=el('div','pdd-changes');
  for(const key of item.diff)diff.append(pddDifference(item,key));
  details.append(diff);
  if(linkFor(old)&&item.diff.some(k=>k==='cny'||k==='date'))side.append(el('small','pdd-caution','Есть списание банка'))
 }else{
  const track=row.tracking||old?.tracking;
  if(row.stage)details.append(el('small','',marketplaceName(row.market)+' · '+shopLabels[row.stage]));
  item.units=el('small','',[row.sku||old?.sku,'×'+row.qty].filter(Boolean).join(' · '));
  const composition=(row.parcels||old?.parcels)?.map(p=>p.tracking+' × '+p.qty).join(' · ');
  details.append(item.units,el('small','',composition|| (track?[row.carrier||old?.carrier,track].filter(Boolean).join(' · '):'Трека пока нет')));
  showDraft(item)
 }
 if(row.market&&!row.parcels&&!old?.parcels){
  const tracking=el('input');tracking.placeholder='Добавить трек';tracking.maxLength=48;
  tracking.value=item.track??(row.tracking||old?.tracking||'');
  tracking.setAttribute('aria-label','Трек · '+row.orderId);
  tracking.oninput=()=>{item.track=tracking.value.toUpperCase().replace(/[\s-]/g,'');tracking.value=item.track};
  side.append(tracking)
 }
 side.append(el('small','pdd-amount',yuan(row.cny)));
 details.append(side);return box
}
function showImportGroup(group,page=0){
 pddGroup=group;pddPage=page;
 const filters=incomingFilters.read();
 const list=pddItems.filter(x=>x.kind===group&&matchesImport(x,filters));
 if(filters.sort==='new')list.sort((a,b)=>b.row.date.localeCompare(a.row.date));
 pddMatches=sortByAmount(list,filters.sort,item=>item.row.cny);
 for(const [key,[id,label]] of Object.entries(importGroups)){
  const count=pddItems.filter(x=>x.kind===key).length,button=$(id);
  button.textContent=label+' · '+count;button.disabled=!count;
  button.setAttribute('aria-pressed',String(key===group))
 }
 const from=page*pddPageSize;
 pddVisible=list.slice(from,from+pddPageSize);
 $('pddRows').scrollTop=0;importDialog.scrollTop=0;
 importGallery.set(pddVisible);
 $('pddPages').hidden=list.length<=pddPageSize;
 $('pddPrev').disabled=!page;$('pddNext').disabled=from+pddPageSize>=list.length;
 $('pddPage').textContent=(from+1)+'–'+(from+pddVisible.length)+' из '+list.length;
 $('pddAllText').textContent=importGroups[group][2]+(filters.filtered||filters.query?' · '+list.length:'')+(list.length>pddPageSize?' на всех страницах':'');
 $('pddGuide').textContent=list.length?importGroups[group][3]:'Заказы не найдены. Измени условия поиска или сбрось фильтры.';
 $('pddSummary').hidden=$('pddCommit').hidden=false;
 importTotals()
}
for(const [group,[id]] of Object.entries(importGroups))$(id).onclick=()=>showImportGroup(group);
$('pddPrev').onclick=()=>showImportGroup(pddGroup,pddPage-1);
$('pddNext').onclick=()=>showImportGroup(pddGroup,pddPage+1);
async function previewPdd(text){
 if(importBusy)return;
 openImport();pddReset();
 let packet;
 try{packet=JSON.parse(text)}catch{}
 const dewu=packet?.format==='cargo-xxl/dewu-review';
 const seq=previewSequence;
 let parsed;
 try{
  if(dewu)importStatus.textContent='Проверяю заказы Dewu…';
  parsed=dewu?await decodeDewu(packet):decodePddExport(packet)
 }catch(error){
  if(seq===previewSequence)importStatus.textContent=dewu&&!globalThis.crypto?.subtle?error.message:'Не удалось разобрать заказы. Проверь файл и повтори импорт.';
  return
 }
 if(seq!==previewSequence)return;
 if(!parsed||!parsed.rows.every(r=>validPdd(r)&&!!r.market===(dewu||packet?.format==='cargoxxl/market-1'))){
  importStatus.textContent='Не удалось прочитать данные. Проверь формат JSON и поля покупок.';return
 }
 const {rows,source,skipped:ignored,prices,multiple}=parsed;
 const warnings=[...(parsed.warnings||[]),ignored?'Пропущено '+ignored:'',prices?'Разные суммы '+prices:'',multiple?'Составные или пустые заказы '+multiple:''].filter(Boolean);
 if(!rows.length){
  importStatus.textContent=[source,'Нет подходящих оплаченных заказов',...warnings].join(' · ');return
 }
 const {items,duplicates,conflicts,cancelled}=comparePdd(rows,orders);
 pddItems=items;
 const uncertain=items.filter(x=>x.uncertain).length;
 if(uncertain)warnings.push('Проверь возможные повторы · '+uncertain);
 if(duplicates)warnings.push('Повторы '+duplicates);
 if(cancelled)warnings.push('Отменённые в базе '+cancelled);
 if(conflicts.length)warnings.push('Пропущены противоречивые записи ('+conflicts.length+') '+conflicts.slice(0,3).join(', '));
 importStatus.textContent=[source,'Получено '+(rows.length+ignored),...warnings].join(' · ');
 if(!items.length)return;
 $('pddIntro').hidden=true;
 showImportGroup(items.some(x=>x.kind==='add')?'add':items.some(x=>x.kind==='update')?'update':'force')
}
$('pddOpen').onclick=()=>{pddReset();openImport()};
$('pddClose').onclick=()=>importDialog.close();
importDialog.oncancel=e=>{if(importBusy)e.preventDefault()};
importDialog.onclose=pddReset;
$('pddAi').onchange=importTotals;
$('pddAll').onchange=()=>{
 for(const item of pddMatches){
  item.selected=$('pddAll').checked;
  if(item.check)item.check.checked=item.selected
 }
 importTotals()
};
$('pddFileBtn').onclick=()=>$('pddFile').click();
$('pddFile').onchange=async()=>{
 const file=$('pddFile').files[0];$('pddFile').value='';
 if(!file)return;
 if(file.size>pddLimitBytes){importStatus.textContent='Размер JSON превышает 32 МБ.';return}
 try{const seq=++previewSequence,text=await file.text();if(seq===previewSequence)await previewPdd(text)}catch{importStatus.textContent='Не удалось прочитать файл.'}
};
function revealImportItem(item){
 incomingFilters.clear();
 const index=pddItems.filter(x=>x.kind===item.kind).indexOf(item);
 showImportGroup(item.kind,Math.floor(index/pddPageSize));
 importGallery.reveal(item)
}
async function translateNewOrders(items){
 const task={current:0,count:items.length,size:0};
 pddTask=task;importTotals();
 const byRow=new Map(items.map(item=>[item.row,item]));
 try{
  await translateRows('preview',[...byRow.keys()],pddTranslations,row=>task===pddTask&&(!row||byRow.get(row).selected),(row,result)=>{
   const item=byRow.get(row),{original,sku}=row;
   const name=importTitle(item)||incomingTitle(row);
   item.translation={
    title:name!==original||/[А-Яа-яЁё]/.test(name)?name:result.title,
    variant:/[А-Яа-яЁё]/.test(sku)?sku:result.variant
   };
   item.editedTitle=item.translation.title;
   showDraft(item);
   task.current++
  },size=>{task.size=size;importTotals()});
  if(task!==pddTask)return;
  pddTask=null;
  const first=pddItems.find(x=>x.selected&&x.translation);
  if(first)revealImportItem(first);
  else importTotals()
 }catch(err){
  if(task!==pddTask)return;
  pddTask=null;
  const active=items.find(item=>item.selected&&!item.translation);
  if(active)revealImportItem(active);
  else importTotals();
  const reason=({partial:'Часть переводов не получена.',
   '403':'Нет доступа к модели. Проверь настройки перевода.',
   '409':'Покупки изменились. Открой импорт заново.',
   '429':'Сервер завершает предыдущий запрос.',format:'Модель вернула неподходящий ответ.'})[err.message]||aiFailure(err)||'Не удалось получить перевод.';
  const hint=$('pddHint');
  hint.dataset.error='true';
  const done=items.filter(item=>item.translation).length;
  const progress=done?'Готово '+done+' из '+items.length+'. ':'';
  hint.textContent=progress+reason+(err.message==='409'?'':' Можно повторить перевод оставшихся позиций или снять галочку перевода.')
 }
}
$('pddSave').onclick=async()=>{
 if(pddTask){
  pddTask=null;importTotals();
  $('pddHint').textContent='Перевод остановлен. Можно продолжить или снять галочку перевода. Готовые поля сохранятся.';
  return
 }
 const chosen=importSelected();
 if(importBusy||!chosen.length)return;
 const hint=$('pddHint');
 if(pending||conflict){hint.textContent='Дождись сохранения изменений. Если данные изменились в другой вкладке, обнови страницу.';return}
 const rows=[];
 for(const item of chosen){
  const {id,date,original,sku,qty,cny,tracking,carrier,path,paid}=item.row;
  if(item.pendingName!=null){
   const name=recipientName(item.pendingName,pddNames);
   if(!name){revealImportItem(item);item.picker?.finish();return}
   rememberRecipient(name,pddNames);item.who=name;item.pendingName=null
  }
  if(item.picker&&!item.picker.finish()){
   revealImportItem(item);
   item.picker.finish();return
  }
  const title=importTitle(item)||item.translation?.title||incomingTitle(item.row),who=item.who||'';
  const {stage,goodsId,skuId}=item.row;
  const row={id,date,original,sku,qty,cny,tracking,carrier,path,paid,title,who,stage,goodsId,skuId,action:item.kind};
  if(item.row.market){
   const {market,account,orderId,lineId,parcels}=item.row;
   Object.assign(row,{market,account,orderId,lineId,parcels});
   if(item.track!==undefined)row.tracking=item.track;
   if(row.tracking&&!/^[A-Z0-9]{6,48}$/.test(row.tracking)){
    revealImportItem(item);hint.textContent='Проверь трек для заказа '+orderId+'. Нужны 6–48 латинских букв или цифр.';return
   }
  }
  if(item.translation)row.translation={variant:item.translation.variant.trim()};
  rows.push(row)
 }
 if(initialState.account?.aiReady&&$('pddAi').checked){
  const pendingTranslations=chosen.filter(x=>x.kind==='add'&&!x.translation);
  if(pendingTranslations.length){
   // The primary action prepares a preview. Only a second confirmation can write to SQLite.
   return translateNewOrders(pendingTranslations)
  }
 }
 const body=JSON.stringify({version,rows});
 if(new Blob([body]).size>pddLimitBytes){hint.textContent='Объём данных больше 32 МБ. Сократи период или сними часть отметок.';return}
 importBusy=true;$('pddClose').disabled=$('pddSave').disabled=true;$('pddRows').inert=$('pddSummary').inert=true;
 hint.textContent='Сохраняю покупки…';
 try{
  const result=await fetch('/api/orders',{method:'POST',headers:requestHeaders,body,cache:'no-store',signal:AbortSignal.timeout(60000)});
  if(!result.ok){
   hint.textContent=result.status===409?'База изменилась в другой вкладке. Обнови страницу и повтори импорт.':result.status===422?'Проверь поля, треки и количество по коробкам. Нельзя менять состав принятой или оплаченной посылки либо объединять трек разных аккаунтов. Покупки не изменены.':'Сервер отклонил импорт. Повтори попытку.';
   return
  }
  const done=await result.json();
  if($('pddInbox').dataset.ready==='yes'&&typeof Event==='function')$('pddInbox').dispatchEvent(new Event('cargo-xxl-saved'));
  location.replace('/#orders-'+done.added+'-'+done.updated);
  location.reload()
 }catch{hint.textContent='Нет подтверждения от сервера. Обнови страницу и проверь покупки. Повторный импорт не создаст копий.'}
 finally{importBusy=false;$('pddClose').disabled=$('pddSave').disabled=false;$('pddRows').inert=$('pddSummary').inert=false}
};
$('pddInbox').oninput=()=>{
 const text=$('pddInbox').value;$('pddInbox').value='';
 if(text.length>pddLimitBytes){importStatus.textContent='Слишком большой объём данных. Выбери более короткий период.';return}
 if(text)return previewPdd(text)
};
if(typeof location!=='undefined'){
 const success=location.hash.match(/^#orders-(\d+)-(\d+)$/);
 if(location.hash==='#orders'||success){
  switchPage('Orders');
  if(success){
   notify('Добавлено заказов · '+success[1]+' · Обновлено заказов · '+success[2]);
   history.replaceState(null,'','/#orders')
  }
 }else if(location.hash.startsWith('#pdd-import-')){
  pddReset();openImport();importStatus.textContent='Ожидаю данные расширения. Если они не появились, передай заказы ещё раз или выбери JSON.';
  $('pddInbox').dataset.ready='yes'
 }
}
