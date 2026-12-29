const pdfTabs={Match:'Сопоставлены',Other:'Без пары',Refund:'Возвраты',Credit:'Зачисления',All:'Все'};
const pdfDays=new Map();
function pdfDate(day){
 if(!pdfDays.has(day))pdfDays.set(day,formatDay(day));
 return pdfDays.get(day)
}
const ledgerSum=list=>list.reduce((s,r)=>s+r.byn,0);
const ledger=[...transactions.values()];
for(const r of ledger)r.group=r.allocated?'Refund':r.byn>0?'Credit':r.items.length&&!r.partial?'Match':'Other';
const hasRefunds=ledger.some(r=>r.group==='Refund');
$('filterRefund').hidden=!hasRefunds;
$('filterCredit').hidden=hasRefunds&&!ledger.some(r=>r.free>0);
let pdfFilter=ledger.some(r=>r.group==='Match')?'Match':'All';
if(typeof location!=='undefined'){
 if(hasRefunds&&location.hash==='#statement-refunds')pdfFilter='Refund';
 if(!$('filterCredit').hidden&&location.hash==='#statement-credits')pdfFilter='Credit'
}
function showManualPayment(){
 $('statement').hidden=true;$('manualBank').hidden=false;
 $('returnStatement').hidden=!ledger.length
}
function showStatement(){
 $('manualBank').hidden=true;$('statement').hidden=false;
 refreshStatement()
}
function drawStatementSummary(){
 let first=ledger[0].date,last=first,spent=0,credited=0,debits=0,credits=0;
 for(const r of ledger){
  if(r.date<first)first=r.date;
  if(r.date>last)last=r.date;
  if(r.byn<0){spent-=r.byn;debits++}
  else if(r.byn>0){credited+=r.byn;credits++}
 }
 // The statement dates have no time zone. Keep the calendar day in every locale.
 const period=new Intl.DateTimeFormat('ru-RU',{year:'numeric',month:'long',day:'numeric',timeZone:'UTC'});
 $('pdfPeriod').textContent=period.formatRange(new Date(first),new Date(last)).replace(/\s+г\.$/,'');
 const stats=$('statementStats');stats.replaceChildren();
 function metric(label,total){
  const block=el('div');
  block.append(el('small','',label),el('strong','',byn(total)));
  stats.append(block)
 }
 metric('Списания · '+debits,spent);
 metric('Зачисления · '+credits,credited);
 $('netSpent').textContent=byn(spent-credited)
}
const paymentLabels={exact:'Сумма и дата',repeat:'Равные списания',split:'Доля платежа',previous:'Дата по Минску'};
const refundedPayment=r=>r.refundOf==null?undefined:transactions.get(r.refundOf);
const ledgerItems=r=>refundedPayment(r)?.items||r.items;
let visiblePurchases=[];
function ledgerDay(r){
 const day=el('span','ledger-day',pdfDate(r.date));
 day.append(el('small','','По счёту '+pdfDate(r.posted)));
 return day
}
function ledgerAmounts(belarusian,foreign,usd=false){
 const amounts=el('span','ledger-amount');
 amounts.append(el('b','',(belarusian>0?'+':'−')+byn(Math.abs(belarusian))));
 if(Number.isSafeInteger(foreign))amounts.append(el('small','ledger-cny',(foreign>0?'+':foreign<0?'−':'')+
  currencyText(Math.abs(foreign),usd?'USD':'¥')));
 return amounts
}
function ledgerParcel(o){
 const parcel=el('span','ledger-parcel'),load=loadFor(o);
 const state=parcelState(o);
 parcel.append(el('span','tag '+state,parcelLabel(state)));
 if(o.tracking)parcel.append(el('small','ledger-track',[o.carrier||'Трек',o.tracking].join(' ')));
 if(load)parcel.append(el('small','','Груз '+load.name));
 return parcel
}
function ledgerItem(r,o){
 const product=el('span','ledger-product'),day=ledgerDay(r);
 const original=refundedPayment(r),credit=refunds.get(r.id);
 const link=linkFor(o),split=link?.kind==='split',part=r.shares?.get(o.id);
 const {card:button,cover:photo,body}=parcelCard([o],{
  kind:'ledger-item ledger-row'+(r.byn>0?' credit':''),open:()=>showOrder(o,visiblePurchases),
  onMissing:()=>photo.querySelector('img')?.replaceWith(el('span','image-missing ledger-placeholder','Нет фото'))
 });
 const caption=productCaption(o.title,galleryCaption(o));
 product.append(el('small','ledger-number','№\u00a0'+shopReference(o)));
 if(whoKey(o))product.append(ownerLine(whoKey(o)));
 let parcel;
 if(part){
  parcel=ledgerParcel(o);
  day.append(el('span','ledger-match',part.full?'Полный возврат':'Частичный возврат'));
  if(link)product.append(el('small','','Списано за товар '+byn(link.share)))
 }else if(original||credit){
  const debit=original||r,refund=credit||r;
  parcel=el('span','ledger-counterpart');
  parcel.append(el('small','',original?'Списано '+pdfDate(debit.date):'Возвращено '+pdfDate(refund.date)),
   el('small','',original?byn(-debit.byn)+' · '+yuan(-debit.cny):'+'+byn(refund.byn)+' · +'+yuan(refund.cny)),
   el('small','ledger-difference',refundBalance(debit,refund)));
  day.append(el('span','tag returned',original?'Возврат':'Возвращено'));
  if(ledgerItems(r).length>1)day.append(el('span','ledger-match','Возврат'));
  if(o.tracking)product.append(el('small','','Трек '+o.tracking))
 }else{
  parcel=ledgerParcel(o);
  day.append(el('span','ledger-match',o.manual||r.usd!=null?sourceName(o):r.baseCny&&link.kind==='exact'?'С учётом 3%':paymentLabels[link.kind]));
  if(creditedTo(o))product.append(el('small','ledger-match','Возвращено +'+byn(creditedTo(o))));
  else if(refunded(o))product.append(el('small','pdd-caution','Зачисление не сопоставлено'))
 }
 if(!original&&!part){
  if(r.baseCny)product.append(el('small','',paymentFeeLabel(r)+(split?' за весь платёж':'')));
  if(r.needsReview)product.append(el('small','pdd-caution','Проверь сумму и дату после обновления заказа.'));
  if(!matchesBank(o))product.append(el('small','pdd-caution',valueOfOrder(o)===null?'Нет цены в BYN':'Вручную указано '+byn(valueOfOrder(o))))
 }
 const amount=part?ledgerAmounts(part.share):split?ledgerAmounts(-link.share,r.needsReview||o.amount==null?null:-o.amount):ledgerAmounts(r.byn,r.usd??r.cny,r.usd!=null);
 const badge=parcel.querySelector('.tag')||day.querySelector('.tag');
 if(badge)photo.append(badge);
 const foot=el('span','item-foot');
 foot.append(day);body.append(caption,chinaLine(o),amount,product,parcel,foot);
 return button
}
function paymentBand({r,items},index,end){
 const count=items.length,span=end-index;
 const band=el('div','ledger-batch');
 const label=r.byn>0?'Общий возврат':'Общий платёж';
 const local=byn(r.shares?r.allocated:Math.abs(r.byn)),foreign=r.shares&&r.free?'':bankAmount(r);
 const number='№'+r.id;
 band.setAttribute('aria-label',[label+' '+number,local,foreign].join(' · '));
 band.append(el('span','band-label',span===count?label:number));
 if(end===count){
  const total=el('span','ledger-total');
  total.append(el('span','',local));
  if(foreign)total.append(el('span','ledger-dot',' · '),el('span','',foreign));
  band.append(total)
 }else band.append(el('span','',(span===1?end:index+1+'–'+end)+' из '+count));
 return band
}
function statementRow({r},item){
 if(item)return ledgerItem(r,item);
 const row=el('div','ledger-row ledger-unlinked'+(r.byn>0?' credit':''));
 const details=el('div');
 const reason=r.partial?'Распределено '+byn(-r.byn-r.available)+' · осталось '+byn(r.available):
  r.byn>0?(r.allocated?'Распределено '+byn(r.allocated)+' · Свободно '+byn(r.free):'Можно распределить между покупками') :!bankShop(r)?'Магазин не определён':
  !r.retail||r.fee?'Проверь вид операции и комиссию':r.usd!=null?'Для сверки нужны один заказ 1688 и одно списание на дату покупки по Китаю или Минску.':
  'Нет однозначной пары или цена уже введена вручную';
 details.append(el('strong','',r.partial?'Часть платежа без пары':r.shares?'Возврат от магазина':r.byn>0?'Зачисление':bankShop(r)?'Покупка '+bankLabel(r):'Списание'),el('small','',reason));
 if(r.byn>0){
  const edit=el('button','link',!r.shares?'Связать с покупками':r.free?'Распределить остаток':'Изменить распределение');
  edit.setAttribute('aria-haspopup','dialog');
  edit.onclick=()=>openRefund(r);
  details.append(edit)
 }
 if(r.fee)details.append(el('small','','Комиссия '+byn(r.fee)));
 if(r.group==='Other'&&!r.partial&&r.retail&&bankShop(r)&&!r.fee&&r.available){
  const manual=el('button','link','Сопоставить вручную');
  manual.onclick=()=>{
   startPayment(-r.byn,r);
   drawChoices();
   if(pageOffset())pageScroller().scrollTo(0,0);
   $('paymentSource').focus?.({preventScroll:true})
  };
  details.append(manual)
 }
 if(r.available){
  const add=el('button','link','Новая посылка');
  add.onclick=()=>openManual({debit:r});
  details.append(add)
 }
 details.append(bankRemoveButton(r));
 row.append(ledgerDay(r),details,ledgerAmounts(r.byn,r.usd??r.cny,r.usd!=null));
 return row
}
// Keep cards and their index across tab changes. Recipients, text, loads,
// parcel state and price adjustments can change behind another tab.
function invalidateStatement(){
 statementEntries=[];visiblePayments=null
}
const ledgerGallery=createGroupedGallery($('statementRows'),statementRow,paymentBand);
function statementSearch({r,items}){
 const values=[bankLabel(r),r.date,r.posted,pdfDate(r.date),pdfDate(r.posted),byn(Math.abs(r.byn)),bankAmount(r)];
 if(r.partial)values.push(byn(r.available),'остаток');
 if(r.free>0)values.push(byn(r.free),'остаток');
 if(r.shares)values.push('возврат',byn(r.allocated),...[...r.shares.values()].map(part=>byn(part.share)));
 if(r.baseCny)values.push(yuan(r.baseCny),paymentFeeLabel(r));
 for(const o of items){
  values.push(orderSearchText(o),whoKey(o),o.carrier,loadFor(o)?.name,parcelLabel(parcelState(o)),chinaStatus(o,true),orderCaption(o));
  const link=linkFor(o);
  if(link?.kind==='split')values.push(byn(link.share),yuan(o.amount));
  values.push(paymentLabels[link?.kind])
 }
 const other=refundedPayment(r)||refunds.get(r.id);
 if(other)values.push(pdfDate(other.date),byn(Math.abs(other.byn)),bankAmount(other));
 return values.join(' ').toLowerCase()
}
prepareSearch($('ledgerSearch'),()=>statementEntries,statementSearch);
const ledgerFilters=listFilters('ledger',filterStatement,{
 fields:[personField,chinaField,loadField],
 sort:[['default','По выписке'],['new','Сначала новые'],['old','Сначала старые'],['price','Сначала крупные, BYN'],['low','Сначала мелкие, BYN']]
});
function displayPayments(matches){
 const credit=pdfFilter==='Credit';
 if(visiblePayments?.credit===credit&&visiblePayments.matches.length===matches.length&&
  matches.every((entry,i)=>entry===visiblePayments.matches[i]))return;
 visiblePayments={credit,matches};
 const groups=[],purchases=new Set();
 for(const entry of matches){
  // Both sides of a refund can lead to the same purchase.
  for(const item of entry.items)purchases.add(item);
  // Only the summary is actionable in the credit tab. The summary and
  // its items still count as one transaction in every tab and total.
  if(entry.r.partial||entry.r.shares){
   groups.push({r:entry.r,items:[]});
   if(credit)continue
  }
  groups.push(entry)
 }
 ledgerGallery.set(groups);
 visiblePurchases=[...purchases]
}
function filterStatement(){
 if(!statementEntries.length)statementEntries=ledger.map(r=>({r,items:ledgerItems(r),search:null}));
 const filters=ledgerFilters.read(),{query,filtered,sort}=filters;
 const amount=query.replace(/^(\d+)\.(\d{1,2})$/,'$1,$2');
 const found=statementEntries.filter(entry=>{
  if(filtered&&!entry.items.some(o=>matchesOrder(o,filters)))return false;
  if(!query)return true;
  const search=entry.search??=statementSearch(entry);
  return search.includes(query)||amount!==query&&search.includes(amount)
 });
 const counts={All:found.length};
 for(const {r} of found){
  counts[r.group]=(counts[r.group]||0)+1;
  if(r.shares&&r.free>0)counts.Credit=(counts.Credit||0)+1
 }
 for(const [id,title] of Object.entries(pdfTabs)){
  const btn=$('filter'+id);
  btn.setAttribute('aria-pressed',String(pdfFilter===id));
  btn.replaceChildren(el('span','',title),' ',el('span','tab-count',String(counts[id]||0)))
 }
 const matches=pdfFilter==='All'?found:found.filter(({r})=>pdfFilter==='Credit'?r.free>0:r.group===pdfFilter);
 if(sort==='old'||sort==='new')matches.sort((a,b)=>(sort==='new'?-1:1)*a.r.date.localeCompare(b.r.date));
 sortByAmount(matches,sort,entry=>Math.abs(entry.r.byn));
 displayPayments(matches);
 const rows=matches.map(entry=>entry.r);
 const status=$('ledgerStatus');
 if(rows.length&&pdfFilter==='Match'){
  status.replaceChildren(el('span','','Списаний · '+rows.length+' · Позиций · '+visiblePurchases.length),
   el('strong','',byn(-ledgerSum(rows))));
  return
 }
 const notes={
  Other:rows.some(r=>r.partial)?'Можно привязать остаток платежа к новой посылке.':
   'Когда появятся новые заказы, приложение повторит сверку автоматически.',
  Refund:'В чистом расходе учтена разница между списанием и возвратом в BYN.',
  Credit:'Свободно для привязки к покупкам · '+byn(rows.reduce((sum,r)=>sum+(r.free||0),0)),
  All:'Все сохранённые операции по счёту в BYN.'};
 status.textContent=rows.length?((query||filtered)?'Найдено операций · '+rows.length:notes[pdfFilter]):
  query||filtered?'По этому запросу операций нет.':'Нет операций в этой группе.'
}
function refreshStatement(){
 if(statementEntries.length||!ledger.length||$('statement').hidden||$('bankPage').hidden)return;
 filterStatement()
}
for(const id of Object.keys(pdfTabs))$('filter'+id).onclick=()=>{
 pdfFilter=id;filterStatement();
 if(typeof history!=='undefined')history.replaceState(null,'',id==='Refund'?'/#statement-refunds':id==='Credit'?'/#statement-credits':'/#statement')
};
$('pickStatement').onclick=()=>$('statementFile').click();
$('showManual').onclick=()=>{
 if(!statementPayment){showManualPayment();drawChoices();return}
 startPayment(null);drawChoices()
};
$('returnStatement').onclick=showStatement;
$('ledgerAdd').onclick=$('pickStatement').onclick;
const noNewPayments='Новых операций нет. Сверка выполнена повторно.';
$('statementFile').onchange=async()=>{
 const file=$('statementFile').files[0];if(!file)return;
 $('statementFile').value='';
 const message=$('pdfStatus'),button=$('pickStatement');
 if(pending||conflict){message.textContent='Дождись сохранения изменений. Если данные изменились в другой вкладке, обнови страницу.';return}
 if(file.size>4194304){message.textContent='Выбери PDF размером до 4 МБ.';return}
 button.disabled=true;document.querySelector('main').inert=true;message.textContent='Сверяю покупки с выпиской…';
 try{
  const result=await fetch('/api/bank',{method:'POST',headers:{...requestHeaders,'X-Cargo-Version':String(version),'Content-Type':'application/pdf'},
    body:file,cache:'no-store',signal:AbortSignal.timeout(20000)});
  if(!result.ok){
   message.textContent=({409:'База изменилась в другой вкладке. Обнови страницу и повтори загрузку.',413:'Выписка слишком большая. Выбери меньший период.',422:'Проверь, что PDF содержит текст, счёт в BYN и операции в CNY или платежи 1688 в USD. Цены не изменены.',503:'Временно не удалось обработать выписку.'})[result.status]||'Не удалось обработать PDF.';
   return
  }
  const data=await result.json();
  if(data.added===0&&result.headers?.get('X-Cargo-Unchanged')==='1'){
   message.textContent='';
   showStatement();
   notify(noNewPayments);
   return
  }
  location.replace('/#statement-'+data.added);
  location.reload()
 }catch{
  message.textContent='Нет подтверждения от сервера. Обнови страницу и проверь списания. Файл можно загрузить повторно.'
 }finally{button.disabled=false;document.querySelector('main').inert=false}
};
if(ledger.length){drawStatementSummary();showStatement()}
if(typeof location!=='undefined'&&/^#statement(?:-\d+|-refunds|-credits)?$/.test(location.hash)){
 const added=location.hash.match(/^#statement-(\d+)$/)?.[1];
 switchPage('Bank');
 if(added){
  notify(added==='0'?noNewPayments:'Добавлено операций · '+added+' · Цены в покупках обновлены');
  history.replaceState(null,'','/#statement')
 }
}
