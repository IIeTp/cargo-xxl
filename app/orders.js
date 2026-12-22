const refunded=o=>o.stage==='refunded';
const shopLabels={waiting:'Ожидает отправки',transit:'В пути по Китаю',signed:'Вручено в Китае',completed:'Сделка завершена',refunded:'Деньги возвращены'};
const chinaLabels={waiting:'Ждёт отправки',transit:'В пути',signed:'Вручено',completed:'Сделка закрыта',refunded:'Возврат'};
function chinaStatus(o,short=false){
 const text=(short?chinaLabels:shopLabels)[o.stage]||'Нет данных';
 return !short&&o.stage==='completed'?text+' · нет отметки о вручении':text
}
function unitValue(n,qty,cur){
 const value=(Math.round(n/qty)/100).toFixed(2).replace('.',',');
 return (n%qty?'≈ ':'')+value+(cur==='CNY'?' ¥':' '+cur)+' / шт.'
}
function previewPhoto(o){
 const zoom=$('detailZoom'),img=zoom.querySelector('img'),missing=zoom.querySelector('span');
 const full=window.matchMedia?.('(max-width:600px)').matches;
 const unavailable=()=>{
  img.hidden=zoom.disabled=true;missing.hidden=false;
  zoom.setAttribute('aria-label','Нет фото')
 };
 img.alt=o.title;img.decoding='async';img.referrerPolicy='no-referrer';
 img.hidden=zoom.disabled=false;missing.hidden=true;
 zoom.setAttribute('aria-label','Увеличить фото');
 if(!o.path)return unavailable();
 img.onerror=()=>{img.onerror=unavailable;img.src=full?o.thumb:o.url};
 img.src=full?o.url:o.thumb
}
function checkCorner(input){
 const corner=el('span','check');corner.append(input);return corner
}
function parcelGalleryCover(group,list){
 const cover=parcelCover(group[0],()=>showOrder(group[0],list));
 if(group.length>1){
  cover.classList.add('group-cover');
  for(const item of group.slice(1,4))cover.append(parcelImage(item));
  cover.setAttribute('aria-label','Открыть посылку · позиций '+group.length)
 }
 return cover
}
function shipmentCard(group,list,cls){
 const o=group[0],card=el('article','parcel-card '+cls),cover=parcelGalleryCover(group,list);
 const state=parcelState(o);cover.append(el('span','tag '+state,parcelLabel(state)));
 const body=el('div','card-body'),desc=parcelDescription(group);
 const title=desc.querySelector('b');title.className='item-name';title.title=title.textContent;
 if(group.length>1)desc.append(el('small','','Позиций · '+group.length));
 body.append(desc);card.append(cover,body);
 return {card,desc,body}
}
const orderView=$('orderView'),photoView=$('photoView'),grid=$('rows');
let currentOrder=null,shownOrders=[],orderStatus='allOrders',filterWho='',namesKey;
// A statement can include returns and archived items hidden by the gallery.
let detailList=null;
const detailOrders=()=>detailList??shownOrders;
// Keep the order and its filtered list in memory. History only records the
// two levels of the viewer, never parcel data or one entry per arrow click.
const panelHistory=typeof history!=='undefined'&&typeof history.pushState==='function'?history:null;
const viewerId=Date.now(); // Entries left by a page reload have no matching in-memory order.
let lastDetail=null,leavingPanel=false,afterDetail=null;
function openPanel(dialog,restoring=false){
 if(dialog.open)return;
 if(!restoring)panelHistory?.pushState({viewerId,panel:dialog.id},'');
 dialog.showModal()
}
function closePanel(dialog,after=null){
 if(leavingPanel)return;
 if(!dialog.open)return after?.();
 if(panelHistory?.state?.viewerId===viewerId&&panelHistory.state.panel===dialog.id){
  leavingPanel=true;afterDetail=after;panelHistory.back()
 }else{
  dialog.close();after?.()
 }
}
for(const dialog of [orderView,photoView]){
 dialog.oncancel=e=>{e.preventDefault();closePanel(dialog)}
}
photoView.querySelector('form').onsubmit=e=>{e.preventDefault();closePanel(photoView)};
if(panelHistory)window.addEventListener('popstate',e=>{
 const next=e.state?.viewerId===viewerId&&e.state.panel;
 const after=afterDetail;
 afterDetail=null;leavingPanel=false;
 // Browser Back can bypass the native cancel event of a nested editor.
 if(orderView.open&&!photoView.open&&!next){
  const editor=document.querySelector('#parcelDialog[open],#translateDialog[open]');
  if(editor){
   panelHistory.pushState({viewerId,panel:orderView.id},'');
   if(editor.requestClose)editor.requestClose();
   else if(!editor.querySelector('form[inert]'))editor.close();
   return
  }
 }
 if(photoView.open&&next!==photoView.id)photoView.close();
 if(next===orderView.id||next===photoView.id){
  // Forward may restore either level, including a jump over the order.
  if(!lastDetail||lastDetail.url!==location.href)return;
  if(!orderView.open)showOrder(lastDetail.order,lastDetail.list,true);
  if(next===photoView.id&&!photoView.open)zoomOrder(currentOrder,true)
 }else if(orderView.open)orderView.close();
 after?.()
});
function zoomOrder(o,restoring=false){
 $('photoTitle').textContent=o.title;
 const full=$('photoLarge');full.alt=o.title;full.onerror=()=>{full.onerror=null;full.src=o.thumb};full.src=o.url;
 openPanel(photoView,restoring)
}
function restoreFields(){
 if(!currentOrder)return;
 currentOrder.fields.hidden=true;currentOrder.row.append(currentOrder.fields);
 $('detailOwner').replaceChildren();currentOrder=null
}
function detailPrice(o){
 const price=$('detailPrice');
 price.hidden=o.amount===null;
 price.querySelector('strong').textContent=o.cardPrice.textContent;
 price.querySelector('span').textContent=yuan(o.amount);
 price.classList.toggle('unknown',o.cardPrice.classList.contains('unknown'))
}
function showOrder(o,list=null,restoring=false){
 restoreFields();currentOrder=o;detailList=list;
 if(panelHistory)lastDetail={order:o,list,url:location.href};
 $('detailTitle').textContent=o.title;
 $('detailVariant').textContent=o.caption;
 const link=$('productLink'),hasProduct=/^[1-9]\d{0,31}$/.test(o.goodsId);
 link.hidden=!hasProduct;$('shopLabel').hidden=hasProduct;
 if(hasProduct)link.href='https://mobile.yangkeduo.com/goods.html?goods_id='+o.goodsId;
 else link.removeAttribute('href');
 $('syncSingle').hidden=$('syncPdd').hidden||o.amount===null;
 $('translateOrder').hidden=!initialState.account||o.amount===null;
 $('shopStatus').textContent=chinaStatus(o);
 $('shopStatus').dataset.stage=o.stage||'';
 $('shopFeedback').hidden=true;$('shopFeedback').textContent='';
 refreshDetailStatus(o);
 detailPrice(o);previewPhoto(o);
 $('detailZoom').onclick=()=>zoomOrder(o);
 if(o.recipient){
  renderWeightDetails(o);
  const picker=recipientPicker('Получатель · '+o.title,whoKey(o),o.changeOwner);
  picker.box.querySelector('select').disabled=delivered(o);
  $('detailOwner').append(picker.box)
 }
 $('detailFields').append(o.fields);o.fields.hidden=false;
 orderView.scrollTop=$('detailContent').scrollTop=0;
 openPanel(orderView,restoring)
}
function stepOrder(delta){
 const items=detailOrders(),i=items.indexOf(currentOrder);
 if(i>=0&&items.length>1)showOrder(items[(i+delta+items.length)%items.length],detailList);
 else if(i<0&&items.length){
  // The status just changed and the open item no longer matches the filter.
  const start=orderedItems.indexOf(currentOrder),n=orderedItems.length;
  for(let k=1;k<n;k++){
   const next=orderedItems[(start+delta*k+n)%n];
   if(!next.row.hidden){showOrder(next);break}
  }
 }
}
$('previousOrder').onclick=()=>stepOrder(-1);
$('nextOrder').onclick=()=>stepOrder(1);
$('closeOrder').onclick=()=>closePanel(orderView);
orderView.onscroll=()=>orderView.classList.toggle('past-photo',orderView.scrollTop>=$('detailZoom').offsetHeight-64);
orderView.onclose=()=>{
 if(orderView.open)return;
 restoreFields();detailList=null
};
orderView.onkeydown=e=>{
 if(e.target.matches('select,input,textarea'))return;
 if(['ArrowLeft','ArrowRight'].includes(e.key)){e.preventDefault();stepOrder(e.key==='ArrowRight'?1:-1)}
};
for(const o of orders){
 const r=el('article','card parcel-card');o.row=r;
 const photo=parcelCover(o,true);
 const pick=el('label','check'),ch=el('input');ch.type='checkbox';ch.setAttribute('aria-label','Выбрать · '+o.title);o.input=ch;
 ch.onchange=()=>{o.selected=ch.checked;updateOrderSelection()};pick.append(ch);
 const editable=o.amount!==null&&!refunded(o);
 o.badge=el(editable?'button':'span','tag cancel','Отменён');
 if(editable){
  o.badge.setAttribute('aria-haspopup','dialog');
  o.badge.onclick=()=>openParcelStatus(o)
 }
 const body=el('div','card-content'),title=el('button','card-name',o.title);
 title.title=o.title;
 o.caption=[o.variant,o.qty+' шт.'].filter(Boolean).join(' · ');
 const prices=el('div','cardcost'),goods=el('div'),total=el('div');
 o.cardSummary=total;total.hidden=o.amount===null;
 o.cardPrice=el('strong','','—');o.cardTotal=el('strong','','—');o.priceNote=el('small','','Отменён');
 goods.append(o.cardPrice,el('small','',yuan(o.amount)));total.append(o.cardTotal,o.priceNote);prices.append(goods,total);
 const more=el('button','more','›');
 more.setAttribute('aria-label','Открыть · '+o.title);
 o.end=el('div','card-end');o.end.append(more);
 if(o.amount===null)o.end.prepend(el('small','','Отменён'));
 const china=el('p','card-china');
 china.dataset.stage=o.stage||'';
 china.title='Pinduoduo · '+chinaStatus(o);
 china.append(el('span','','Китай'),el('b','',chinaStatus(o,true)));
 body.append(title,el('p','card-meta',o.caption),china,prices,o.end);
 const fields=el('div','order-fields');o.fields=fields;fields.hidden=true;
 if(o.title!==o.original||o.variant!==o.sku){
  const details=el('details');details.append(el('summary','','Текст заказа'),el('p','',o.original),el('p','',o.sku));
  fields.append(details)
 }
 const date=o.date.slice(0,10).split('-').reverse().join('.');
 const order=el('div','order-info'),tracking=el('div','tracking');
 order.append(el('b','',date+' · '+o.date.slice(11,16)),el('small','','№ '+o.id),
   el('span',o.amount===null?'tag cancel':'tag',o.amount===null?'Отменён':refunded(o)?'Возвращено':'Оплачен'));
 if(o.tracking){
  const trackBtn=el('button','link openParcel',o.tracking);
  trackBtn.onclick=()=>closePanel(orderView,()=>{switchPage('Scan');lookup(o.tracking)});
  tracking.append(el('small','',o.carrier||'Трек-номер'),trackBtn)
 }else if(o.amount!==null)tracking.append(el('small','',[o.carrier,'Без трека'].filter(Boolean).join(' · ')));
 const meta=el('div','order');meta.append(order,tracking);
 const breakdown=el('div','breakdown'),cost=el('div','cost'),final=el('div','finalPrice');
 o.finalPrice=final;final.hidden=o.amount===null;
 if(refunded(o))final.classList.add('refund-price');
 o.price=el('div');o.ex=el('div');
 if(o.amount===null){o.price.textContent='—';o.ex.textContent='—'}
 cost.append(o.price);final.append(o.ex);breakdown.append(cost,final);fields.append(meta,breakdown);
 r.append(photo,pick,o.badge,body,fields);
 r.onclick=e=>{
  if(pick.contains(e.target))return;
  if(grid.classList.contains('selecting')){
   e.preventDefault();ch.click();return
  }
  if(!e.target.closest('.recipient-picker,button.tag'))showOrder(o)
 };
 grid.append(r)
}
let orderedItems=orders;
const noWho='\u0001';
function refreshOrderPeople(){
 const names=[...recipientNames].sort((a,b)=>a.localeCompare(b,'ru'));
 const key=JSON.stringify(names);
 if(key===namesKey)return;
 namesKey=key;
 if(filterWho!==noWho&&!recipientNames.has(filterWho))filterWho='';
 const select=$('orderPerson');
 select.replaceChildren();
 for(const name of ['',noWho,...names]){
  const option=el('option','',name===noWho?'Без получателя':name||'Все получатели');
  option.value=name;select.append(option);if(name===filterWho)option.selected=true
 }
}
function orderSearchText(o){
 return [o.title,o.original,o.variant,o.sku,o.id,o.tracking].join(' ').toLocaleLowerCase('ru')
}
const chinaFilter=$('chinaFilter');
function matchesChina(o,stage){
 if(stage==='all')return true;
 if(stage==='pending')return (o.stage==='waiting'||o.stage==='transit')&&activeParcel(o)&&!arrivedOrder(o);
 return (o.stage||'unknown')===stage
}
function filterOrders(){
 const stage=chinaFilter.value;
 const search=$('orderSearch').value.trim().toLocaleLowerCase('ru');
 return orderedItems.filter(o=>{
  if(!matchesScope(o)||!matchesChina(o,stage))return false;
  if(filterWho&&(o.amount===null||whoKey(o)!==(filterWho===noWho?'':filterWho)))return false;
  return !search||orderSearchText(o).includes(search)
 })
}
function totalsOf(items){
 let cny=0,bynSum=0,priced=0,paid=0;
 for(const o of items){
  if(o.amount===null)continue;
  const cost=valueOfOrder(o);cny+=o.amount;paid++;
  if(cost!==null){bynSum+=cost;priced++}
 }
 return {cny:yuan(cny),byn:priced?byn(bynSum):'—',priced,paid}
}
function clearOrderSelection(){
 for(const o of orders)o.selected=false;
 updateOrderSelection()
}
function updateOrderSelection(){
 const selected=orders.filter(o=>o.selected),n=shownOrders.filter(o=>o.selected).length;
 const mode=!!selected.length,all=$('checkShown');
 all.checked=!!n&&n===shownOrders.length;
 all.indeterminate=!!n&&n!==shownOrders.length;all.disabled=!shownOrders.length;
 $('orderBatch').hidden=!mode;
 if(mode){
  const totals=totalsOf(selected);
  $('hint').textContent='Выбрано · '+selected.length;
  $('batchAmount').textContent=totals.byn+(totals.priced<totals.paid?' за '+totals.priced+' из '+totals.paid:'')+' · '+totals.cny
 }
 $('syncSelected').disabled=!selected.some(o=>o.amount!==null);
 $('groupOrders').disabled=!selected.some(movable);
 if(grid.classList.contains('selecting')!==mode){
  grid.classList.toggle('selecting',mode);
  for(const part of grid.querySelectorAll('.photo,.card-content,button.tag'))part.inert=mode
 }
 for(const o of orders){
  o.input.checked=o.selected;o.row.classList.toggle('marked',o.selected)
 }
}
$('checkShown').onchange=()=>{
 for(const o of shownOrders)o.selected=$('checkShown').checked;
 updateOrderSelection()
};
$('clearOrders').onclick=clearOrderSelection;
$('groupOrders').onclick=()=>loadDialog('assign',orders.filter(o=>o.selected&&o.amount!==null));
const arrivedOrder=o=>['arrived','delivered','archived'].includes(parcelState(o));
const orderFilters={
 allOrders:()=>true,
 onTheWay:o=>parcelState(o)==='transit',
 receivedOrders:arrivedOrder,
 missingOnly:o=>billable(o)&&valueOfOrder(o)===null
};
for(const id of Object.keys(orderFilters))$(id).onclick=()=>{orderStatus=orderStatus===id?'allOrders':id;update()};
function sortOrders(sort){
 const ranked=[...orders];
 if(sort==='price'||sort==='low'){
  const direction=sort==='price'?-1:1;
  ranked.sort((a,b)=>{
   if(a.amount===null||b.amount===null)return Number(a.amount===null)-Number(b.amount===null);
   return direction*(a.amount-b.amount)
  })
 }
 if(sort==='arrival')ranked.sort((a,b)=>Number(arrivedOrder(b))-Number(arrivedOrder(a)));
 return ranked
}
function update(){
 refreshOrderFilters();
 const filtered=filterOrders();
 for(const [id,test] of Object.entries(orderFilters)){
  $(id).querySelector('span').textContent=filtered.filter(test).length;
  $(id).setAttribute('aria-pressed',String(orderStatus===id))
 }
 const shown=filtered.filter(orderFilters[orderStatus]);
 shownOrders=shown;
 const totals=totalsOf(shown);
 $('sum').textContent=totals.cny;$('sumBYN').textContent=totals.byn;
 $('pricedCount').textContent='Учтено '+totals.priced+' из '+totals.paid;
 $('orderCount').textContent='Pinduoduo · '+shown.length+' из '+orders.length;
 const visible=new Set(shown);
 for(const o of orders)o.row.hidden=!visible.has(o);
 updateOrderSelection();
 const empty=$('noOrders');
 empty.hidden=!!shown.length;grid.hidden=!shown.length;
 if(!shown.length){
  empty.querySelector('strong').textContent=orders.length?'Покупок не найдено':'Здесь появятся покупки';
  empty.querySelector('p').textContent=orders.length?'Измени условия поиска или сбрось фильтры.':'Добавь заказы через расширение Pinduoduo или импортируй файл JSON.';
  const noActive=orders.length&&!actual.some(activeParcel)&&scope==='current';
  if(noActive){
   empty.querySelector('strong').textContent='Нет актуальных покупок';
   empty.querySelector('p').textContent='Открой «Все покупки», чтобы посмотреть историю и изменить статус.'
  }
  $('resetOrders').textContent=noActive?'Показать все покупки':'Сбросить фильтры';
  $('resetOrders').hidden=!orders.length
 }
}
function showPersonOrders(name,keepScope=false){
 if(!keepScope){scope=name?'all':'current';refreshLoadFilter()}
 filterWho=name;$('orderSearch').value='';orderStatus='allOrders';chinaFilter.options[0].selected=true;
 for(const option of $('orderPerson').options)if(option.value===name)option.selected=true;
 update();switchPage('Orders')
}
$('orderPerson').onchange=()=>{filterWho=$('orderPerson').value;update()};
$('orderSearch').oninput=update;
chinaFilter.onchange=update;
$('resetOrders').onclick=()=>viewOrders(actual.some(activeParcel)?'current':'all');
$('orderSort').onchange=()=>{
 orderedItems=sortOrders($('orderSort').value);
 const fragment=document.createDocumentFragment();
 for(const o of orderedItems)fragment.append(o.row);
 grid.append(fragment);update()
};
$('openPdf').onclick=()=>{switchPage('Bank');showManualPayment();$('statementFile').click()};
