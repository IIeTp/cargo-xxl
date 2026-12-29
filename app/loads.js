// A load is a group of physical parcels. Each parcel may contain multiple orders.
let loads=initialState.loads||{},unassignedCount;
function setLoads(state){
 loads=state.loads||{};
 unassignedCount=null;
 const membership=state.membership||{};
 for(const o of orders){
  o.load=loads[membership[o.id]];
  o.parcelStatus=null
 }
}
if(initialState.membership)setLoads(initialState);
let selectedLoad=0,archive=false,scope='current',loadBusy=false;
const stages={open:'Собирается',closed:'Закрыт',delivered:'Доставлен'};
const loadFor=o=>o.load;
const delivered=o=>loadFor(o)?.status==='delivered';
const movable=o=>!cancelledImport(o)&&(!loadFor(o)?!refunded(o):loadFor(o).status==='open');
const configured=l=>l&&Number.isSafeInteger(l.gross);
function deliveryCharges(l){
 if(!configured(l))return {cargo:null,local:null};
 const local=l.localCharge??0;
 return {cargo:l.charge-local,local}
}
// A saved payment and a known gross weight need not imply a rate yet.
const hasDeliveryRate=l=>configured(l)&&Number.isSafeInteger(l.tare);
const net=l=>l.gross-(l.tare??0);
const byLoad=new Map(),members=id=>byLoad.get(id)||[];
const weighed=items=>items.reduce((sum,o)=>sum+weightOf(o),0);
const sortedLoads=()=>Object.values(loads).sort((a,b)=>b.id-a.id);
const loadName=l=>l.name+' · '+stages[l.status];
const parcelGroupKey=o=>o.trackKey||o.manual?.batch||o;
function countParcels(items){
 const keys=new Set();
 for(const o of items)keys.add(parcelGroupKey(o));
 return keys.size
}
function parcels(items){
 const groups=new Map();
 for(const o of items){
  const key=parcelGroupKey(o);
  if(!groups.has(key))groups.set(key,[]);
  groups.get(key).push(o)
 }
 return [...groups.values()]
}
function parcelItems(items){
 return parcels(items).flatMap(([o])=>{
  if(o.trackKey)return trackItems(o.trackKey);
  return o.manual?actual.filter(item=>item.manual?.batch===o.manual.batch):[o]
 }).filter(o=>!refunded(o)||loadFor(o))
}
function matchesScope(o,scope){
 if(scope==='current')return activeParcel(o);
 if(scope.startsWith('parcel:'))return parcelState(o)===scope.slice(7);
 if(scope==='all')return true;
 const l=loadFor(o);
 if(scope==='free')return !cancelledImport(o)&&!l&&!refunded(o);
 return l&&(scope===l.status||scope===String(l.id))
}
function optionFor(value,label,selected){
 const node=el('option','',label);
 node.value=String(value);node.selected=String(value)===String(selected);return node
}
let loadChoices=[];
function refreshLoadFilter(){
 if(/^\d+$/.test(scope)&&!loads[scope])scope='current';
 const filter=$('loadFilter');
 const common=[['current','Актуальные покупки'],['free','Без груза'],['open','Собираются'],['closed','Закрытые грузы'],['delivered','Доставленные грузы']];
 const named=sortedLoads().map(l=>[String(l.id),loadName(l)]);
 const statuses=Object.entries(parcelLabels).map(([key,title])=>['parcel:'+key,'Посылка · '+title]);
 loadChoices=[['all','Все грузы'],...common,...statuses,...named];
 filter.replaceChildren(...[...common,['all','Все покупки']].map(([key,title])=>optionFor(key,title,scope)));
 const states=el('optgroup');states.label='Статус посылки';
 for(const [key,label] of Object.entries(parcelLabels))states.append(optionFor('parcel:'+key,label,scope));
 filter.append(states);
 const groups=el('optgroup');groups.label='Сборные грузы';
 for(const [id,title] of named)groups.append(optionFor(id,title,scope));
 if(groups.children.length)filter.append(groups)
}
$('loadFilter').onchange=()=>{scope=$('loadFilter').value;orderStatus='allOrders';update()};
function viewOrders(key){
 showPersonOrders('',key)
}
let listOrigin=null;
function showLoads(id=0,source=null){
 const origin=!id&&!$('freightPage').hidden?listOrigin:null;
 listOrigin=source?{id,top:source.getBoundingClientRect().top}:null;
 selectedLoad=id;
 if(id)archive=loads[id].status==='delivered';
 if($('freightPage').hidden)switchPage('Freight');
 else{renderLoads();refreshForm()}
 if(origin&&loads[origin.id]&&!$('loadRow-'+origin.id)){
  loadLists[archive?'deliveredList':'currentList'].reveal(loads[origin.id])
 }
 const row=origin&&$('loadRow-'+origin.id);
 if(row){
  pageScroller().scrollTo(0,pageOffset()+row.getBoundingClientRect().top-origin.top);
  row.focus({preventScroll:true})
 }else pageScroller().scrollTo(0,0)
}
$('backLoads').onclick=()=>showLoads();
$('manageLoads').onclick=()=>{archive=false;showLoads()};
$('unassignedOrders').onclick=()=>viewOrders('free');
const loadMenu=$('loadMenu'),deliveryDialog=$('deliveryDialog');
$('manageLoad').onclick=()=>loadMenu.showModal();
$('dismissLoadMenu').onclick=()=>loadMenu.close();
for(const button of $('loadActions').querySelectorAll('button')){
 button.onclick=()=>{
  if(button.hidden)return;
  if(loadMenu.open)loadMenu.close();
  if(button.id==='viewLoadOrders')viewOrders(String(selectedLoad));
  else if(button.id==='checkLoadArrival')openArrivalScanner();
  else if(button.id==='addLoadBill')chooseBill();
  else if(button.dataset.loadAction==='remove')removeLoad(loads[selectedLoad]);
  else loadDialog(button.dataset.loadAction)
 }
}
$('editShipment').onclick=()=>{
 refreshForm();
 renderRates(loads[selectedLoad],members(selectedLoad));
 deliveryDialog.showModal();
 deliveryDialog.scrollTop=0
};
$('dismissDelivery').onclick=()=>{if(!loadBusy)deliveryDialog.close()};
deliveryDialog.oncancel=e=>{if(loadBusy)e.preventDefault()};
function selectLoadList(delivered){
 archive=delivered;
 const rows=$('loadRows'),active=$(archive?'deliveredList':'currentList');
 for(const panel of rows.children)panel.toggleAttribute('inert',panel!==active);
 if(rows.firstElementChild!==active)rows.prepend(active);
 $('currentLoads').setAttribute('aria-pressed',String(!archive));
 $('archivedLoads').setAttribute('aria-pressed',String(archive));
 // Load photos only when a tab becomes visible.
 for(const photos of active.querySelectorAll('.load-photos[data-load]'))fillLoadPhotos(photos)
}
function fillLoadPhotos(photos){
 if(photos.querySelector('img,.image-missing'))return;
 for(const o of members(Number(photos.dataset.load)).slice(0,4))photos.append(parcelImage(o))
}
function releaseLoadScroll(){
 if(pageOffset()>0)return;
 $('freightPage').style.minBlockSize='';
 document.removeEventListener('scroll',releaseLoadScroll,true)
}
function switchLoadList(delivered){
 // Let the card end at its last row. Keep only the existing page offset
 // when the shorter list would otherwise force the browser back to the top.
 const page=$('freightPage');
 if(pageOffset()>0){
  const bottom=pageScroll.clientHeight?pageScroll.getBoundingClientRect().bottom:window.innerHeight;
  page.style.minBlockSize=Math.ceil(bottom-page.getBoundingClientRect().top)+'px';
  document.addEventListener('scroll',releaseLoadScroll,{capture:true,passive:true})
 }
 const stage=$('loadsStage');
 if(stage.value!=='all'&&(stage.value==='delivered')!==delivered){
  stage.options[0].selected=true;archive=delivered;renderLoads()
 }else selectLoadList(delivered)
}
$('currentLoads').onclick=()=>switchLoadList(false);
$('archivedLoads').onclick=()=>switchLoadList(true);
$('newLoad').onclick=()=>loadDialog('create');
$('collectParcels').onclick=()=>loadDialog('collect');
function loadDate(s){
 if(!s)return '';
 return new Date(s.replace(' ','T')+'Z').toLocaleDateString('ru-RU')
}
const loadLists={
 currentList:createGallery($('currentList'),loadRow),
 deliveredList:createGallery($('deliveredList'),loadRow)
};
function loadRow(item){
 const done=item.status==='delivered';
 const group=members(item.id),line=el('button','parcel-card load-row'),count=el('span','load-count'),cost=el('span','load-cost item-foot');
 line.setAttribute('aria-label','Открыть груз · '+item.name);
 const name=productCaption(item.name,loadDate(item.delivered||item.closed||item.created));
 const boxes=parcels(done?group:group.filter(billable));
 const arrived=boxes.filter(g=>receiptOf(g[0])).length;
 const title=done?'Посылок · '+boxes.length:'Прибыло '+arrived+' из '+boxes.length;
 const knownWeight=weighed(group);
 count.append(el('b','',title),el('small','','Позиций · '+group.length+(knownWeight?' · '+grams(knownWeight):'')));
 cost.append(el('b','',configured(item)?byn(item.charge):item.waybill?billUSD(item.waybill.total):'—'),
   el('small','',item.waybill?(configured(item)?billUSD(item.waybill.total):'По накладной'):'Доставка'));
 if(!configured(item)&&!item.waybill){cost.classList.add('not-rated');cost.firstChild.textContent='Уточняется'}
 if(boxes.length&&!done){
  const bar=el('progress','load-progress');bar.max=boxes.length;bar.value=arrived;
  bar.setAttribute('aria-hidden','true');count.append(bar)
 }
 const photos=el('span','photo parcel-cover load-photos');
 if(group.length)photos.dataset.load=item.id;
 else photos.append($('goFreight').querySelector('svg').cloneNode(true));
 photos.append(el('span','stage '+item.status,stages[item.status]));
 const content=el('span','card-content');content.append(name,count,cost);
 line.append(photos,content);
 line.id='loadRow-'+item.id;
 line.onclick=()=>showLoads(item.id,line);
 if(group.length&&done===archive)fillLoadPhotos(photos);
 return line
}
const loadsFilters=listFilters('loads',()=>{
 const stage=$('loadsStage').value;
 if(stage!=='all')archive=stage==='delivered';
 renderLoads()
},{
 placeholder:'Груз, товар или трек',
 fields:[personField,chinaField,['stage','Статус груза',[['all','Все статусы грузов'],...Object.entries(stages)]]],
 sort:[['date','Сначала новые'],['old','Сначала старые'],['name','По названию'],['count','Больше позиций']]
});
function refreshLoads(){
 // Entering Freight already renders its current selection and form.
 // Avoid grouping parcels and mounting a second gallery while it is hidden.
 if(!$('freightPage').hidden||!canWindowList(actual))renderLoads()
}
function renderLoads(){
 const l=loads[selectedLoad];
 $('loadOverview').hidden=!!l;$('loadDetail').hidden=!l;
 $('freightPage').setAttribute('aria-labelledby',l?'loadTitle':'freightTitle');
 if(l){renderDetail(l);return}
 $('loadBatch').hidden=true;
 const filters=loadsFilters.read(),source=sortedLoads();
 const all=source.filter(l=>{
  if(filters.stage!=='all'&&filters.stage!==l.status)return false;
  if(filters.query)return matchesGroup(members(l.id),filters,l.name,loadDate(l.delivered||l.closed||l.created));
  return !filters.filtered||matchesGroup(members(l.id),filters)
 });
 if(filters.sort==='old')all.reverse();
 if(filters.sort==='name')all.sort((a,b)=>a.name.localeCompare(b.name,'ru',{numeric:true}));
 if(filters.sort==='count')all.sort((a,b)=>members(b.id).length-members(a.id).length);
 const current=all.filter(x=>x.status!=='delivered');
 $('loadSummary').textContent='Собираются · '+current.filter(x=>x.status==='open').length+'   /   Закрыты · '+current.filter(x=>x.status==='closed').length;
 $('currentLoads').querySelector('span').textContent=String(current.length);
 $('archivedLoads').querySelector('span').textContent=String(all.length-current.length);
 // Membership changes only when setLoads installs a new snapshot.
 unassignedCount??=countParcels(members(0));
 $('unassignedOrders').querySelector('span').textContent=String(unassignedCount);
 for(const [id,gallery] of Object.entries(loadLists)){
  const panel=$(id),items=id==='currentList'?current:all.filter(item=>item.status==='delivered');
  gallery.clear();panel.replaceChildren();
  if(items.length){gallery.set(items);continue}
  const done=panel.id==='deliveredList',empty=el('div','empty');
  if(source.some(item=>(item.status==='delivered')===done))empty.append(el('strong','','Грузы не найдены'),el('p','','Измени условия поиска или сбрось фильтры.'));
  else empty.append(el('strong','',done?'Нет доставленных грузов':'Нет текущих грузов'),
   el('p','',done?'Здесь сохраняется история доставок.':'Создай груз или выбери посылки в разделе «Покупки».'));
  panel.append(empty)
 }
 selectLoadList(archive)
}
function parcelDescription(group){
 const names=new Set(group.map(x=>whoKey(x)||'Без получателя'));
 return {title:group.map(x=>x.title).join(' · '),owner:[...names].join(', '),track:group[0].tracking||'№ '+shopNumber(group[0])}
}
function renderDetail(l){
 const group=members(l.id),boxes=parcels(group),open=l.status==='open',done=l.status==='delivered';
 $('loadTitle').textContent=l.name;
 const dates=[['Создан',l.created],['Закрыт',l.closed],['Доставлен',l.delivered]].filter(([,s])=>s).map(([v,s])=>v+' '+loadDate(s));
 $('loadStage').className='stage '+l.status;
 $('loadStage').textContent=stages[l.status];
 $('loadDates').textContent=dates.pop()||'';
 $('loadHistory').hidden=!dates.length;
 $('loadHistory').textContent=dates.join(' · ');
 const available={rename:!done,reopen:!open,close:open&&group.length,remove:true,deliver:l.status==='closed'};
 for(const button of $('loadActions').querySelectorAll('[data-load-action]'))button.hidden=!available[button.dataset.loadAction];
 $('checkLoadArrival').hidden=done||!boxes.length;
 $('addLoadBill').hidden=done||!!l.waybill;
 $('collectParcels').hidden=!open;$('viewLoadOrders').hidden=!group.length;
 const paid=configured(l),gross=l.gross??l.waybill?.gross;
 const cost=$('shipmentCost');
 if(paid&&l.waybill)cost.replaceChildren(billValue(l.charge,2),el('small','',' BYN'));
 else cost.textContent=paid?byn(l.charge):done?'Нет данных':'Указать';
 $('shipmentSummary').textContent=paid
  ?'Вес '+grams(l.gross)+' · '+(l.tare==null?'Упаковка не указана':'Упаковка '+grams(l.tare))
  :gross?'Вес по накладной · '+grams(gross):'';
 const facts=$('shipmentFacts');
 facts.replaceChildren();
 if(l.waybill){
  const {cargo,local}=deliveryCharges(l);
  $('cargoAmount').textContent=byn(cargo);
  $('localAmount').textContent=byn(local);
  const kg=n=>(n/1000).toLocaleString('ru-RU',{maximumFractionDigits:3})+' кг';
  const known=hasDeliveryRate(l);
  const fields=[['Общий вес',kg(gross)],['Упаковка',known?kg(l.tare):'Не указана'],
   ['Вес товаров',known?kg(net(l)):'—'],['За кг товаров',known?byn(Math.round(l.charge*1000/net(l))):'—']];
  for(const [name,value] of fields){
   const line=el('span');line.append(el('span','',name),el('b','',value));facts.append(line)
  }
  $('editShipment').querySelector('.shipment-caption').textContent=paid?'Фактическая оплата':done?'Оплата не указана':'Оплата доставки в BYN'
 }
 const expected=boxes.filter(g=>billable(g[0]));
 const counts=[done?'Посылок '+boxes.length:'Прибыло '+expected.filter(g=>receiptOf(g[0])).length+' из '+expected.length,
  'Взвешено '+group.filter(weightOf).length+' из '+group.length];
 const weight=weighed(group);
 if(weight)counts.push(grams(weight));
 $('loadStats').textContent=group.length?counts.join(' · '):'';
 renderLoadParcels(l,group,boxes);
 renderBill(l,group);
 renderRates(l,group);
 renderParticipants(group)
}
const loadPicks=new Set();
function trackBand({items},index,end){
 const track=items[0].trackKey,count=items.length;
 const band=el('div','track-band');
 const range=(index+1===end?end:index+1+'–'+end)+' из '+count;
 const name='Общая посылка';
 const label=end-index===count?name:end-index===1?end+'/'+count:range;
 band.setAttribute('aria-label',name+' · '+track+' · '+range);
 band.append(el('span','band-label',label),el('span','band-track',track));
 return band
}
const loadCards=createGroupedGallery($('loadParcels'),({items,group,canMove,sync},item)=>{
 const id=items[0].id,state=parcelState(item);
 const select=canMove?{
  checked:loadPicks.has(id),
  change:checked=>{if(checked)loadPicks.add(id);else loadPicks.delete(id);sync()}
 }:null;
 const {card,desc,check}=shipmentCard([item],{kind:'load-parcel',list:group,select});
 if(check){
  check.value=id;
  if(items.length>1)check.setAttribute('aria-label','Выбрать всю посылку · '+item.tracking+' · '+item.title)
 }
 if(state==='arrived'&&receiptOf(item))desc.append(el('small','arrival-mark',receiptTime(receiptOf(item))));
 if(state==='transit'&&!item.tracking)desc.append(el('small','','Без трека'));
 return card
},trackBand);
const contentsFilters=listFilters('contents',()=>{
 const l=loads[selectedLoad],group=members(selectedLoad);
 renderLoadParcels(l,group,parcels(group))
},{primary:personField,fields:[chinaField,statusField],sort:productSort});
function renderLoadParcels(l,group,boxes){
 const list=$('loadParcels'),bar=$('loadBatch'),all=$('allLoadParcels'),move=$('moveLoadParcels');
 if(bar.hidden||list.dataset.source!==String(l.id))loadPicks.clear();
 if(list.dataset.source!==String(l.id))contentsFilters.clear();
 list.dataset.source=l.id;
 contentsFilters.host.hidden=!boxes.length;
 const filters=contentsFilters.read();
 const visible=sortProducts(boxes.filter(items=>matchesGroup(items,filters)),filters.sort,items=>items);
 const ordered=visible.flat();
 $('contentsCount').textContent=ordered.length===group.length?group.length:ordered.length+' из '+group.length;
 const rows=visible.map(items=>({items,group:ordered,canMove:items.every(movable),sync}));
 const allowed=new Set(rows.filter(r=>r.canMove).map(r=>r.items[0].id));
 const eligible=new Set(boxes.filter(items=>items.every(movable)).map(items=>items[0].id));
 for(const id of loadPicks)if(!eligible.has(id))loadPicks.delete(id);
 function sync(){
  for(const check of list.querySelectorAll('.check input'))check.checked=loadPicks.has(check.value);
  const n=loadPicks.size;
  bar.hidden=!n;
  syncSelectAll(all,[...allowed].filter(id=>loadPicks.has(id)).length,allowed.size);
  move.textContent='Перенести · '+n;
  setGallerySelection(list,!!n)
 }
 function selectAll(checked){
  for(const id of allowed)if(checked)loadPicks.add(id);else loadPicks.delete(id);
  sync()
 }
 all.onchange=()=>selectAll(all.checked);
 $('clearLoadPicks').onclick=()=>{loadPicks.clear();sync()};
 move.onclick=()=>{
  const selected=boxes.filter(items=>loadPicks.has(items[0].id));
  if(selected.length)loadDialog('assign',selected.flat())
 };
 list.querySelector('.explain')?.remove();
 loadCards.set(rows);
 if(group.length&&!visible.length)list.append(el('p','explain','Посылки не найдены. Измени условия поиска или сбрось фильтры.'));
 if(!group.length)list.append(el('p','explain','Добавь посылки без груза или перенеси их из «Покупок».'));
 sync()
}
function renderRates(l,group,draft=false){
 const configuredRate=hasDeliveryRate(l),weight=weighed(group);
 const missing=unweighedParcels(group).length,rest=configuredRate?net(l)-weight:0;
 const allocated=!configuredRate||!weight?null:draft?distributeLoad(l,group):group.reduce((s,o)=>s+(freight(o)||0),0);
 $('rates').replaceChildren();
 for(const [k,v] of [['Вес товаров',configuredRate?grams(net(l)):'—'],['Ставка за 1 кг',configuredRate?cargoRate(l).toFixed(4).replace('.',',')+' BYN':'—'],['Взвешено',grams(weight)],['Распределено',byn(allocated)]]){
  $('rates').append(el('div','',k),el('b','',v))
 }
 if(configuredRate&&l.tare)$('rates').append(el('div','','Упаковка на 1 кг товара'),el('b','','≈ '+grams(l.tare*1000/net(l))));
 if(missing&&rest>0)$('rates').append(el('div','','На посылку без веса'),el('b','','≈ '+grams(rest/missing)));
 const note=configured(l)&&l.tare===null?
  'Доставка пока не начисляется. Укажи вес упаковки или 0 г, если её нет.':
  !configuredRate?'Расчёт появится после ввода параметров доставки.':
  missing&&rest>0?'Предварительно. Остаток '+grams(rest)+' делится поровну между посылками без веса ('+missing+').':
  missing?'Весь вес уже учтён. Проверь взвешенные позиции и упаковку.':
  rest?'До веса груза осталось '+grams(rest)+'. Расчёт предварительный.':'Вес сходится с весом груза.';
 $('reconcile').textContent=note+(configuredRate&&draft?' Начисления обновятся после сохранения.':'')
}
function renderParticipants(group){
 const names=[...new Set(group.map(whoKey).filter(Boolean))].sort((a,b)=>a.localeCompare(b,'ru'));
 const missing=group.filter(o=>!whoKey(o)).length,list=$('people');list.replaceChildren();
 if(missing)list.append(el('p','explain','Без получателя · '+missing+'. Укажи имя в разделе «Покупки».'));
 for(const name of names){
  const items=group.filter(o=>whoKey(o)===name),b=el('button','personRow'),title=el('span','',name);
  title.append(el('small','','Позиций · '+items.length+'   /   '+measuredSummary(items)));
  b.append(recipientAvatar(name),title,el('b','','Отчёт ›'));b.onclick=()=>personal(name,items);list.append(b)
 }
}

let loadAction,loadOrders;
const loadModal=$('loadDialog'),loadForm=$('loadForm');
function loadNameField(){
 const show=['create','rename'].includes(loadAction)||(loadAction==='assign'&&$('loadTarget').value==='new');
 $('loadNameField').hidden=!show;$('loadName').required=show;
 if(loadAction==='assign')$('saveLoad').textContent=show?'Создать и перенести':$('loadTarget').value==='0'?'Убрать из груза':'Перенести'
}
$('loadTarget').onchange=loadNameField;
$('cancelLoad').onclick=()=>loadModal.close();
loadModal.oncancel=e=>{if(loadBusy)e.preventDefault()};
// Hidden and offscreen parcels remain part of the selection.
function createParcelPicker(){
 const pickList=$('pickParcels'),pickAll=$('pickAllParcels'),pickQuery=$('parcelQuery');
 const filters=listFilters('freeParcel',filter,{fields:[personField,chinaField,statusField],sort:productSort});
 const marked=new Set();
 let rows=[],visible=[];
 const gallery=createGallery(pickList,({group,id})=>shipmentCard(group,{kind:'pick-parcel',select:{
  checked:marked.has(id),change:checked=>{if(checked)marked.add(id);else marked.delete(id);sync()}
 }}).card);
 function sync(){
  const total=marked.size,count=visible.length;
  syncSelectAll(pickAll,visible.filter(r=>marked.has(r.id)).length,count);
  $('pickAllLabel').textContent=(visible.length<rows.length?'Все найденные':'Выбрать все')+' · '+count;
  $('clearParcelPicks').hidden=!total;
  $('mpFromLoad').hidden=!!total;
  $('pickEmpty').hidden=!!count;
  pickList.hidden=!count;
  $('saveLoad').disabled=!total;
  $('saveLoad').textContent=total?'Добавить в груз · '+total:'Добавить в груз'
 }
 function filter(){
  const state=filters.read();
  const ordered=sortProducts([...rows],state.sort,row=>row.group);
  visible=ordered.filter(row=>matchesGroup(row.group,state));
  pickList.scrollTop=0;
  sync();gallery.set(ordered,visible)
 }
 function render(groups){
  marked.clear();filters.clear();
  rows=groups.map(group=>({id:group[0].id,group}));
  filter()
 }
 pickQuery.onkeydown=e=>{
  if(e.key==='Enter'&&!e.isComposing){e.preventDefault();pickQuery.blur()}
 };
 $('resetParcelQuery').onclick=()=>{filters.clear();filter();pickQuery.focus()};
 function refreshChecks(){
  for(const input of pickList.querySelectorAll('input'))input.checked=marked.has(input.value);
  sync()
 }
 pickAll.onchange=()=>{
  for(const {id} of visible)if(pickAll.checked)marked.add(id);else marked.delete(id);
  refreshChecks()
 };
 $('clearParcelPicks').onclick=()=>{marked.clear();refreshChecks()};
 loadModal.onclose=()=>{
  if(!loadModal.open){rows=[];visible=[];marked.clear();gallery.clear();moveList.clear()}
 };
 return {render,selected:()=>rows.filter(r=>marked.has(r.id)).map(r=>r.group[0])}
}
const parcelPicker=createParcelPicker();
const moveList=createGallery($('moveSummary'),group=>{
 const {title,owner,track}=parcelDescription(group),row=el('span','parcel-info');
 row.append(el('b','',title),el('small','',track+' · '+owner),el('small','',loadFor(group[0])?.name||'Без груза'));
 return row
});
function loadDialog(action,items=[]){
 const l=loads[selectedLoad],name=l?'«'+l.name+'»':'';
 const available=items.filter(movable),locked=items.length-available.length;
 loadAction=action;loadOrders=parcelItems(available);
 const assign=action==='assign',collect=action==='collect';
 $('mpFromLoad').hidden=!collect||l?.status!=='open';
 const groups=assign?parcels(loadOrders):[];
 const count='Посылок · '+groups.length+'   /   Позиций · '+loadOrders.length;
 const description={
  create:['Новый сборный груз','После создания выбери посылки и укажи стоимость доставки.','Создать груз'],
  assign:['В сборный груз',count+(loadOrders.length>available.length?'. Включены все позиции с общим треком.':'')+(locked?' Останутся в закрытых или доставленных грузах · '+locked+'.':''),'Перенести'],
  collect:['Добавить посылки','Груз · '+l?.name,'Добавить в груз'],
  rename:['Изменить название',name,'Сохранить'],
  close:['Закрыть груз?',name+' · Состав будет зафиксирован. Можно продолжать взвешивание и уточнять доставку.','Закрыть груз'],
  deliver:['Груз доставлен?',name+' перейдёт в историю. Его посылки исчезнут из текущих покупок. Расчёты и долги сохранятся.','Подтвердить доставку'],
  reopen:['Вернуть в работу?',name+' снова можно будет редактировать. Даты закрытия и доставки будут сброшены.','Открыть заново']
 }[action];
 if(action==='deliver'&&(!hasDeliveryRate(l)||members(l.id).some(o=>!weightOf(o))||net(l)!==weighed(members(l.id)))){
  description[1]+=' Расчёт доставки ещё не завершён. Чтобы исправить вес или параметры позже, открой груз заново.'
 }
 $('loadDialogTitle').textContent=description[0];$('loadPrompt').textContent=description[1];
 $('saveLoad').textContent=description[2];$('saveLoad').disabled=false;
 $('loadError').textContent='';$('loadName').value=action==='rename'?l.name:'';
 $('loadDestination').hidden=!assign;
 $('moveSummary').hidden=!assign;
 moveList.set(groups);
 if(assign){
  const dest=$('loadTarget'),choices=sortedLoads().filter(x=>x.status==='open'&&!loadOrders.every(o=>loadFor(o)===x));
  dest.replaceChildren(...choices.map(x=>optionFor(x.id,x.name)),optionFor('new','+ Создать новый груз'));
  if(loadOrders.some(loadFor))dest.append(optionFor(0,'Убрать из груза'));
  dest.options[0].selected=true;
  if(loadOrders.some(o=>!movable(o))){
   $('loadError').textContent='Часть общего трека уже в закрытом грузе. Сначала открой его заново.';$('saveLoad').disabled=true
  }
 }
 const free=collect?parcels(members(0)):[];
 loadModal.classList.toggle('collecting',free.length>0);
 loadModal.classList.toggle('many-parcels',free.length>=6);
 $('loadChoices').hidden=!free.length;
 // The manual action shares a slot with Clear. Never take a row from the gallery.
 $('saveLoad').hidden=collect&&!free.length;
 if(free.length){
  $('clearParcelPicks').before($('mpFromLoad'));
  parcelPicker.render(free)
 }else if(collect){
  $('loadChoices').before($('mpFromLoad'));
  $('loadPrompt').textContent='Нет свободных посылок. Для переноса из другого груза выбери покупки и нажми «В сборный груз».';
  $('saveLoad').disabled=true
 }
 loadNameField();loadModal.showModal()
}
async function submitLoad(request,error){
 if(loadBusy)return false;
 if(conflict||pending){
  error.textContent=conflict?'Обнови страницу перед сохранением.':'Дождись сохранения изменений.';return false
 }
 const form=request.shipment?$('shipment'):request.waybill?$('billForm'):loadForm;
 loadBusy=form.inert=true;error.textContent='Сохраняю…';
 try{
  const result=await fetch(request.shipment?'/api/state':'/api/loads',{method:request.shipment?'PUT':'POST',headers:requestHeaders,
    body:JSON.stringify({version,...request}),cache:'no-store',signal:AbortSignal.timeout(10000)});
  if(result.status===409){
   conflict=true;error.textContent='Данные изменились в другой вкладке. Обнови страницу.';
   status('error','Есть другая версия','Обнови страницу и проверь состав груза.');return false
  }
  if(!result.ok){
   error.textContent='Изменения не сохранены. Проверь название, статус и допустимый вес груза.';return false
  }
  const data=await result.json();
  version=data.version;setLoads(data);
  if(request.waybill||(request.action==='create'&&loadAction==='create'))selectedLoad=data.loadId;
  if(selectedLoad)archive=loads[selectedLoad].status==='delivered';
  refreshLoadFilter();recalculate(data.delivery);
  if(request.waybill||request.shipment||!['assign','rename','collect'].includes(loadAction))refreshForm();
  refreshLogistics(false);
  if(!$('scanPage').hidden&&$('result').querySelector('.parcel-header'))lookup($('track').value,{reveal:false});
  error.textContent='';status('ok','Сохранено на сервере');
  return true
 }catch{
  error.textContent='Нет подтверждения записи. Обнови страницу и проверь состав груза.';return false
 }finally{loadBusy=form.inert=false}
}
loadForm.onsubmit=async e=>{
 e.preventDefault();
 const error=$('loadError'),request={action:loadAction,id:selectedLoad};
 const selected=loadAction==='collect'?parcelPicker.selected():loadOrders;
 if(loadAction==='collect'){
  if(!selected.length){error.textContent='Выбери хотя бы одну посылку.';return}
  request.action='assign'
 }
 if(request.action==='assign')request.orders=selected.map(o=>o.id);
 if(loadAction==='assign'){
  if($('loadTarget').value==='new')request.action='create';
  else request.id=Number($('loadTarget').value)
 }
 if(['create','rename'].includes(request.action)){
  const name=$('loadName').value.trim().replace(/\s+/gu,' ');
  if(!name){error.textContent='Введи название груза.';return}
  if(sortedLoads().some(l=>(request.action==='create'||l.id!==selectedLoad)&&l.name.toLocaleLowerCase('ru')===name.toLocaleLowerCase('ru'))){
   error.textContent='Такое название уже есть.';return
  }
  request.name=name
 }
 if(request.action==='assign'){
  const toMove=parcelItems(selected);
  if(toMove.some(o=>!movable(o))){
   error.textContent='У посылки общий трек с заказом в закрытом грузе. Сначала открой этот груз заново.';return
  }
  const combined=new Set([...members(request.id),...toMove]);
  if(configured(loads[request.id])&&weighed([...combined])>net(loads[request.id])){
   error.textContent='Вес посылок больше веса груза без упаковки. Уточни параметры доставки или выбери другой груз.';return
  }
 }
 if(!await submitLoad(request,error))return;
 if(loadAction==='assign')clearOrderSelection();
 loadModal.close();
 notify(({create:'Груз создан',rename:'Название сохранено',assign:'Состав груза обновлён',close:'Груз закрыт',deliver:'Груз доставлен и перемещён в историю',reopen:'Груз снова в работе'})[request.action])
};
