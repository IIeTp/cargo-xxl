// Both the personal link and its admin preview run on the recipient report alone.
// Keep this independent of the authenticated order list, including in the viewer.
const recipientStatuses={waiting:'Ждёт отправки',transit:'В пути',signed:'Вручено в Китае',completed:'Сделка закрыта',
  delivered:'Доставлена',arrived:'Прибыла',returned:'Возврат',lost:'Утеряна',cancelled:'Отменена'};
// "Current" is per recipient. Closing the load ends this period even if
// delivery is still pending. Never use another person's most recent load.
function recipientPeriod(items,loadOf,choice,matches){
 if(choice!=='current')return {key:choice,items:choice==='all'?items:items.filter(o=>matches(o,choice))};
 let last=null;
 const open=new Map(),selected=[];
 // Keep the winning group in input order. The first open load
 // supersedes all closed loads, even if their items arrive later.
 for(const item of items){
  const load=loadOf(item);
  if(!load)continue;
  if(load.status==='open'){
   if(!open.size)selected.length=0;
   open.set(load.id,load)
  }else if(open.size)continue;
  else if(!last||load.closed>last.closed||load.closed===last.closed&&load.id>last.id){
   last=load;selected.length=0
  }else if(load.id!==last.id)continue;
  selected.push(item)
 }
 if(open.size)return {key:'open',items:selected,label:open.size===1?open.values().next().value.name:'Открытые грузы · '+open.size};
 if(last)return {key:String(last.id),items:selected,label:'Последний приход · '+last.name};
 return {key:'all',items,label:items.length?'Без груза':''}
}
function linkWithLoad(token,scope){
 // Keep the entire private link in the fragment, including the initial view.
 return personalPrefix+token+(scope==='current'?'':'?load='+encodeURIComponent(scope))
}
function loadSwitcher(prefix,onChange){
 const root=$(prefix+'Scope'),field=el('div','order-field'),select=el('select');
 root.className='load-switch list-filters';
 root.setAttribute('role','group');root.setAttribute('aria-label','Показать покупки');
 select.id=prefix+'Load';select.setAttribute('aria-label','Выбрать груз');
 field.append($('loadFilter').previousElementSibling.cloneNode(true),select);
 const tabs=[['current','Актуальные'],['all','Все грузы']].map(([key,title])=>{
  const b=el('button','scope-tab',title);b.type='button';b.dataset.scope=key;
  b.onclick=()=>choose(key);
  return b
 });
 root.replaceChildren(...tabs,field);
 const paint=connectFilters(root);
 function sync(){
  paint();
  const value=select.value,custom=value!=='current'&&value!=='all';
  for(const tab of tabs)tab.setAttribute('aria-pressed',String(tab.dataset.scope===value));
  const button=field.querySelector('button');
  if(button){
   button.toggleAttribute('data-active',custom);
   const label=select.options[select.selectedIndex]?.textContent;
   button.replaceChildren(el('span','wide-scope',custom?label:'Выбрать груз'),el('span','short-scope','Груз'))
  }
 }
 function choose(key){
  if(key===select.value)return;
  for(const opt of select.options)if(opt.value===key)opt.selected=true;
  select.onchange()
 }
 select.onchange=()=>{sync();onChange(select.value)};
 function fill(options,key=select.value||'current'){
  const choices=[['current','Актуальные'],['all','Все грузы'],...options];
  if(!choices.some(([value])=>value===key))key='current';
  select.replaceChildren(...choices.map(([value,title])=>optionFor(value,title,key)));
  root.hidden=false;sync()
 }
 return {fill,get value(){return select.value},get title(){return Array.from(select.options).find(o=>o.selected)?.textContent}}
}
// The filtered sequence is also the viewer's navigation order. Searching
// inside a load never changes its totals or the account-wide balance.
function reportGallery(host,list,cards,kind){
 host.replaceChildren();host.hidden=!cards.length;
 const filters=listFilters(host.id.replace(/Filters$/,''),draw,{
  host,placeholder:'Товар или вариант',
  fields:[['status','Статус покупки',[['all','Все статусы'],...Object.entries(recipientStatuses)],'chinaFilter'],
   ['cost','Цена',[['all','Все цены'],['unknown','Без цены'],['delivery','С доставкой'],['pending','Доставка уточняется']]],
   ['weight','Фактический вес',[['all','Любой вес'],['known','Взвешены'],['unknown','Без веса']]]],
  sort:[['default','По порядку'],['price','Сначала дорогие, BYN'],['low','Сначала дешёвые, BYN']]
 });
 const empty=el('p','filter-empty','Покупки не найдены. Измени условия поиска или сбрось фильтры.');
 host.append(empty);
 let visible=[],mixed=false;
 const gallery=createGallery(list,(_,index)=>recipientCard(visible,index,kind,mixed));
 function draw(){
  const {query,status,cost,weight,sort,filtered}=filters.read();
  mixed=cards.some(item=>item.load?.id!==cards[0].load?.id);
  visible=cards.filter(item=>{
   if(status!=='all'&&item.status!==status)return false;
   if(weight!=='all'&&!!item.grams!==(weight==='known'))return false;
   if(cost==='unknown'&&item.cost!==null||cost==='delivery'&&item.total===null||
    cost==='pending'&&(!item.charged||item.shipping!==null))return false;
   return filterText(query,item.title,item.variant)
  });
  sortByAmount(visible,sort,item=>item.total??item.cost);
  if(kind==='my-item'){
   // Keep the search and its reset reachable when a filter leaves just one result.
   host.hidden=!cards.length||(cards.length===1&&!query&&!filtered&&sort==='default');
   list.classList.toggle('one-purchase',cards.length===1);
   const count=$('myCount');
   count.hidden=cards.length<=1&&visible.length===cards.length;
   count.textContent=visible.length+(visible.length===cards.length?'':' из '+cards.length)
  }
  empty.hidden=!!visible.length;
  gallery.clear();gallery.set(visible)
 }
 draw();
 return {clear:gallery.clear,show(items){cards=items;draw()}}
}
let purchaseGallery;
function reportTotals(items){
 let goods=0,shipping=0,priced=0,rated=0,count=0;
 for(const item of items){
  if(!item.charged)continue;
  count++;
  if(item.cost!==null){goods+=item.cost;priced++}
  if(item.shipping!==null){shipping+=item.shipping;rated++}
 }
 return {goods:count&&!priced?null:goods,shipping:count&&!rated?null:shipping,
  total:goods+shipping,partial:priced<count||rated<count,missing:priced<count,unweighed:rated<count}
}
function reportBalance(panel,period,items,all,paid){
 const expanded=panel.querySelector('details')?.open;
 const totals=el('div','account-totals'),part=reportTotals(items);
 const title=el('div','scope-caption',period);
 title.id='myPeriod';title.setAttribute('aria-live','polite');
 const amount=(label,n,pending)=>{
  const block=el('div');
  block.append(el('small','',label),n===null&&pending?el('span','awaiting',pending):el('strong','',byn(n)));
  return block
 };
 const needsWeight=items.some(item=>item.charged&&!item.grams);
 totals.append(amount('Товары',part.goods,'Уточняются'),amount('Доставка',part.shipping,needsWeight?'После взвешивания':'Тариф уточняется'));
 const line=el('div','selection-total');
 line.append(title);
 // A missing component is not a zero. Avoid repeating a single known amount as a total.
 if(part.goods!==null&&part.shipping!==null&&items.length)
  line.append(el('strong','',(part.partial?'Учтено · ':'')+byn(part.total)));
 panel.replaceChildren(line,totals);
 totals.hidden=!items.length;
 const notes=[];
 if(part.missing&&part.goods!==null)notes.push('Учтены только известные цены.');
 if(part.unweighed&&part.shipping!==null)notes.push('Доставка рассчитана не для всех товаров.');
 if(notes.length)panel.append(el('p','dim',notes.join(' ')));
 const due=all.total-paid,details=el('details','report-account'),summary=el('summary');
 const heading=el('span','debt-label',due<0?'Аванс':due>0?'К доплате':all.partial?'Учтено':'Всё оплачено');
 const balance=el('strong',due>0?'outstanding':'',byn(Math.abs(due)));
 const value=el('span','balance-value');
 if(balance.textContent.length>11)value.classList.add('large-sum');
 value.append(balance);
 if(all.partial)value.append(el('small','','Предварительно'));
 heading.append(el('small','','За всё время'));
 summary.append(heading,value);
 const values=el('div','report-payments');
 values.append(amount('Начислено',all.total),amount('Внесено',paid));
 details.append(summary,values);
 if(all.partial)details.append(el('p','dim','Предварительный баланс учитывает только известные суммы.'));
 details.open=!!expanded;
 panel.prepend(details)
}
function reportOptions(cards,loads,initial){
 const options=[];
 if(cards.some(o=>!o.load))options.push(['free','Без груза']);
 const extra={open:'Открытые грузы',closed:'Закрытые грузы',delivered:'Доставленные грузы'};
 const state=initial.startsWith('parcel:')&&initial.slice(7);
 if(Object.hasOwn(extra,initial))options.push([initial,extra[initial]]);
 if(state&&Object.hasOwn(recipientStatuses,state))options.push([initial,'Посылка · '+recipientStatuses[state]]);
 const stages={open:'Собирается',closed:'Закрыт',delivered:'Доставлен'};
 const ordered=Object.values(loads).sort((a,b)=>Number(b.status==='open')-Number(a.status==='open')||
  (b.closed||'').localeCompare(a.closed||'')||b.id-a.id);
 for(const l of ordered)options.push([String(l.id),l.name+' · '+stages[l.status]]);
 // A load may have been emptied since the link was copied. Show an empty
 // selection instead of silently switching a specific link to another load.
 if((/^[1-9]\d{0,15}$/.test(initial)||initial==='free')&&!options.some(([k])=>k===initial))
  options.push([initial,initial==='free'?'Без груза':'Выбранный груз']);
 return options
}
function reportMatches(item,key){
 if(key==='all')return true;
 if(key==='free')return !item.load;
 if(key.startsWith('parcel:')){
  const state=['signed','completed'].includes(item.status)?'transit':item.status;
  return state===key.slice(7)
 }
 return item.load&&(String(item.load.id)===key||item.load.status===key)
}
function renderPurchases(result,initial='current',linkChanged=()=>{}){
 purchaseGallery?.clear();
 const panel=$('myBalance'),list=$('myItems'),filters=$('myFilters');
 panel.replaceChildren();list.replaceChildren();
 $('myName').textContent='Мои покупки';
 $('myRecipient').textContent=result.name;
 $('myRecipient').parentElement.hidden=!result.name;
 // Size the page by the whole report. Switching loads and searching should not move the controls.
 $('myPurchases').dataset.size=result.items.length<=1?'single':result.items.length<=2?'pair':'many';
 const loads=result.loads||{};
 const cards=result.items.map(o=>recipientItem({...o,load:loads[o.load]}));
 const totals=reportTotals(cards),picker=loadSwitcher('my',show);
 picker.fill(reportOptions(cards,loads,initial),initial);
 const empty=el('p','dim');
 purchaseGallery=null;
 function show(key){
  const {items,label}=recipientPeriod(cards,o=>o.load,key,reportMatches);
  reportBalance(panel,label||picker.title,items,totals,result.paid);
  // An empty-state node must not become the virtual gallery's scroll origin.
  empty.remove();
  if(purchaseGallery)purchaseGallery.show(items);
  else purchaseGallery=reportGallery(filters,list,items,'my-item');
  if(!items.length){
   empty.textContent=cards.length?'В этом грузе нет ваших покупок. Выберите другой груз или откройте «Все грузы».':'Покупки появятся здесь после назначения.';
   list.append(empty)
  }
  linkChanged(key)
 }
 show(picker.value);
 list.hidden=panel.hidden=false
}
function afterRefund(cost,refund,full){
 if(full)return 0;
 return cost==null?null:Math.max(0,cost-(refund||0))
}
function recipientItem(item){
 const charged=!['cancelled','returned','lost'].includes(item.status);
 const shipping=charged?measuredCharge(item.grams,item.delivery):null;
 const cost=afterRefund(item.cost,item.refund,item.fullRefund);
 const total=shipping!==null&&cost!==null?cost+shipping:null;
 return {...item,charged,shipping,cost,total,statusLabel:recipientStatuses[item.status]||'В пути'}
}
function recipientPrice(item){
 const value=item.total??item.cost,price=el('span','recipient-price'),primary=el('strong');
 if(value===null){
  primary.className='unknown';primary.textContent='Цена уточняется'
 }else{
  primary.textContent=(value/100).toFixed(2).replace('.',',');
  primary.append(el('span','byn-unit',' BYN'))
 }
 price.append(primary);
 if(item.total!==null){
  const truck=document.querySelector('.delivery-truck').cloneNode(true);
  truck.removeAttribute('aria-hidden');truck.setAttribute('role','img');truck.setAttribute('aria-label','С доставкой');
  price.append(truck)
 }
 if(item.cny!=null)price.append(el('span','recipient-yuan',currencyText(item.cny,'¥')));
 return price
}
function recipientCard(items,index,kind,mixed){
 const item=items[index];
 const {card,cover,body}=parcelCard([item],{
  kind:kind+' recipient-card',open:source=>openRecipientItem(items,index,source)
 });
 const loadName=mixed?(item.load?.name||'Без груза'):'';
 card.setAttribute('aria-label',['Открыть карточку',item.title,loadName].filter(Boolean).join(' · '));
 if(loadName)body.append(ownerLine(loadName));
 cover.append(el('span','tag '+item.status,item.statusLabel));
 const variant=[item.variant,item.qty>1||!item.variant?item.qty+' шт.':''].filter(Boolean).join(' · ');
 body.append(productCaption(item.title,variant,{titleClass:'recipient-title'}));
 const prices=productPrices(item.cny,{cost:item.cost,total:item.total,unknown:'Цена уточняется'});
 if(item.refund)body.append(el('span','recipient-note','Возвращено '+byn(item.refund)));
 if(!item.charged)body.append(el('span','recipient-note','Не входит в долг'));
 if(item.charged||item.grams){
  const weight=el('span','recipient-weight');
  if(item.grams)weight.append(el('span','weight-prefix','Фактический вес · '),grams(item.grams));
  else weight.textContent=recipientWeight(item.grams);
  body.append(weight)
 }
 body.append(prices);
 if(item.charged&&item.grams)body.append(el('span','recipient-charge',recipientDelivery(item.shipping)));
 if(kind==='my-item')body.append(el('span','recipient-more','Подробнее'));
 return card
}
let recipientViewer;
function openRecipientItem(items,index,origin){
 if(!recipientViewer)recipientViewer=createRecipientViewer();
 recipientViewer(items,index,origin)
}
function createRecipientViewer(){
 const dialog=$('reportItem'),zoom=$('reportMagnified'),photo=$('reportPicture');
 const back=$('leaveReportItem'),prev=$('reportPrev'),next=$('reportNext');
 const stack=typeof history!=='undefined'&&typeof history.pushState==='function'?history:null;
 let items,index,session,origin;
 function show(layer,restore=false){
  if(layer.open)return;
  if(!restore)stack?.pushState({recipientView:session,layer:layer.id},'');
  layer.showModal()
 }
 function dismiss(layer){
  if(stack?.state?.recipientView===session&&stack.state.layer===layer.id)stack.back();
  else layer.close()
 }
 for(const layer of [dialog,zoom])layer.oncancel=e=>{e.preventDefault();dismiss(layer)};
 if(stack)window.addEventListener('popstate',event=>{
  const target=event.state?.recipientView===session&&origin?.isConnected&&!origin.closest('[hidden],dialog:not([open])')?event.state.layer:null;
  if(zoom.open&&target!==zoom.id)zoom.close();
  if(target===dialog.id||target===zoom.id){
   show(dialog,true);
   if(target===zoom.id)show(zoom,true)
  }else if(dialog.open)dialog.close()
 });
 function draw(){
  const item=items[index];
  $('reportStep').textContent=(index+1)+' из '+items.length;
  prev.disabled=next.disabled=items.length===1;
  $('reportTitle').textContent=item.title;
  $('reportVariant').textContent=item.variant||'';
  $('reportVariant').hidden=!item.variant;
  $('reportQty').textContent=item.qty+' шт.';
  setProductLink($('reportProductLink'),item.goodsId,item.market,item.product);
  $('reportStatus').textContent=item.statusLabel;
  $('reportStatus').className='tag '+item.status;
  $('reportWeight').textContent=item.grams?grams(item.grams):'Нет данных';
  $('reportPrice').replaceChildren(recipientPrice(item));
  const parts=$('reportBreakdown');
  parts.classList.toggle('final',item.total!==null);
  if(!item.charged)parts.textContent='Не входит в долг';
  else if(item.total!==null){
   const part=(title,amount)=>{
    const text=el('span','',title+' ');text.append(el('b','',byn(amount)));return text
   };
   parts.replaceChildren(part('Товар',item.cost),el('span','','+'),part('Доставка',item.shipping))
  }else parts.textContent=!item.grams?'Цена не окончательная':item.shipping===null?'Доставка ещё не рассчитана':'Доставка '+byn(item.shipping);
  if(item.refund)parts.append(el('div','report-refund','Возвращено '+byn(item.refund)));
  const missing=()=>{photo.disabled=true;$('reportImage').replaceChildren(el('span','image-missing','Нет фото'))};
  photo.disabled=false;
  if(item.photo||item.path||item.url){
   const img=parcelImage(item,()=>{if(img.isConnected)missing()});
   img.loading='eager';img.alt=item.title;
   $('reportImage').replaceChildren(img)
  }else missing();
  dialog.scrollTop=0
 }
 dialog.onscroll=()=>dialog.classList.toggle('past-photo',dialog.scrollTop>=photo.offsetHeight-64);
 const step=delta=>{index=(index+delta+items.length)%items.length;draw()};
 prev.onclick=()=>step(-1);next.onclick=()=>step(1);
 back.onclick=()=>dismiss(dialog);
 dialog.onkeydown=e=>{
  if(e.key==='ArrowLeft'||e.key==='ArrowRight'){e.preventDefault();step(e.key==='ArrowLeft'?-1:1)}
 };
 photo.onclick=()=>{
  const item=items[index],img=el('img');
  img.alt=item.title;img.referrerPolicy='no-referrer';
  img.onerror=()=>{img.onerror=null;img.src=$('reportImage').querySelector('img').src};
  img.src=item.url||shopPhoto(item.photo||item.path);
  $('closeReportPhoto').replaceChildren(img);show(zoom)
 };
 $('closeReportPhoto').onclick=()=>dismiss(zoom);
 return (list,i,card)=>{
  items=list;index=i;origin=card;session=Date.now();
  draw();show(dialog)
 }
}
