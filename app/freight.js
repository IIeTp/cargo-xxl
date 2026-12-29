function valueOfOrder(o){
 const {currency,cost}=info(o);
 return currency==='BYN'&&Number.isSafeInteger(cost)?cost:null
}
// Bank reconciliation and edits always use the original price. Apply the
// refund exactly once when displaying the payable price or adding delivery.
const netCost=o=>afterRefund(valueOfOrder(o),creditedTo(o),fullCredit(o));
const totalOf=(price,shipping)=>shipping===null||price===null?null:price+shipping;
const chargedTotal=(o,price=netCost(o),shipping=freight(o))=>billable(o)?totalOf(price,shipping):null;
const bankShop=r=>r.market||(r.pdd?'pdd':'');
const bankLabel=r=>bankShop(r)?marketplaceName(bankShop(r)):'';
const bankAmount=r=>r.usd!=null?currencyText(Math.abs(r.usd),'USD'):yuan(Math.abs(r.cny));
function bankEntry(row,channels){
 // Fixed columns from src/read-ledger.sql. Reserve the fields filled by
 // reconciliation and the statement before linking individual purchases.
 const channel=channels[row[3]],market=channel[0],usd=channel[1]==='USD';
 const r={id:row[0],date:row[1],posted:row[2],byn:row[5],fee:row[6],retail:!!row[7],
  pdd:market==='pdd',market:market||undefined,cny:usd?undefined:row[4],usd:usd?row[4]:undefined,
  items:null,imported:false,available:0,needsReview:false,group:''};
 if(row[8]!=null)r.refundOf=row[8];
 if(row[9]!=null)r.baseCny=row[9];
 return r
}
const transactions=new Map(),refunds=new Map();
for(const entry of initialState.ledger||[]){
 const r=initialState.bankChannels?bankEntry(entry,initialState.bankChannels):entry;
 if(!initialState.bankChannels)r.items=null;
 transactions.set(r.id,r);
 if(r.refundOf!=null)refunds.set(r.refundOf,r)
}
function refundBalance(payment,credit){
 const delta=payment.byn+credit.byn;
 return delta===0?'Возврат без разницы в BYN':(delta<0?'Разница −':'Разница +')+byn(Math.abs(delta))
}
// Bank links change only on reload. Price edits just change matchesBank.
const debitOf=o=>o.debit;
const matchesBank=o=>!!linkFor(o)&&valueOfOrder(o)===linkFor(o).share;
// BYN shares are the source of truth. CNY is only a hint for choosing a
// portion, since the bank can include a fee and item prices may be unknown.
function availableDebit(r,batch){
 if(!r.retail||r.byn>=0||(r.usd??r.cny)>=0||r.imported)return null;
 const others=batch?r.items.filter(o=>o.manual.batch!==batch):r.items;
 // A debit with no other purchases has its full balance, including
 // when the only assigned batch is being edited.
 if(!others.length)return {r,left:-r.byn,cny:r.cny==null?null:-r.cny,others};
 const left=-r.byn-others.reduce((sum,o)=>sum+linkFor(o).share,0);
 const cny=r.cny!=null&&others.every(o=>o.amount>0)?-r.cny-others.reduce((sum,o)=>sum+o.amount,0):null;
 return left>0?{r,left,cny,others}:null
}
const withPaymentFee=cny=>Math.floor((cny*103+50)/100);
function paymentFeeLabel(r){
 if(!r?.baseCny)return '';
 return 'Возможная комиссия 3% · '+yuan(-r.cny-r.baseCny)
}
// Most payments cover one purchase. Start with a single slot and grow
// the list only when a second purchase links to the same payment.
function linkPurchase(payment,o){
 if(payment.items)payment.items.push(o);
 else payment.items=[o]
}
// An approved change to a PDD order must never silently move a bank charge.
for(const o of orders){
 for(const part of creditParts(o)){
  const credit=transactions.get(part.credit);
  if(!credit)continue;
  linkPurchase(credit,o);
  (credit.shares??=new Map()).set(o.id,part)
 }
 const link=linkFor(o);
 if(!link)continue;
 const r=o.debit=transactions.get(link.payment);
 if(!r)continue;
 // A cancelled import may be hidden but its original payment is still linked.
 if(!o.manual)r.imported=true;
 if(!cancelledImport(o))linkPurchase(r,o)
}
function paymentDayChanged(o,r){
 if(o.date.slice(0,10)===r.date)return false;
 const minsk=Date.parse(o.date.replace(' ','T')+'+08:00')+3*3600000;
 return !Number.isFinite(minsk)||new Date(minsk).toISOString().slice(0,10)!==r.date
}
for(const r of transactions.values()){
 r.items??=[];
 if(r.byn>0){
  r.allocated=r.refundOf!=null?r.byn:r.items.reduce((sum,o)=>sum+r.shares.get(o.id).share,0);
  r.free=r.byn-r.allocated;
  continue
 }
 r.available=availableDebit(r)?.left||0;
 if(!r.items.length)continue;
 const single=r.items.length===1?r.items[0]:null;
 if(single?single.manual:r.items.every(o=>o.manual)){
  r.partial=r.available>0;
  continue
 }
 let different;
 if(r.usd!=null)different=single?single.market!=='1688':r.items.some(o=>o.market!=='1688');
 else{
  const amount=single?single.amount:r.items.reduce((sum,o)=>sum+o.amount,0);
  different=amount!==(r.baseCny??-r.cny)
 }
 r.needsReview=different||(single?paymentDayChanged(single,r):r.items.some(o=>paymentDayChanged(o,r)))
}
const formatDay=date=>date.split('-').reverse().join('.');
function rateFor(o){
 if(!valueOfOrder(o)||!o.amount)return '';
 const payment=matchesBank(o)&&debitOf(o);
 // All shares of a single charge have the same rate, even after rounding.
 const rate=payment?.cny?payment.byn/payment.cny:valueOfOrder(o)/o.amount;
 return rate.toFixed(4).replace('.',',')
}
function sourceName(o){
 if(!matchesBank(o))return bankCost(o)?'Вручную':'';
 if(o.manual)return debitOf(o).items.length>1||debitOf(o).partial?'Доля платежа':'Из выписки';
 if(debitOf(o)?.needsReview)return 'Проверить списание';
 if(debitOf(o)?.usd!=null)return '1688 · по дате';
 return {exact:'Выписка',repeat:'Равные списания',split:'Общий платёж',previous:'Разница дат'}[linkFor(o).kind]
}
function priceRow(o){
 const r=debitOf(o),shipping=freight(o),price=netCost(o),total=totalOf(price,shipping);
 const credit=r&&refunds.get(r.id);
 const refund=refunded(o)?(credit?'+'+byn(credit.byn):creditedTo(o)?'+'+byn(creditedTo(o)):'—'):'';
 updateProductPrices(o.ui.prices,{cost:price,total,charged:billable(o),refund});
 if(!o.ui.fields)return;
 const cost=valueOfOrder(o),rate=rateFor(o);
 o.ui.price.replaceChildren(el('strong',cost===null?'unknown':'',bankCost(o)||'Нет цены в BYN'),el('b','yuan',yuan(o.amount)));
 o.ui.priceToggle.textContent=matchesBank(o)?(r?.needsReview?'Проверить списание':'Списано за товар'):cost!==null?'Цена вручную':'Указать цену';
 o.ui.priceRate.textContent=rate?'Курс 1 ¥ ≈ '+rate+' BYN':r?'Цена снята':'Ввести сумму в BYN';
 o.ui.priceInfo.replaceChildren();
 if(cost!==null&&o.qty>1)o.ui.priceInfo.append(el('small','',unitValue(cost,o.qty,'BYN')));
 if(o.qty>1&&o.amount)o.ui.priceInfo.append(el('small','',unitValue(o.amount,o.qty,'CNY')));
 if(r){
  o.ui.priceInfo.append(el('p','',(sourceName(o)||'Банк')+' · '+formatDay(r.date)),el('p','',bankAmount(r)+' → '+byn(-r.byn)));
  if(r.baseCny)o.ui.priceInfo.append(el('p','',paymentFeeLabel(r)+(r.items.length>1?' за весь платёж':'')));
  if(r.needsReview)o.ui.priceInfo.append(el('p','pdd-caution','Сумма или дата заказа расходится с выпиской.'));
  if(linkFor(o).kind==='split')o.ui.priceInfo.append(el('p','','Доля товара · '+byn(linkFor(o).share)));
  if(o.manual)o.ui.priceInfo.append(el('p','',r.partial?'Осталось распределить '+byn(r.available):'Изменить платёж можно в редакторе посылки.'));
  if(!matchesBank(o))o.ui.priceInfo.append(el('p','','Цена изменена вручную'))
 }else if(!bankCost(o))o.ui.priceInfo.append(el('p','','Нет подходящего списания в выписке.'));
 if(currentOrder===o)detailPrice(o);
 o.ui.finalPrice.hidden=shipping===null&&!refunded(o);
 o.ui.ex.replaceChildren();
 if(refunded(o)){
  if(credit)o.ui.ex.append(el('strong','',refund),el('small','',formatDay(credit.date)),
   el('small','',refundBalance(r,credit)));
  else if(creditedTo(o))o.ui.ex.append(el('strong','',refund));
  else o.ui.ex.append(el('small','','Нет однозначного зачисления'));
  return
 }
 if(currentOrder===o)renderWeightDetails(o);
 if(shipping===null)return;
 if(total!==null)o.ui.ex.append(el('strong','',byn(total)));
 else o.ui.ex.append(el('strong','unknown','Нужна цена'));
 o.ui.ex.append(el('b','shipping','+ '+byn(shipping)));
 if(total!==null&&o.qty>1)o.ui.ex.append(el('small','',unitValue(total,o.qty,'BYN')))
}
const whoKey=o=>(info(o).who||'').trim();
const weightOf=o=>info(o).grams||0;
const byPerson=new Map();
const mine=name=>byPerson.get(name)||[];
// The server also allocates the remainder for planning. No per-item price
// or balance may include it before a weight is recorded.
const freight=(o,weight=weightOf(o))=>measuredCharge(weight,o.delivery);
const unweighedParcels=group=>parcels(group.filter(o=>!weightOf(o)&&billable(o)));
function weightLabel(items){
 const known=weighed(items);
 if(!known)return 'Без веса';
 return items.every(weightOf)?grams(known):'Взвешено '+grams(known)
}
function packingFor(o){
 const l=loadFor(o);
 return hasDeliveryRate(l)?l.tare*weightOf(o)/net(l):0
}
function renderWeightDetails(o){
 const box=o.ui.weightDetails;
 box.replaceChildren();box.hidden=!weightOf(o);
 if(box.hidden)return;
 const packing=packingFor(o);
 box.append(el('div','','Вес товара'),el('b','',grams(weightOf(o))));
 if(packing)box.append(el('div','','Доля упаковки'),el('b','','≈ '+grams(packing)),
  el('div','','С упаковкой'),el('b','','≈ '+grams(weightOf(o)+packing)))
}
// The measured subtotal is rounded once. Split remaining kopecks by tracking
// number, then by unweighed order line, without rounding intermediate grams.
function distributeLoad(shipment,group,assign){
 const measured=group.filter(weightOf),missing=unweighedParcels(group);
 const rest=net(shipment)-weighed(measured);
 if(rest>0&&missing.length){
  const costs=measured.length?cargoParts(shipment,measured.map(weightOf)):[];
  let remainder=shipment.charge;
  measured.forEach((o,i)=>{remainder-=costs[i];assign?.(o,costs[i])});
  const even=(amount,count,index)=>Math.floor(amount/count)+(index<amount%count?1:0);
  missing.forEach((items,i)=>{
   const share=even(remainder,missing.length,i);
   items.forEach((o,j)=>{
    assign?.(o,even(share,items.length,j))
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
  if(costs)items.forEach((o,i)=>{total+=costs[i];assign?.(o,costs[i])})
 }
 return total
}
function recalculate(confirmed){
 byPerson.clear();byLoad.clear();
 for(const o of actual){
  const key=whoKey(o),id=loadFor(o)?.id||0;
  o.delivery=id?confirmed?.[o.id]:undefined;
  if(!byPerson.has(key))byPerson.set(key,[]);
  if(!byLoad.has(id))byLoad.set(id,[]);
  byPerson.get(key).push(o);
  if(id||!refunded(o))byLoad.get(id).push(o)
 }
 for(const [id,group] of byLoad){
  if(!id)continue;
  // Snapshots already include the server's allocation. Recompute locally
  // for pending changes or a load missing a measured charge, retaining
  // any confirmed values (including zero).
  if(hasDeliveryRate(loads[id])&&(!confirmed||group.some(o=>o.delivery===undefined&&weightOf(o))))
   distributeLoad(loads[id],group,(o,cents)=>{if(o.delivery===undefined)o.delivery=cents});
 }
}
function refreshProgress(current){
 let active=0,filled=0,total=0;
 for(const o of actual)if(activeParcel(o)){
  current?.push(o);
  active++;
  const weight=weightOf(o);
  if(weight){filled++;total+=weight}
 }
 $('scannedCount').textContent='Взвешено '+filled+' из '+active;
 $('progress').value=filled;$('progress').max=active||1;
 $('totalGrams').textContent=grams(total)+' всего'
}
function refreshLogistics(reprice=true,existing=actual){
 // Load membership and manual parcel statuses can change the receiving queue.
 arrivalOverview=null;
 invalidateStatement();
 if(reprice)recalculate();
 // Progress visits active purchases in their original order. Only
 // share this pass with the current view of the same refresh.
 const current=scope==='current'&&orderedItems===orders?[]:null;
 refreshProgress(current);
 refreshCards(existing);
 refreshOrderPeople();update(current);renderPeople();refreshLoads();renderArrivals()
}
function refreshWeight(o){
 // Membership and order filters do not depend on grams. Rounding can
 // move a kopeck to a different recipient in the same load.
 const load=loadFor(o),items=load?members(load.id):[o],repriced=new Set([whoKey(o)]);
 if(hasDeliveryRate(load)){
  const next=new Map();
  distributeLoad(load,items,(item,cents)=>next.set(item,cents));
  for(const item of items){
   const cents=next.get(item);
   if(cents===item.delivery)continue;
   if(weightOf(item))repriced.add(whoKey(item));
   item.delivery=cents
  }
 }
 refreshProgress();refreshCards(items);updateOrderTotals();
 if(!$('orderBatch').hidden)updateOrderSelection();
 renderPeople({repriced});
 if(load&&(!selectedLoad||selectedLoad===load.id))refreshLoads();
 renderArrivals()
}
function refreshCards(items){
 for(const o of items){
  if(o.ui)refreshOrderCard(o);
  if(o.updateCost&&o.costBox.isConnected)o.updateCost()
 }
}
function refreshPrices(items){
 invalidateStatement();
 // Prices change totals and the missing-price filter. They leave weights,
 // receipts, shipment membership and the recipient list intact.
 refreshCards(items);updateOrderPrices();renderPeople({repriced:new Set(items.map(whoKey))});
 if(loads[selectedLoad]&&$('contentsStatus').value==='missingOnly')refreshLoads()
}
function refreshOrderCard(o){
  setOrderRecipient(o.ui.recipient,o);showReceipt(o);
  priceRow(o);
  if(!o.ui.fields)return;
  o.ui.loadButton.textContent=loadFor(o)?loadName(loadFor(o)):'+ В сборный груз';
  o.ui.loadButton.hidden=refunded(o)&&!loadFor(o);
  o.ui.loadButton.className='order-load '+(loadFor(o)?.status||'free');
  if(document.activeElement!==o.ui.costInput)o.ui.costInput.value=valueOfOrder(o)!==null?(valueOfOrder(o)/100).toFixed(2).replace('.',','):'';
}
function refreshForm(){
 const l=loads[selectedLoad];if(!l)return;
 const {cargo,local}=deliveryCharges(l);
 const money=n=>n==null?'':(n/100).toFixed(2).replace('.',',');
 $('gross').value=l.gross??l.waybill?.gross??'';$('tare').value=l.tare??'';
 $('charge').value=money(cargo);
 $('localCharge').value=money(local);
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
 if(await submitLoad({shipment,changes:{}},$('paramsHint'))){
  if(deliveryDialog.open)deliveryDialog.close();
  notify((next.tare===null?'Оплата сохранена · ':'Доставка сохранена · ')+byn(charge))
 }
};
function assignRow(o){
 o.ui.weightDetails=el('div','meta weight-details');
 o.ui.loadButton=el('button','order-load');
 o.ui.loadButton.onclick=()=>closePanel(orderView,()=>loadFor(o)?showLoads(loadFor(o).id):loadDialog('assign',[o]));
 o.ui.arrival=el('small','arrival-mark');
 o.ui.meta.append(o.ui.loadButton,o.ui.arrival);
 const cl=el('label','','Цена, BYN'),p=el('input');
 p.type='text';p.inputMode='decimal';p.autocomplete='off';p.placeholder='—';p.maxLength=14;p.setAttribute('aria-label','Цена BYN · '+o.title);
 cl.append(p);
 const priceDetails=el('details','price-edit');
 const summary=el('summary'),label=el('span','payment-label');
 o.ui.priceToggle=el('b');o.ui.priceRate=el('small');o.ui.priceInfo=el('div','price-info');
 label.append(o.ui.priceToggle,o.ui.priceRate);
 summary.append(label,o.ui.price);
 priceDetails.append(summary,o.ui.priceInfo,cl,o.ui.weightDetails);
 if(!refunded(o))priceDetails.append(o.ui.finalPrice);
 o.ui.fields.querySelector('.cost').append(priceDetails);
 o.ui.costInput=p;
 if(o.manual&&linkFor(o))cl.hidden=p.readOnly=true;
 p.onchange=()=>{
  const text=p.value.trim(),n=cents(text);
  if(text&&(!n||n>999999999)){notify('Укажи цену BYN больше нуля с точностью до копейки');p.value=valueOfOrder(o)===null?'':(valueOfOrder(o)/100).toFixed(2).replace('.',',');return}
  if(n){Object.assign(editInfo(o),{cost:n,currency:'BYN'});p.value=(n/100).toFixed(2).replace('.',',')}
  else if(info(o).currency==='BYN'){const row=editInfo(o);delete row.cost;delete row.currency}
  persist();refreshPrices([o])
 };
 p.onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();p.blur()}}
}
function weightEditor(o){
 const f=el('form','weigh'),lbl=el('label','','Вес позиции, г'),inpt=el('input'),line=el('div','query'),b=el('button','main'),cost=el('div','unit'),err=el('p','statusline');
 // Keep text input for selection and the existing gram validation, including clearing a measurement.
 f.noValidate=true;
 inpt.type='text';inpt.inputMode='numeric';inpt.pattern='[0-9]*';inpt.enterKeyHint='done';
 inpt.autocomplete='off';inpt.spellcheck=false;inpt.maxLength=10;
 inpt.placeholder='Введите вес';inpt.id='weight-'+o.id;lbl.htmlFor=inpt.id;
 line.append(inpt,b);f.append(lbl,line,err,cost);
 err.setAttribute('role','status');
 function show(){
  inpt.value=weightOf(o)||'';inpt.readOnly=!!weightOf(o);b.textContent=inpt.readOnly?'Изменить':'Записать вес';
  b.className=inpt.readOnly?'':'main';err.textContent='';
  o.updateCost()
 }
 o.costBox=cost;
 o.updateCost=()=>{
  cost.replaceChildren();
  cost.hidden=!weightOf(o);
  if(cost.hidden)return;
  const l=loadFor(o),shipping=freight(o);
  if(configured(l)&&l.tare===null){
   cost.append(el('small','','Доставка пока не начисляется. Укажи вес упаковки в разделе «Грузы».'))
  }else if(!configured(l)){
   cost.append(el('small','',l?'Укажи параметры доставки в разделе «Грузы».':'Добавь посылку в груз для расчёта доставки.'))
  }else if(shipping!==null){
   cost.append(el('div','','Вес учтён · доставка '+byn(shipping)));
   const packing=packingFor(o);
   if(packing)cost.append(el('small','','Доля упаковки ≈ '+grams(packing)+' · с упаковкой ≈ '+grams(weightOf(o)+packing)));
   const total=totalOf(netCost(o),shipping);
   cost.append(el('strong','',total===null?'Итого после ввода цены BYN':'С доставкой '+byn(total)))
  }else cost.append(el('small','','Ставка '+cargoRate(l).toFixed(4).replace('.',',')+' BYN за кг'))
 }
 f.onsubmit=e=>{
  e.preventDefault();
  if(inpt.readOnly){inpt.readOnly=false;b.textContent='Сохранить';b.className='main';focusWeight(inpt);inpt.select();err.textContent='Новое значение заменит прежний вес. Очисти поле, чтобы снять вес.';return}
  const text=inpt.value.replace(/\s/g,'');const n=Number(text),previous=weightOf(o);
  if(!text&&weightOf(o)){delete editInfo(o).grams}
  else if(!/^\d{1,9}$/.test(text)||!n){err.textContent='Укажи целое число граммов больше нуля.';return}
  else {
   const l=loadFor(o);
   if(configured(l)&&weighed(members(l.id))-weightOf(o)+n>net(l)){err.textContent='Этот вес превысит вес груза. Проверь число и настройки.';return}
   editInfo(o).grams=n;
  }
  refreshWeight(o);show();
  const savedWeight=savedNotice(n?'Вес сохранён':'Вес снят');
  if(!sheet.open)return savedWeight;
  const session=epoch;
  sheet.setAttribute('aria-busy','true');
  $('skipWeight').disabled=true;
  $('weightBody').inert=true;
  $('weightTitle').textContent='Сохраняю вес…';
  return savedWeight.then(ok=>{
   if(!ok&&weightOf(o)===(n||0)){
    if(previous)info(o).grams=previous;else delete info(o).grams;
    refreshWeight(o)
   }
   if(session!==epoch)return;
   sheet.removeAttribute('aria-busy');$('skipWeight').disabled=false;
   $('weightBody').inert=false;
   if(!sheet.open||!f.isConnected)return;
   $('weightTitle').textContent='Взвешивание';
   if(!ok){
    err.textContent=$('saveMessage').textContent;
    inpt.readOnly=false;b.textContent='Повторить';b.className='main';
    $('skipWeight').textContent='Закрыть';
    return
   }
   if(!n){focusWeight(inpt);return}
   const next=sheet.querySelector('.weigh input:not([readonly])');
   if(next){focusWeight(next);next.form.scrollIntoView({block:'nearest'});return}
   scanFeedback('new','Вес сохранён',o.tracking,grams(weighed(matches(o.tracking)))+' · Покажи следующую посылку');
   resumeCamera()
  })
 };
 show();return f
}
let personGallery;
$('personal').onclose=()=>{
 if($('personal').open)return;
 personGallery?.clear();personGallery=null;
 $('savePerson').onclick=null
};
function personal(name,items,all=false,period=''){
 personGallery?.clear();
 if(!name||!items.length)return;
 const view=$('personView'),gallery=el('div','parcel-grid product-gallery');view.replaceChildren(el('h2','',personalName(name)),el('p','dim','Cargo XXL · '+(all?'Все покупки':period||loads[selectedLoad].name)));
 const cards=items.map(o=>recipientItem({
  title:o.title,variant:o.variant,qty:o.qty,cny:o.amount,cost:valueOfOrder(o),refund:creditedTo(o),fullRefund:fullCredit(o),
  status:parcelState(o)==='archived'?'delivered':parcelState(o),
  grams:weightOf(o),delivery:freight(o),photo:o.path,goodsId:o.goodsId,market:o.market,product:o.product
 }));
 const tools=el('div');tools.id='personalFilters';
 view.append(tools,gallery);
 personGallery=reportGallery(tools,gallery,cards,'personalItem');
 const account=all?balanceFor(name):balanceFor(name,items,[]);
 const total=el('div','personTotal');
 const shipping=account.charged&&account.missingDelivery===account.charged?null:account.shipping;
 total.append(el('b','',(all?'Всего начислено':'Итого за груз')+' · '+byn(account.total)),el('small','','Товары · '+byn(account.goods)+' · Доставка · '+byn(shipping)));
 if(all)total.append(el('small','','Внесено · '+byn(account.paid)),el('b','',balanceLabel(account)));
 if(account.partial)total.append(el('small','',pendingLabel(account)));
 view.append(total);
 $('savePerson').onclick=()=>{
  // Standalone downloads contain static product details and no live controls.
  const snapshot=view.cloneNode(true),flat=snapshot.querySelector('.parcel-grid');
  snapshot.querySelector('.list-filters').remove();
  flat.replaceChildren();flat.classList.remove('windowed');
  for(const o of items){
   const card=el('article','personalItem parcel-card'),t=parcelText(o.title,orderCaption(o));
   const weight=weightOf(o),charged=billable(o),charge=freight(o),price=netCost(o),total=totalOf(price,charge);
   t.append(el('p','',yuan(o.amount)+' · '+(price!==null?byn(price):'Цена BYN уточняется')));
   if(creditedTo(o))t.append(el('small','','Возврат · '+byn(creditedTo(o))));
   if(charged||weight)t.append(el('p','',recipientWeight(weight)+(charged&&weight?' · '+recipientDelivery(charge):'')));
   if(!charged)t.append(el('b','',parcelLabels[parcelState(o)]+' · Без начислений'));
   else if(total!==null)t.append(el('b','','С доставкой '+byn(total)));
   const product=el('a','','Товар на Pinduoduo ↗');
   if(setProductLink(product,o.goodsId,o.market,o.product)){
    product.target='_blank';product.rel='noopener noreferrer';t.append(product)
   }
   card.append(parcelCover(o),t);flat.append(card)
  }
  const page='<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src https:; font-src data:; style-src \'unsafe-inline\'"><title>Мои покупки · Cargo XXL</title><style>body{font:16px/1.45 var(--font-ui);color:var(--ink);background:var(--paper);margin:32px auto;padding:0 16px;overflow-wrap:anywhere}main{border:1px solid var(--line);border-radius:var(--radius-box);padding:clamp(14px,4vw,28px);background:var(--surface)}h2{margin:0}small,.dim{color:var(--muted)}'+PERSONAL_CSS+$('typeface').textContent+'</style><main>'+snapshot.innerHTML+'</main></html>';
  const a=el('a');a.href=URL.createObjectURL(new Blob([page],{type:'text/html;charset=utf-8'}));a.download='CargoXXL-'+personalName(name).replace(/[^\p{L}\p{N} -]/gu,'_')+'.html';a.click();setTimeout(()=>URL.revokeObjectURL(a.href),3000)
 };
 $('personal').showModal()
}
refreshLoadFilter();recalculate(initialState.delivery);
// The first update mounts the cards. No editors need refreshing yet.
refreshLogistics(false,[]);
