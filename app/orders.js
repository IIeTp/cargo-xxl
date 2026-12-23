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
let lastDetail=null,leavingPanel=false,afterDetail=null,listScroll=0;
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
  const editor=document.querySelector('#parcelDialog[open],#translateDialog[open],#itemEditor[open]');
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
 currentOrder.meta.prepend(currentOrder.track);
 currentOrder.fields.prepend(currentOrder.meta);
 currentOrder.fields.hidden=true;currentOrder.row.append(currentOrder.fields);
 $('detailOwner').replaceChildren();currentOrder=null
}
function detailPrice(o){
 const price=$('detailPrice'),hint=$('detailHint'),weight=$('detailWeight');
 price.hidden=hint.hidden=true;
 if(o.amount===null)return;
 const cost=valueOfOrder(o),charge=freight(o),g=weightOf(o);
 const total=chargedTotal(o,charge);
 const main=price.querySelector('strong'),sum=total??cost;
 main.textContent=sum===null?'Нет цены в BYN':(sum/100).toFixed(2).replace('.',',');
 if(sum!==null)main.append(el('small','',' BYN'));
 price.hidden=false;
 price.setAttribute('aria-label',total===null?'Цена товара':'Итого с доставкой');
 price.querySelector('span').textContent=yuan(o.amount);
 price.classList.toggle('unknown',sum===null);
 weight.textContent=g?grams(g):'Нет данных';
 weight.classList.toggle('absent',!g);
 recipientAvatar(whoKey(o),$('detailAvatar'));
 if(!billable(o))return;
 hint.hidden=false;
 hint.classList.toggle('final',total!==null);
 if(total===null){
  hint.textContent=!g?'Цена не окончательная':charge===null?'Доставка ещё не рассчитана':'Доставка '+byn(charge);
  return
 }
 const part=(label,value)=>{
  const box=el('span','',label+' ');
  box.append(el('b','',byn(value)));return box
 };
 hint.replaceChildren(part('Товар',cost),el('span','plus','+'),part('Доставка',charge))
}
async function copyOrderText(button,text,fallback){
 try{
  await navigator.clipboard.writeText(text);
  button.classList.add('copied');
  setTimeout(()=>button.classList.remove('copied'),1500)
 }catch{
  const range=document.createRange(),selection=window.getSelection();
  range.selectNodeContents(fallback);selection.removeAllRanges();selection.addRange(range)
 }
}
$('numberCopy').onclick=()=>copyOrderText($('numberCopy'),currentOrder.id,$('numberCopy').querySelector('span'));
function orderCaption(o){
 return [o.variant,o.qty+' шт.'].filter(Boolean).join(' · ')
}
function galleryCaption(o){
 return o.qty===1&&o.variant?o.variant:o.caption
}
function updateOrderText(o,title,variant){
 o.titleRu||=title!==o.title;o.variantRu||=variant!==o.variant;
 o.title=title;o.variant=variant;o.caption=orderCaption(o);
 const name=o.row.querySelector('.card-name');
 name.title=name.textContent=title;
 o.row.querySelector('.card-meta').textContent=galleryCaption(o);
 o.row.querySelector('.photo').setAttribute('aria-label','Открыть карточку · '+title);
 o.row.querySelector('.more').setAttribute('aria-label','Открыть · '+title);
 o.input.setAttribute('aria-label','Выбрать · '+title);
 o.costInput.setAttribute('aria-label','Цена BYN · '+title);
 for(const box of [o.recipient.box,$('detailOwner')]){
  box.querySelector('select').setAttribute('aria-label','Получатель · '+title);
  box.querySelector('input').setAttribute('aria-label','Новое имя · Получатель · '+title)
 }
 $('detailTitle').textContent=title;
 $('detailVariant').textContent=o.caption;
 $('detailZoom').querySelector('img').alt=title;
 labelParcel(o.badge,o);update();refreshDetailStatus(o);refreshStatement();
 renderPeople();renderLoads();refreshArrivalScope()
}
function showOrder(o,list=null,restoring=false){
 // Firefox may restore a different scroll position when leaving a nested photo.
 // Keep the list position from the first open, also when paging through products.
 if(panelHistory&&!orderView.open)listScroll=window.scrollY;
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
 $('editOrder').hidden=$('translateOrder').hidden;
 $('detailDate').textContent=formatDay(o.date.slice(0,10));
 $('detailTime').textContent=o.date.slice(11,16);
 $('numberCopy').classList.remove('copied');
 $('numberCopy').querySelector('span').textContent='№ '+o.id;
 $('detailTrack').append(o.track);
 $('detailShipment').append(o.meta);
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
 restoreFields();detailList=null;
 if(panelHistory&&lastDetail?.url===location.href&&window.scrollY!==listScroll)window.scrollTo(0,listScroll)
};
orderView.onkeydown=e=>{
 if(e.target.matches('select,input,textarea'))return;
 if(['ArrowLeft','ArrowRight'].includes(e.key)){e.preventDefault();stepOrder(e.key==='ArrowRight'?1:-1)}
};
const deliveryTruck=document.querySelector('.delivery-truck');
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
 o.caption=orderCaption(o);
 const prices=el('div','cardcost'),goods=el('div'),total=el('div');
 o.cardSummary=total;total.hidden=o.amount===null;
 o.cardPrice=el('strong','','—');o.cardTotal=el('strong','','—');o.priceNote=el('small','','Отменён');
 goods.append(o.cardPrice,el('small','',yuan(o.amount)));
 const truck=el('span','delivery-icon');
 truck.setAttribute('role','img');truck.setAttribute('aria-label','С доставкой');truck.title='С доставкой';
 truck.append(deliveryTruck.cloneNode(true));
 total.append(o.cardTotal,truck,o.priceNote);prices.append(goods,total);
 const more=el('button','more','›');
 more.setAttribute('aria-label','Открыть · '+o.title);
 o.end=el('div','card-end');o.end.append(more);
 if(o.amount===null)o.end.prepend(el('small','','Отменён'));
 const china=el('p','card-china');
 china.dataset.stage=o.stage||'';
 china.title='Pinduoduo · '+chinaStatus(o);
 china.append(el('span','','Китай'),el('b','',chinaStatus(o,true)));
 const caption=el('div','gallery-name');
 caption.append(title,el('p','card-meta',galleryCaption(o)));
 body.append(caption,china,prices,o.end);
 const fields=el('div','order-fields');o.fields=fields;fields.hidden=true;
 if((!initialState.account||o.amount===null)&&(o.title!==o.original||o.variant!==o.sku)){
  const details=el('details');details.append(el('summary','','Текст заказа'),el('p','',o.original),el('p','',o.sku));
  fields.append(details)
 }
 const code=[o.carrier,o.tracking||'Без трека'].filter(Boolean).join(' · ');
 o.track=el(o.tracking?'button':'span',o.tracking?'openParcel':'',code);
 if(o.tracking)o.track.onclick=()=>closePanel(orderView,()=>{switchPage('Scan');lookup(o.tracking)});
 const meta=el('div','order');o.meta=meta;meta.append(o.track);
 if(o.amount===null)meta.append(el('span','tag cancel','Отменён'));
 const breakdown=el('div','breakdown'),cost=el('div','cost'),final=el('div','finalPrice');
 o.finalPrice=final;final.hidden=o.amount===null;
 if(refunded(o))final.classList.add('refund-price');
 o.price=el('span','payment-value');o.ex=el('div');
 if(o.amount===null){o.price.textContent='—';o.ex.textContent='—';breakdown.hidden=true}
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
const chinaFilter=$('chinaFilter'),toggleFilters=$('toggleFilters');
toggleFilters.onclick=()=>{
 const open=toggleFilters.getAttribute('aria-expanded')==='true';
 toggleFilters.setAttribute('aria-expanded',String(!open))
};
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
  const cost=chargedTotal(o)??valueOfOrder(o);cny+=o.amount;paid++;
  if(cost!==null){bynSum+=cost;priced++}
 }
 return {cny:yuan(cny),byn:priced?byn(bynSum):'—',priced,paid}
}
function selectedAmount(items){
 const {byn,cny,priced,paid}=totalsOf(items);
 return byn+(priced<paid?' за '+priced+' из '+paid:'')+' · '+cny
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
  $('hint').textContent='Выбрано · '+selected.length;
  $('batchAmount').textContent=selectedAmount(selected)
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
 toggleFilters.classList.toggle('active',!!filterWho||scope!=='current'||chinaFilter.value!=='all');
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
