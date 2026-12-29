const cancelledImport=o=>o.amount===null&&!o.manual;
const actual=[];
for(const o of orders)if(!cancelledImport(o))actual.push(o);
function attachMarketDetails(lines){
 if(!lines.length)return;
 // Imports usually keep surviving boxes in purchase order. Walk that
 // order once, then fall back to a single index on the first mismatch.
 // Each remaining line has at least one surviving box. If the ID lies
 // beyond this boundary, the rest cannot be in purchase order.
 let next=0,limit=actual.length-lines.length,actualById;
 function purchase(id){
  if(!actualById){
   while(next<limit){
    const o=actual[next++];
    if(o.id===id)return o
   }
   actualById=new Map();
   for(const o of actual)actualById.set(o.id,o);
  }
  return actualById.get(id)
 }
 for(const row of lines){
  limit++;
  const line=row[0],market=row[1],account=row[2],orderId=row[3],lineId=row[4],boxes=row[5];
  for(let i=0;i<boxes.length;i++){
   const o=purchase(boxes[i]??line);
   if(!o||o.manual)continue;
   o.market=market;o.account=account;o.orderId=orderId;o.lineId=lineId;
   o.line=line;o.part=i+1;o.parts=boxes.length
  }
 }
}
if(initialState.marketDetails)attachMarketDetails(initialState.marketDetails);
// Refund edits reload the workspace. Balances and parcel filters can reuse
// the same shares, amount and final-refund flag for this page.
function orderCredit(parts){
 if(!parts?.length)return null;
 return {parts,amount:parts.reduce((sum,part)=>sum+part.share,0),full:parts.some(part=>part.full)}
}
const noCredits=[];
const creditParts=o=>o.credit?.parts||noCredits;
const creditedTo=o=>o.credit?.amount||0;
const fullCredit=o=>o.credit?.full||false;
const refunded=o=>o.stage==='refunded'||fullCredit(o);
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
 img.onerror=()=>{img.onerror=unavailable;img.src=shopPhoto(o.path,full?o.thumbWidth:0)};
 img.src=shopPhoto(o.path,full?0:o.thumbWidth)
}
function chinaLine(item){
 const china=el('span','card-china');
 if(item.manual){
  if(item.manual.shop)china.append(el('span','','Вручную'),el('b','',item.manual.shop));
  else china.textContent='Вручную';
  return china
 }
 china.dataset.stage=item.stage||'';
 china.title=marketplaceName(item.market)+' · '+chinaStatus(item);
 china.append(el('span','','Китай'),el('b','',chinaStatus(item,true)));
 return china
}
function ownerLine(name){
 const owner=el('span','parcel-owner');
 owner.title=name;
 owner.append(el('span','owner-name',name||'Без получателя'));
 return owner
}
function parcelAmounts(group){
 // A shared track gets a combined shipping price only once all its shares are known.
 function sum(read){
  let amount=0;
  for(const item of group){
   const value=read(item);
   if(value==null)return null;
   amount+=value
  }
  return amount
 }
 return productPrices(sum(o=>o.amount),{cost:sum(netCost),total:sum(o=>chargedTotal(o))})
}
function shipmentCard(group,{kind,list,select,ignore,interactive=!!list,prices}){
 const item=group[0],state=parcelState(item);
 const parts=parcelCard(group,{
  kind,ignore,interactive,open:list?()=>showOrder(item,list):null,
  select:select&&{label:'Выбрать посылку · '+(item.tracking||item.title),...select}
 });
 parts.cover.append(el('span','tag '+state,parcelLabel(state)));
 const {title,owner,track}=parcelDescription(group);
 const caption=productCaption(title,group.length===1?galleryCaption(item):'Позиций · '+group.length,{
  titleClass:'item-name',variantClass:group.length===1?'parcel-variant':'parcel-quantity'
 });
 const desc=el('span','parcel-info');
 desc.append(el('small','parcel-track',track));
 const end=el('span','card-end shipment-end');
 end.append(ownerLine(owner),desc);
 if(kind==='load-parcel')end.append(el('span','item-foot',weightLabel(group)));
 parts.body.append(caption,chinaLine(item),prices??parcelAmounts(group),end);
 return {...parts,desc}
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
  const editor=document.querySelector('#parcelDialog[open],#translateDialog[open],#itemEditor[open],#refundDialog[open]');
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
 const full=$('photoLarge');full.alt=o.title;
 full.onerror=()=>{full.onerror=null;full.src=shopPhoto(o.path,o.thumbWidth)};
 full.src=shopPhoto(o.path);
 openPanel(photoView,restoring)
}
function restoreFields(){
 if(!currentOrder)return;
 currentOrder.ui.meta.prepend(currentOrder.ui.track);
 currentOrder.ui.fields.prepend(currentOrder.ui.meta);
 currentOrder.ui.fields.hidden=true;currentOrder.ui.row.append(currentOrder.ui.fields);
 if(!orderGallery.mounted.has(currentOrder))releaseOrderCard(currentOrder);
 currentOrder=null
}
function detailPrice(o){
 const price=$('detailPrice'),hint=$('detailHint'),weight=$('detailWeight');
 price.hidden=hint.hidden=true;
 detailOwner.hidden=weight.parentElement.hidden=cancelledImport(o);
 if(cancelledImport(o))return;
 const cost=netCost(o),charge=freight(o),g=weightOf(o);
 const total=chargedTotal(o,cost,charge);
 const main=price.querySelector('strong'),sum=total??cost;
 main.textContent=sum===null?'Нет цены в BYN':(sum/100).toFixed(2).replace('.',',');
 if(sum!==null)main.append(el('small','',' BYN'));
 price.hidden=false;
 price.setAttribute('aria-label',total===null?'Цена товара':'Итого с доставкой');
 price.querySelector('span').textContent=yuan(o.amount);
 price.classList.toggle('unknown',sum===null);
 weight.textContent=g?grams(g):'Нет данных';
 weight.classList.toggle('absent',!g);
 setOrderRecipient(detailOwner,o);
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
$('numberCopy').onclick=()=>copyOrderText($('numberCopy'),shopNumber(currentOrder),$('numberCopy').querySelector('span'));
function orderCaption(o){
 return (o.variant?o.variant+' · ':'')+o.qty+' шт.'
}
function galleryCaption(o){
 return o.qty===1&&o.variant?o.variant:orderCaption(o)
}
function updateOrderText(o,title,variant){
 o.titleRu||=title!==o.title;o.variantRu||=variant!==o.variant;
 o.title=title;o.variant=variant;
 o.searchText=null;
 invalidateStatement();
 const name=o.ui.row.querySelector('.card-name');
 name.title=name.firstElementChild.textContent=title;
 o.ui.row.querySelector('.card-meta').textContent=galleryCaption(o);
 o.ui.row.querySelector('.photo').setAttribute('aria-label','Открыть карточку · '+title);
 o.ui.input.setAttribute('aria-label','Выбрать · '+title);
 o.ui.costInput.setAttribute('aria-label','Цена BYN · '+title);
 setOrderRecipient(o.ui.recipient,o);
 $('detailTitle').textContent=title;
 $('detailVariant').textContent=orderCaption(o);
 $('detailZoom').querySelector('img').alt=title;
 labelParcel(o.ui.badge,o);update();refreshDetailStatus(o);refreshStatement();
 renderPeople();refreshLoads();renderArrivals()
}
function showOrder(o,list=null,restoring=false){
 // Firefox may restore a different scroll position when leaving a nested photo.
 // Keep the list position from the first open, also when paging through products.
 if(panelHistory&&!orderView.open)listScroll=pageOffset();
 restoreFields();orderCard(o);
 if(!o.ui.fields){
  orderFields(o);
  if(!cancelledImport(o))refreshOrderCard(o)
 }
 currentOrder=o;detailList=list;
 if(panelHistory)lastDetail={order:o,list,url:location.href};
 $('detailTitle').textContent=o.title;
 orderRemovalActions(o);
 showCreditLinks(o);
 $('detailVariant').textContent=orderCaption(o);
 $('shopLabel').textContent=o.manual?marketplaceName(o.market):'Заказ на '+marketplaceName(o.market);
 $('shopLabel').hidden=setProductLink($('productLink'),o.goodsId,o.market,o.product);
 $('syncSingle').hidden=!!o.manual||$('syncPdd').hidden||cancelledImport(o);
 $('translateOrder').hidden=!!o.manual||!account||cancelledImport(o);
 const edit=$('editOrder');
 edit.hidden=o.manual?!activeParcel(o)||!!loadFor(o)&&loadFor(o).status!=='open':$('translateOrder').hidden;
 edit.title=o.manual?'Изменить посылку':'Изменить название и характеристики';
 edit.setAttribute('aria-label',edit.title);
 $('detailDate').textContent=formatDay(o.date.slice(0,10));
 $('detailTime').textContent=o.manual?'':o.date.slice(11,16);
 $('numberCopy').classList.remove('copied');
 $('numberCopy').querySelector('span').textContent='№ '+shopNumber(o)+(o.parts>1?' · '+o.part+' из '+o.parts:'');
 $('detailTrack').append(o.ui.track);
 $('detailShipment').append(o.ui.meta);
 $('shopStatus').textContent=o.manual?'Добавлено вручную':chinaStatus(o);
 $('shopStatus').dataset.stage=o.stage||'';
 $('shopFeedback').hidden=true;$('shopFeedback').textContent='';
 refreshDetailStatus(o);
 detailPrice(o);previewPhoto(o);
 $('detailZoom').onclick=()=>zoomOrder(o);
 if(o.ui.recipient)renderWeightDetails(o);
 $('detailFields').append(o.ui.fields);o.ui.fields.hidden=false;
 orderView.scrollTop=$('detailContent').scrollTop=0;
 openPanel(orderView,restoring)
}
function stepOrder(delta){
 const items=detailOrders(),i=items.indexOf(currentOrder);
 if(i>=0&&items.length>1)showOrder(items[(i+delta+items.length)%items.length],detailList);
 else if(i<0&&items.length){
  // The status just changed and the open item no longer matches the filter.
  const start=orderedItems.indexOf(currentOrder),n=orderedItems.length,shownSet=new Set(shownOrders);
  for(let k=1;k<n;k++){
   const next=orderedItems[(start+delta*k+n)%n];
   if(shownSet.has(next)){showOrder(next);break}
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
 if(panelHistory&&lastDetail?.url===location.href&&pageOffset()!==listScroll)pageScroller().scrollTo(0,listScroll)
};
orderView.onkeydown=e=>{
 if(e.target.matches('select,input,textarea'))return;
 if(['ArrowLeft','ArrowRight'].includes(e.key)){e.preventDefault();stepOrder(e.key==='ArrowRight'?1:-1)}
};
let filteredOrders=[];
const orderGallery=createGallery(grid,orderCard,{
 // Direct links show this panel via CSS before switchPage clears hidden.
 canMeasure:()=>!$('ordersPage').hidden||document.querySelector('main').dataset.opening==='Orders',
 release:o=>{if(o!==currentOrder)releaseOrderCard(o)}
});
function releaseOrderCard(o){
 o.ui=null
}
function orderCard(o){
 if(o.ui)return o.ui.row;
 o.ui={};
 const {card:r,body,check}=parcelCard([o],{
  kind:'card',open:()=>showOrder(o),ignore:'.order-recipient,button.tag',
  select:{change:checked=>{o.selected=checked;updateOrderSelection()}}
 });
 o.ui.row=r;o.ui.input=check;
 const editable=!cancelledImport(o)&&!refunded(o);
 o.ui.badge=el(editable?'button':'span','tag cancel','Отменён');
 if(editable){
  o.ui.badge.setAttribute('aria-haspopup','dialog');
  o.ui.badge.onclick=()=>openParcelStatus(o)
 }
 const caption=productCaption(o.title,galleryCaption(o),{action:true});
 o.ui.prices=productPrices(o.amount,{block:true,unknown:'—'});
 o.ui.end=el('div','card-end');
 body.append(caption,chinaLine(o),o.ui.prices,o.ui.end);
 body.before(o.ui.badge);
 check.checked=o.selected;r.classList.toggle('marked',o.selected);
 // Windowed cards are discarded while scrolling. Build their editor
 // only on first open, keeping its controls for the life of that card.
 if(!grid.classList.contains('windowed'))orderFields(o);
 if(!cancelledImport(o)){
  o.ui.recipient=orderRecipient(()=>openRecipients(o));
  o.ui.end.prepend(o.ui.recipient);
  refreshOrderCard(o)
 }
 return r
}
function orderFields(o){
 const fields=el('div','order-fields');o.ui.fields=fields;fields.hidden=true;
 if((!account||cancelledImport(o))&&(o.title!==o.original||o.variant!==o.sku)){
  const details=el('details');details.append(el('summary','','Текст заказа'),el('p','',o.original),el('p','',o.sku));
  fields.append(details)
 }
 const code=[o.carrier,o.tracking||'Без трека'].filter(Boolean).join(' · ');
 o.ui.track=el(o.tracking?'button':'span',o.tracking?'openParcel':'',code);
 if(o.tracking)o.ui.track.onclick=()=>closePanel(orderView,()=>{switchPage('Scan');lookup(o.tracking)});
 const meta=el('div','order');o.ui.meta=meta;meta.append(o.ui.track);
 if(cancelledImport(o))meta.append(el('span','tag cancel','Отменён'));
 const breakdown=el('div','breakdown'),cost=el('div','cost'),final=el('div','finalPrice');
 o.ui.finalPrice=final;final.hidden=cancelledImport(o);
 if(refunded(o))final.classList.add('refund-price');
 o.ui.price=el('span','payment-value');o.ui.ex=el('div');
 if(cancelledImport(o)){o.ui.price.textContent='—';o.ui.ex.textContent='—';breakdown.hidden=true}
 cost.append(o.ui.price);final.append(o.ui.ex);breakdown.append(cost,final);fields.append(meta,breakdown);
 o.ui.row.append(fields);
 if(!cancelledImport(o))assignRow(o)
}
let orderedItems=orders;
const noWho='\u0001';
let personChoices=[];
function refreshOrderPeople(){
 const names=[...recipientNames].sort((a,b)=>a.localeCompare(b,'ru'));
 const key=JSON.stringify(names);
 if(key===namesKey)return;
 namesKey=key;
 if(filterWho!==noWho&&!recipientNames.has(filterWho))filterWho='';
 const select=$('orderPerson');
 personChoices=[['','Все получатели'],[noWho,'Без получателя'],...names.map(name=>[name,name])];
 select.replaceChildren(...personChoices.map(([value,label])=>optionFor(value,label,filterWho)))
}
function orderSearchText(o){
 return o.searchText??=[o.title,o.original,o.variant,o.sku,shopNumber(o),marketplaceName(o.market),o.account,o.tracking].join(' ').toLowerCase()
}
const shopFilter=$('shopFilter'),shops=new Set(orders.map(o=>o.market||'pdd'));
for(const key of shops)shopFilter.append(optionFor(key,marketplaceName(key),false));
$('marketField').hidden=shops.size<2;
shopFilter.onchange=update;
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
function optionPairs(select){
 return Array.from(select.options,o=>[o.value,o.textContent])
}
const personField=['person','Получатель',()=>personChoices,'orderPerson'];
const chinaField=['china','Доставка по Китаю',optionPairs(chinaFilter),'chinaFilter'];
const loadField=['load','Груз и статус посылки',()=>loadChoices];
const statusField=['status','Статус покупки',[
 ['allOrders','Все покупки'],['onTheWay','В пути'],['receivedOrders','Прибыли'],['missingOnly','Без цены'],
 ['unweighed','Без веса'],['weighed','Взвешены']
]];
const productSort=optionPairs($('orderSort'));
function matchesOrder(o,{person,china,load,status}){
 if(person&&(cancelledImport(o)||whoKey(o)!==(person===noWho?'':person)))return false;
 if(china&&!matchesChina(o,china)||load&&!matchesScope(o,load))return false;
 if(status==='weighed'||status==='unweighed')return !!weightOf(o)===(status==='weighed');
 return !status||orderFilters[status](o)
}
function matchesGroup(items,filters,...labels){
 // The same item must satisfy all conditions. A hit keeps the whole parcel.
 const {query}=filters;
 const groupHit=!query||labels.length>0&&filterText(query,...labels);
 if(groupHit&&!filters.filtered)return true;
 if(!items.length)return groupHit&&!filters.person&&filters.china==='all'&&(!filters.load||filters.load==='all');
 return items.some(o=>{
  if(!matchesOrder(o,filters))return false;
  if(groupHit)return true;
  // The title, identifiers and track are already lowercase. Keep the
  // boundary spaces so one query can also span the track and recipient.
  const extra=(whoKey(o)||'Без получателя')+' '+(o.carrier??'');
  return (orderSearchText(o)+' '+extra.toLowerCase()).includes(query)
 })
}
function sortProducts(rows,key,items){
 if(key==='arrival')return rows.sort((a,b)=>Number(items(b).some(arrivedOrder))-Number(items(a).some(arrivedOrder)));
 return sortByAmount(rows,key,row=>items(row).reduce((sum,o)=>sum+o.amount,0))
}
function filterOrders(current){
 const filters={china:chinaFilter.value,person:filterWho,load:current?null:scope},shop=shopFilter.value;
 const search=$('orderSearch').value.trim().toLocaleLowerCase('ru');
 if(current&&!shop&&!filters.person&&filters.china==='all'&&!search)return current;
 return (current||orderedItems).filter(o=>{
  if((shop&&shop!==(o.market||'pdd'))||!matchesOrder(o,filters))return false;
  return !search||orderSearchText(o).includes(search)
 })
}
function totalsOf(items){
 let cny=0,bynSum=0,priced=0,paid=0,missingCny=0;
 for(const o of items){
  if(cancelledImport(o))continue;
  const price=netCost(o),cost=chargedTotal(o,price)??price;
  if(o.amount===null)missingCny++;else cny+=o.amount;
  paid++;
  if(cost!==null){bynSum+=cost;priced++}
 }
 return {cny:yuan(missingCny?null:cny),byn:priced?byn(bynSum):'—',priced,paid}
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
 const selected=orders.filter(o=>o.selected),n=selected.length?shownOrders.filter(o=>o.selected).length:0;
 const mode=!!selected.length;
 syncSelectAll($('checkShown'),n,shownOrders.length);
 $('orderBatch').hidden=!mode;
 if(mode){
  $('hint').textContent='Выбрано · '+selected.length;
  $('batchAmount').textContent=selectedAmount(selected)
 }
 $('syncSelected').disabled=$('translateSelected').disabled=!selected.some(o=>!o.manual&&!cancelledImport(o));
 $('groupOrders').disabled=!selected.some(movable);
 setGallerySelection(grid,mode);
 for(const o of orderGallery.mounted.keys()){
  o.ui.input.checked=o.selected;o.ui.row.classList.toggle('marked',o.selected)
 }
}
$('checkShown').onchange=()=>{
 for(const o of shownOrders)o.selected=$('checkShown').checked;
 updateOrderSelection()
};
$('clearOrders').onclick=clearOrderSelection;
$('groupOrders').onclick=()=>loadDialog('assign',orders.filter(o=>o.selected&&!cancelledImport(o)));
const arrivedState=state=>state==='arrived'||state==='delivered'||state==='archived';
const arrivedOrder=o=>arrivedState(parcelState(o));
const missingPrice=(o,state)=>valueOfOrder(o)===null&&!exempt(state??parcelState(o));
const orderFilters={
 allOrders:()=>true,
 onTheWay:o=>parcelState(o)==='transit',
 receivedOrders:arrivedOrder,
 missingOnly:o=>missingPrice(o)
};
for(const id of Object.keys(orderFilters))$(id).onclick=()=>{
 orderStatus=orderStatus===id?'allOrders':id;
 // Status narrows the existing search and never changes the badge counts.
 displayOrders(filteredOrders)
};
function sortOrders(sort){
 const ranked=[...orders];
 if(sort==='arrival')ranked.sort((a,b)=>Number(arrivedOrder(b))-Number(arrivedOrder(a)));
 return sortByAmount(ranked,sort,o=>o.amount)
}
function updateOrderTotals(){
 const totals=totalsOf(shownOrders);
 $('sum').textContent=totals.cny;$('sumBYN').textContent=totals.byn;
 $('pricedCount').textContent='Учтено '+totals.priced+' из '+totals.paid
}
function updateOrderPrices(){
 // Only “Без цены” depends on the bank price. Ordering uses the original
 // amount in yuan. A selection can also contain currently hidden orders.
 if(orderStatus==='missingOnly'){
  displayOrders(filteredOrders);
  $('missingOnly').querySelector('span').textContent=shownOrders.length;
  return
 }
 let missing=0;
 for(const o of filteredOrders)if(orderFilters.missingOnly(o))missing++;
 $('missingOnly').querySelector('span').textContent=missing;
 updateOrderTotals();
 if(!$('orderBatch').hidden)updateOrderSelection()
}
function update(current){
 // Input and change handlers receive an Event instead of a purchase list.
 if(!Array.isArray(current))current=null;
 refreshOrderFilters();
 toggleFilters.classList.toggle('active',!!shopFilter.value||!!filterWho||scope!=='current'||chinaFilter.value!=='all');
 const filtered=filteredOrders=filterOrders(current);
 const counts={allOrders:filtered.length,onTheWay:0,receivedOrders:0,missingOnly:0};
 for(const o of filtered){
  const state=parcelState(o);
  if(state==='transit')counts.onTheWay++;
  else if(arrivedState(state))counts.receivedOrders++;
  if(missingPrice(o,state))counts.missingOnly++
 }
 for(const [id,count] of Object.entries(counts))$(id).querySelector('span').textContent=count;
 displayOrders(filtered)
}
function displayOrders(filtered){
 for(const id of Object.keys(orderFilters))$(id).setAttribute('aria-pressed',String(orderStatus===id));
 const shown=orderStatus==='allOrders'?filtered:filtered.filter(orderFilters[orderStatus]);
 shownOrders=shown;
 updateOrderTotals();
 $('orderCount').textContent=(shops.size>1&&!shopFilter.value?'Все площадки':marketplaceName(shopFilter.value||orders[0]?.market))+' · '+shown.length+' из '+orders.length;
 grid.hidden=!shown.length;
 orderGallery.set(orderedItems,shown);
 updateOrderSelection();
 const empty=$('noOrders');
 empty.hidden=!!shown.length;
 if(!shown.length){
  empty.querySelector('strong').textContent=orders.length?'Покупок не найдено':'Здесь появятся покупки';
  empty.querySelector('p').textContent=orders.length?'Измени условия поиска или сбрось фильтры.':'Добавь заказы через расширение Cargo XXL или импортируй файл JSON.';
  const noActive=orders.length&&!actual.some(activeParcel)&&scope==='current';
  if(noActive){
   empty.querySelector('strong').textContent='Нет актуальных покупок';
   empty.querySelector('p').textContent='Открой «Все покупки», чтобы посмотреть историю и изменить статус.'
  }
  $('resetOrders').textContent=noActive?'Показать все покупки':'Сбросить фильтры';
  $('resetOrders').hidden=!orders.length
 }
}
function showPersonOrders(name,key='current'){
 scope=key;refreshLoadFilter();
 shopFilter.options[0].selected=true;filterWho=name;$('orderSearch').value='';orderStatus='allOrders';chinaFilter.options[0].selected=true;
 for(const option of $('orderPerson').options)if(option.value===name)option.selected=true;
 update();switchPage('Orders')
}
$('orderPerson').onchange=()=>{filterWho=$('orderPerson').value;update()};
$('orderSearch').oninput=update;
chinaFilter.onchange=update;
$('resetOrders').onclick=()=>viewOrders(actual.some(activeParcel)?'current':'all');
$('orderSort').onchange=()=>{
 orderedItems=sortOrders($('orderSort').value);
 update()
};
$('openPdf').onclick=()=>{switchPage('Bank');showManualPayment();$('statementFile').click()};
