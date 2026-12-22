const actual=orders.filter(o=>o.amount!==null);
const actualById=new Map(actual.map(o=>[o.id,o]));
const valueOfOrder=o=>info(o).currency==='BYN'&&Number.isSafeInteger(info(o).cost)?info(o).cost:null;
const totalOf=(o,r=freight(o))=>r===null||valueOfOrder(o)===null?null:valueOfOrder(o)+r;
const transactions=new Map((initialState.ledger||[]).map(r=>[r.id,r]));
const refunds=new Map();
for(const r of transactions.values())if(r.refundOf!=null)refunds.set(r.refundOf,r);
function refundBalance(payment,credit){
 const delta=payment.byn+credit.byn;
 return delta===0?'Возврат без разницы в BYN':(delta<0?'Разница −':'Разница +')+byn(Math.abs(delta))
}
const linkFor=o=>initialState.bankLinks?.[o.id];
const debitOf=o=>transactions.get(linkFor(o)?.payment);
const matchesBank=o=>!!linkFor(o)&&valueOfOrder(o)===linkFor(o).share;
// An approved change to a PDD order must never silently move a bank charge.
for(const r of transactions.values())r.items=[];
for(const o of actual)debitOf(o)?.items.push(o);
for(const r of transactions.values()){
 if(!r.items.length)continue;
 r.needsReview=r.items.reduce((sum,o)=>sum+o.amount,0)!==-r.cny||r.items.some(o=>{
  if(o.date.slice(0,10)===r.date)return false;
  const minsk=Date.parse(o.date.replace(' ','T')+'+08:00')+3*3600000;
  return !Number.isFinite(minsk)||new Date(minsk).toISOString().slice(0,10)!==r.date
 })
}
const formatDay=date=>date.split('-').reverse().join('.');
function rateFor(o){
 if(!valueOfOrder(o)||!o.amount)return '';
 const payment=matchesBank(o)&&debitOf(o);
 // All shares of a single charge have the same rate, even after rounding.
 const rate=payment?payment.byn/payment.cny:valueOfOrder(o)/o.amount;
 return rate.toFixed(4).replace('.',',')
}
function sourceName(o){
 if(!matchesBank(o))return bankCost(o)?'Вручную':'';
 if(debitOf(o)?.needsReview)return 'Проверить списание';
 return {exact:'Выписка',repeat:'Равные списания',split:'Общий платёж',previous:'Разница дат'}[linkFor(o).kind]
}
function priceRow(o){
 const cost=valueOfOrder(o),r=debitOf(o),rate=rateFor(o);
 o.price.replaceChildren(el('strong',cost===null?'unknown':'',bankCost(o)||'Нет цены в BYN'),el('b','yuan',yuan(o.amount)));
 if(cost!==null&&o.qty>1)o.price.append(el('small','',unitValue(cost,o.qty,'BYN')));
 if(o.qty>1&&o.amount)o.price.append(el('small','',unitValue(o.amount,o.qty,'CNY')));
 if(rate)o.price.append(el('small','fx','1 ¥ ≈ '+rate+' BYN'));
 o.priceToggle.textContent=sourceName(o)||(r?'Цена снята':'Указать цену');
 o.priceInfo.replaceChildren();
 if(r){
  o.priceInfo.append(el('p','','Банк · '+formatDay(r.date)),el('p','',yuan(-r.cny)+' → '+byn(-r.byn)));
  if(r.needsReview)o.priceInfo.append(el('p','pdd-caution','Сумма или дата заказа расходится с выпиской.'));
  if(linkFor(o).kind==='split')o.priceInfo.append(el('p','','Доля товара · '+byn(linkFor(o).share)));
  if(!matchesBank(o))o.priceInfo.append(el('p','','Цена изменена вручную'))
 }else if(!bankCost(o))o.priceInfo.append(el('p','','Нет подходящего списания в выписке.'));
 const shipping=freight(o),total=totalOf(o,shipping);
 o.cardPrice.textContent=cost===null?'Нет цены в BYN':byn(cost);
 o.cardPrice.classList.toggle('unknown',cost===null);
 o.cardSummary.hidden=total===null&&!refunded(o);
 o.finalPrice.hidden=shipping===null&&!refunded(o);
 o.cardTotal.textContent=total===null?'':byn(total);
 o.cardPrice.classList.toggle('large-price',cost>=100000);
 o.cardTotal.classList.toggle('large-price',total>=100000);
 o.priceNote.textContent=total===null?'':billable(o)?'С доставкой':'Вне долга';
 o.ex.replaceChildren();
 if(refunded(o)){
  const credit=r&&refunds.get(r.id);
  o.cardTotal.textContent=credit?'+'+byn(credit.byn):'—';
  o.priceNote.textContent='Возврат';
  if(credit)o.ex.append(el('strong','',o.cardTotal.textContent),el('small','',formatDay(credit.date)),
   el('small','',refundBalance(r,credit)));
  else o.ex.append(el('small','','Нет однозначного зачисления'));
  return
 }
 if(currentOrder===o)renderWeightDetails(o);
 if(shipping===null)return;
 if(total!==null)o.ex.append(el('strong','',o.cardTotal.textContent));
 else o.ex.append(el('strong','unknown','Нужна цена'));
 o.ex.append(el('b','shipping','+ '+byn(shipping)));
 if(total!==null&&o.qty>1)o.ex.append(el('small','',unitValue(total,o.qty,'BYN')))
}
const whoKey=o=>(info(o).who||'').trim();
const weightOf=o=>info(o).grams||0;
const byPerson=new Map(),delivery=new Map();
const mine=name=>byPerson.get(name)||[];
// The server also allocates the remainder for planning. No per-item price
// or balance may include it before a weight is recorded.
const freight=o=>measuredCharge(weightOf(o),delivery.get(o));
const estimatedGrams=new Map();
const unweighedParcels=group=>parcels(group.filter(o=>!weightOf(o)&&billable(o)));
function weightLabel(items){
 const estimate=items.reduce((sum,o)=>sum+(estimatedGrams.get(o)||0),0),known=weighed(items);
 return estimate?'≈ '+grams(known+estimate):known?grams(known):'Без веса'
}
function packingFor(o){
 const l=loadFor(o);
 return hasDeliveryRate(l)?l.tare*weightOf(o)/net(l):0
}
function renderWeightDetails(o){
 const box=o.weightDetails;
 box.replaceChildren();box.hidden=!weightOf(o);
 if(box.hidden)return;
 const packing=packingFor(o);
 box.append(el('div','','Вес товара'),el('b','',grams(weightOf(o))));
 if(packing)box.append(el('div','','Доля упаковки'),el('b','','≈ '+grams(packing)),
  el('div','','С упаковкой'),el('b','','≈ '+grams(weightOf(o)+packing)))
}
// The measured subtotal is rounded once. Split remaining kopecks by tracking
// number, then by unweighed order line, without rounding intermediate grams.
function distributeLoad(shipment,group,output,estimates){
 const measured=group.filter(weightOf),missing=unweighedParcels(group);
 const rest=net(shipment)-weighed(measured);
 if(rest>0&&missing.length){
  const costs=measured.length?cargoParts(shipment,measured.map(weightOf)):[];
  let remainder=shipment.charge;
  measured.forEach((o,i)=>{remainder-=costs[i];output?.set(o,costs[i])});
  const even=(amount,count,index)=>Math.floor(amount/count)+(index<amount%count?1:0);
  missing.forEach((items,i)=>{
   const share=even(remainder,missing.length,i);
   items.forEach((o,j)=>{
    estimates?.set(o,rest/missing.length/items.length);
    output?.set(o,even(share,items.length,j))
   })
  });
  return shipment.charge-remainder
 }
 // Preserve historical rounding per recipient on fully weighed loads.
 const recipients=new Map();
 for(const o of measured){
  const key=whoKey(o)||o;
  if(!recipients.has(key))recipients.set(key,[]);
  recipients.get(key).push(o)
 }
 let total=0;
 for(const items of recipients.values()){
  const costs=cargoParts(shipment,items.map(weightOf));
  if(costs)items.forEach((o,i)=>{total+=costs[i];output?.set(o,costs[i])})
 }
 return total
}
function recalculate(){
 byPerson.clear();byLoad.clear();delivery.clear();estimatedGrams.clear();
 for(const o of actual){
  const key=whoKey(o),id=membership[o.id]||0;
  if(!byPerson.has(key))byPerson.set(key,[]);
  if(!byLoad.has(id))byLoad.set(id,[]);
  byPerson.get(key).push(o);
  if(id||!refunded(o))byLoad.get(id).push(o)
 }
 for(const [id,group] of byLoad)if(hasDeliveryRate(loads[id]))distributeLoad(loads[id],group,delivery,estimatedGrams)
}
function refreshLogistics(reprice=true){
 if(reprice)recalculate();
 const active=actual.filter(activeParcel),filled=active.filter(weightOf).length;
 $('scannedCount').textContent='Взвешено '+filled+' из '+active.length;
 $('progress').value=filled;$('progress').max=active.length||1;
 $('totalGrams').textContent=grams(weighed(active))+' всего';
 for(const o of actual)if(o.recipient){
  const name=whoKey(o);
  o.recipient.set(name);showReceipt(o);
  recipientAvatar(name,o.avatar);
  o.recipient.box.querySelector('select').disabled=delivered(o);
  o.loadButton.textContent=loadFor(o)?loadName(loadFor(o)):'+ В сборный груз';
  o.loadButton.hidden=refunded(o)&&!loadFor(o);
  o.loadButton.className='order-load '+(loadFor(o)?.status||'free');
  if(document.activeElement!==o.costInput)o.costInput.value=valueOfOrder(o)!==null?(valueOfOrder(o)/100).toFixed(2).replace('.',','):'';
  if(o.updateCost&&o.costBox.isConnected)o.updateCost();
  priceRow(o)
 }
 refreshOrderPeople();update();renderPeople();renderLoads();refreshArrivalScope()
}
function refreshForm(){
 const l=loads[selectedLoad];if(!l)return;
 const money=n=>(n/100).toFixed(2).replace('.',','),local=l.localCharge??0;
 $('gross').value=l.gross??l.waybill?.gross??'';$('tare').value=l.tare??'';
 $('charge').value=configured(l)?money(l.charge-local):'';
 $('localCharge').value=configured(l)?money(local):'';
 $('deliveryTotal').textContent=byn(l.charge);
 for(const id of ['gross','tare','charge','localCharge'])$(id).readOnly=l.status==='delivered';
 $('saveShipment').hidden=l.status==='delivered';$('paramsHint').textContent=''
}
function readDeliveryForm(){
 const field=id=>String($(id).value).replace(/\s/g,'');
 const weight=id=>/^\d{1,9}$/.test(field(id))?Number(field(id)):-1;
 const money=v=>/^\d{1,7}([.,]\d{1,2})?$/.test(v)?cents(v):-1;
 const cargoCharge=money(field('charge')),localCharge=money(field('localCharge')||'0');
 const sum=cargoCharge+localCharge;
 const charge=cargoCharge<0||localCharge<0||sum>999999999?null:sum;
 return {id:selectedLoad,gross:weight('gross'),tare:field('tare')?weight('tare'):null,cargoCharge,localCharge,charge}
}
function previewDelivery(){
 const draft=readDeliveryForm(),group=members(selectedLoad);
 $('paramsHint').textContent='';
 $('deliveryTotal').textContent=byn(draft.charge);
 const valid=validShipment(draft)&&net(draft)>=weighed(group);
 renderRates(valid?draft:null,group,true)
}
$('shipment').oninput=previewDelivery;
$('shipment').onsubmit=async e=>{
 e.preventDefault();
 if(loads[selectedLoad]?.status==='delivered')return;
 const next=readDeliveryForm();
 if(next.charge===null){$('paramsHint').textContent='Укажи суммы в BYN от нуля, до двух знаков после запятой. Максимум за доставку — 9 999 999,99 BYN.';return}
 if(!validShipment(next)){$('paramsHint').textContent=next.gross<=next.tare?'Общий вес должен превышать вес упаковки.':'Проверь общий вес и вес упаковки.';return}
 if(net(next)<weighed(members(selectedLoad))){$('paramsHint').textContent='Вес груза меньше веса уже взвешенных товаров.';return}
 const {charge,...shipment}=next;
 if(await submitLoad({shipment,changes:{}},$('paramsHint')))notify((next.tare===null?'Оплата сохранена · ':'Доставка сохранена · ')+byn(charge))
};
function assignRow(o){
 o.weightDetails=el('div','meta weight-details');
 o.fields.append(o.weightDetails);
 o.loadButton=el('button','order-load');
 o.loadButton.onclick=()=>{orderView.close();loadFor(o)?showLoads(membership[o.id]):loadDialog('assign',[o])};
 o.arrival=el('small','arrival-mark');
 o.row.querySelector('.order').append(o.loadButton,o.arrival);
 const cl=el('label','','Цена, BYN'),p=el('input');
 o.changeOwner=name=>{
  if(name===whoKey(o))return;
  info(o).who=name;persist();refreshLogistics()
 };
 o.recipient=recipientPicker('Получатель · '+o.title,whoKey(o),o.changeOwner);
 o.avatar=recipientAvatar(whoKey(o));
 o.recipient.box.prepend(o.avatar);
 o.end.prepend(o.recipient.box);
 p.type='text';p.inputMode='decimal';p.autocomplete='off';p.placeholder='—';p.maxLength=14;p.setAttribute('aria-label','Цена BYN · '+o.title);
 cl.append(p);
 const priceDetails=el('details','price-edit');
 o.priceToggle=el('summary');o.priceInfo=el('div','price-info');
 priceDetails.append(o.priceToggle,o.priceInfo,cl);o.price.after(priceDetails);
 o.costInput=p;
 p.onchange=()=>{
  const text=p.value.trim(),n=cents(text);
  if(text&&(!n||n>999999999)){notify('Укажи цену BYN больше нуля с точностью до копейки');p.value=valueOfOrder(o)===null?'':(valueOfOrder(o)/100).toFixed(2).replace('.',',');return}
  if(n){Object.assign(info(o),{cost:n,currency:'BYN'});p.value=(n/100).toFixed(2).replace('.',',')}
  else if(info(o).currency==='BYN'){delete info(o).cost;delete info(o).currency}
  persist();refreshLogistics(false)
 };
 p.onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();p.blur()}}
}
function placeWeightEditor(box,form){
 const compact=compactScan?.matches;
 const input=form.querySelector('input');
 input.inputMode=compact?'none':'numeric';
 if(!compact)form.querySelector('.weight-pad')?.remove();
 box.querySelector(compact?'.scan-summary':'.scan-load').after(form)
}
compactScan?.addEventListener('change',()=>{
 for(const form of $('result').querySelectorAll('.weigh'))placeWeightEditor(form.parentElement,form)
});
// Camera recognition finishes outside a tap. Keep one keypad on the active item.
function showWeightPad(input){
 if(!compactScan?.matches||input.readOnly)return;
 const form=input.form;
 if(form.querySelector('.weight-pad'))return;
 $('result').querySelector('.weight-pad')?.remove();
 const pad=$('weightKeys').content.firstElementChild.cloneNode(true);
 form.querySelector('.query').after(pad);
 pad.onpointerdown=e=>e.preventDefault();
 pad.onclick=e=>{
  const key=e.target.closest('button');
  if(!key)return;
  const action=key.dataset.action;
  if(action==='hide'){pad.remove();input.blur();return}
  let start=input.selectionStart,end=input.selectionEnd;
  if(action==='erase'&&start===end)start=Math.max(0,start-1);
  if(!action&&start===end&&input.value.length>=input.maxLength)return;
  input.setRangeText(action?'':key.textContent,start,end,'end');
  input.focus({preventScroll:true});
  input.dispatchEvent(new Event('input',{bubbles:true}))
 };
 requestAnimationFrame(()=>{if(pad.isConnected)form.scrollIntoView({block:'nearest'})})
}
function weightEditor(o){
 const f=el('form','weigh'),lbl=el('label','','Вес позиции, г'),inpt=el('input'),line=el('div','query'),b=el('button','main'),cost=el('div','unit'),err=el('p','statusline');
 inpt.type='text';inpt.enterKeyHint='done';inpt.placeholder='Вес с весов';inpt.id='weight-'+o.id;inpt.maxLength=10;inpt.autocomplete='off';lbl.htmlFor=inpt.id;line.append(inpt,b);f.append(lbl,line,err,cost);
 inpt.onfocus=inpt.onclick=()=>showWeightPad(inpt);
 inpt.onkeydown=e=>{if(e.key==='Escape')f.querySelector('.weight-pad')?.remove()};
 err.setAttribute('role','status');
 function show(){
  f.querySelector('.weight-pad')?.remove();
  inpt.value=weightOf(o)||'';inpt.readOnly=!!weightOf(o);b.textContent=inpt.readOnly?'Изменить':'Записать вес';
  b.className=inpt.readOnly?'':'main';err.textContent='';
  o.updateCost()
 }
 o.costBox=cost;
 o.updateCost=()=>{
  cost.replaceChildren();
  cost.hidden=!weightOf(o);
  if(cost.hidden)return;
  const l=loadFor(o);
  if(configured(l)&&l.tare===null){
   cost.append(el('small','','Доставка пока не начисляется. Укажи вес упаковки в разделе «Грузы».'))
  }else if(!configured(l)){
   cost.append(el('small','',l?'Укажи параметры доставки в разделе «Грузы».':'Добавь посылку в груз для расчёта доставки.'))
  }else if(freight(o)!==null){
   cost.append(el('div','','Вес учтён · доставка '+byn(freight(o))));
   const packing=packingFor(o);
   if(packing)cost.append(el('small','','Доля упаковки ≈ '+grams(packing)+' · с упаковкой ≈ '+grams(weightOf(o)+packing)));
   cost.append(el('strong','',totalOf(o)===null?'Итого после ввода цены BYN':'С доставкой '+byn(totalOf(o))))
  }else cost.append(el('small','','Ставка '+cargoRate(l).toFixed(4).replace('.',',')+' BYN за кг'))
 }
 f.onsubmit=e=>{
  e.preventDefault();
  if(inpt.readOnly){inpt.readOnly=false;b.textContent='Сохранить';b.className='main';inpt.focus();inpt.select();err.textContent='Новое значение заменит прежний вес. Очисти поле, чтобы снять вес.';return}
  const text=inpt.value.replace(/\s/g,'');const n=Number(text);
  if(!text&&weightOf(o)){delete info(o).grams}
  else if(!/^\d{1,9}$/.test(text)||!n){err.textContent='Укажи целое число граммов больше нуля.';return}
  else {
   const l=loadFor(o);
   if(configured(l)&&weighed(members(l.id))-weightOf(o)+n>net(l)){err.textContent='Этот вес превысит вес груза. Проверь число и настройки.';return}
   info(o).grams=n;
  }
  refreshLogistics();show();return savedNotice(n?'Вес сохранён':'Вес снят')
 };
 show();return f
}
function personal(name,items,all=false){
 if(!name||!items.length)return;
 const view=$('personView');view.replaceChildren(el('h2','',personalName(name)),el('p','dim','Cargo XXL · '+(all?'Все покупки':loads[selectedLoad].name)));
 for(const o of items){
  const card=el('div','personalItem'),img=el('img'),t=el('div');
  img.width=72;img.height=72;img.loading='lazy';img.decoding='async';img.referrerPolicy='no-referrer';img.alt=o.title;img.src=o.source;
  const weight=weightOf(o),charged=billable(o),charge=freight(o);
  t.append(el('b','',o.title),el('small','',o.variant+' · ×'+o.qty),
   el('p','',yuan(o.amount)+' · '+(valueOfOrder(o)!==null?byn(valueOfOrder(o)):'Цена BYN уточняется')));
  if(charged||weight)t.append(el('p','',recipientWeight(weight)+(charged&&weight?' · '+recipientDelivery(charge):'')));
  if(!charged)t.append(el('b','',parcelLabels[parcelState(o)]+' · Без начислений'));
  else if(totalOf(o,charge)!==null)t.append(el('b','','С доставкой '+byn(totalOf(o,charge))));
  card.append(img,t);view.append(card)
 }
 const account=all?balanceFor(name):balanceFor(name,items,[]);
 const total=el('div','personTotal');
 const shipping=account.charged&&account.missingDelivery===account.charged?null:account.shipping;
 total.append(el('b','',(all?'Всего начислено':'Итого за груз')+' · '+byn(account.total)),el('small','','Товары · '+byn(account.goods)+' · Доставка · '+byn(shipping)));
 if(all)total.append(el('small','','Внесено · '+byn(account.paid)),el('b','',balanceLabel(account)));
 if(account.partial)total.append(el('small','',pendingLabel(account)));
 view.append(total);
 $('savePerson').onclick=()=>{
  const page='<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src https://img.pddpic.com; font-src data:; style-src \'unsafe-inline\'"><title>Мои покупки · Cargo XXL</title><style>body{font:16px/1.45 var(--font-ui);color:var(--ink);background:var(--paper);max-width:660px;margin:32px auto;padding:0 16px;overflow-wrap:anywhere}main{border:1px solid var(--line);border-radius:var(--radius-box);padding:clamp(14px,4vw,28px);background:var(--surface)}h2{margin:0}small,.dim{color:var(--muted)}'+PERSONAL_CSS+$('typeface').textContent+'</style><main>'+view.innerHTML+'</main></html>';
  const a=el('a');a.href=URL.createObjectURL(new Blob([page],{type:'text/html;charset=utf-8'}));a.download='CargoXXL-'+personalName(name).replace(/[^\p{L}\p{N} -]/gu,'_')+'.html';a.click();setTimeout(()=>URL.revokeObjectURL(a.href),3000)
 };
 $('personal').showModal()
}
actual.forEach(assignRow);refreshLoadFilter();recalculate();
for(const o of actual){
 if(initialState.estimatedGrams?.[o.id])estimatedGrams.set(o,initialState.estimatedGrams[o.id]);
 if(initialState.delivery[o.id]!==undefined)delivery.set(o,initialState.delivery[o.id]);
}
refreshLogistics(false);
