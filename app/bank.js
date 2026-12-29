const chosen=new Set();
const linkFor=o=>o.bankLink;
const paymentOrders=orders.filter(o=>o.amount>0&&!(o.manual&&linkFor(o)));
let pickRows=[],statementEntries=[],visiblePayments;
let pickFilter='pickAll',statementPayment=null;
function cents(s){
 const cleaned=s.replace(/[\u00a0\u202f ]/g,'').trim();
 if(!/^\d{1,9}([,.]\d{1,2})?$/.test(cleaned))return 0;
 const [whole,part='']=cleaned.split(/[.,]/);return Number(whole)*100+Number(part.padEnd(2,'0'))
}
function splitMoney(total,weights){
 const sum=weights.reduce((a,b)=>a+b,0);
 if(!sum||!total)return [];
 const items=weights.map((w,i)=>{const a=BigInt(total)*BigInt(w);return {i,n:Number(a/BigInt(sum)),rem:Number(a%BigInt(sum))}});
 let diff=total-items.reduce((s,x)=>s+x.n,0);
 for(const x of [...items].sort((a,b)=>b.rem-a.rem||a.i-b.i).slice(0,diff))x.n++;
 return items.map(x=>x.n)
}
function paymentPlan(){
 const batch=paymentOrders.filter(o=>chosen.has(o.id));
 const total=cents($('charged').value);
 const parts=splitMoney(total,batch.map(o=>o.amount));
 return {batch,total,parts,valid:parts.length>0&&parts.every(n=>n>0)}
}
function preview(){
 const {batch,total,parts,valid}=paymentPlan();
 $('clearPicks').disabled=!batch.length;
 const hidden=pickRows.filter(entry=>!entry.visible&&chosen.has(entry.o.id)).length;
 $('sums').textContent=batch.length?'Выбрано заказов · '+batch.length+(hidden?' (скрыто фильтром · '+hidden+')':''):'Выбери заказы в платеже.';
 if(batch.length){
  const sum=batch.reduce((n,o)=>n+o.amount,0);
  let caption='Товары на '+yuan(sum);
  if(statementPayment?.usd!=null)caption+=' · в выписке '+bankAmount(statementPayment);
  else if(statementPayment){
   const paid=Math.abs(statementPayment.cny),diff=sum-paid;
   if(diff<0&&(withPaymentFee(sum)===paid||batch.reduce((n,o)=>n+withPaymentFee(o.amount),0)===paid))
    caption+=' · возможная комиссия 3% · '+yuan(-diff);
   else caption+=diff?' · '+(diff>0?'больше':'меньше')+' на '+yuan(Math.abs(diff)):' · сумма совпадает с выпиской'
  }
  $('sums').append(el('div','payment-comparison',caption))
 }
 const p=$('preview');p.replaceChildren();
 $('commit').disabled=!valid;
 if(valid){
  batch.forEach((o,i)=>{const r=el('div','previewrow');r.append(el('span','',o.title),el('b','',byn(parts[i])));p.append(r)});
  p.append(el('p','explain','Итого '+byn(total)))
 }
 const linking=statementPayment&&total===-statementPayment.byn;
 const editing=batch.filter(o=>info(o).cost||linking&&linkFor(o));
 if(linking&&editing.length)$('commit').disabled=true;
 $('overlap').textContent=$('charged').value&&!total?'Введи сумму больше нуля с точностью до копейки.':
  total&&batch.length&&!valid?'Сумма слишком мала для распределения.':
  linking&&editing.length?'Выбери только покупки без цены и списания.':
  editing.length?'Сохранение заменит существующие списания ('+editing.length+').':
  statementPayment&&!linking?'Сумма отличается от выписки. Цена сохранится вручную, платёж останется без пары.':'';
 $('commit').textContent=linking?'Привязать платёж':editing.length?'Заменить списание':'Сохранить списание'
}
const manualFilters=listFilters('manual',filterChoices,{fields:[personField,chinaField,loadField],sort:productSort});
const paymentSearch=({o})=>orderSearchText(o)+' '+(info(o).who||'').toLowerCase();
prepareSearch($('pickSearch'),()=>pickRows,paymentSearch);
function filterChoices(){
 const filters=manualFilters.read(),{query}=filters;
 const amount=cents(query.replace(/^[¥￥]|[¥￥]$/gu,''));
 const counts={pickAll:0,pickMissing:0,pickPaid:0};
 for(const entry of pickRows){
  const {status,cny,o}=entry;
  const found=(!statementPayment||(o.market||'pdd')===bankShop(statementPayment))&&
   matchesOrder(o,filters)&&(!query||amount===cny||statementPayment?.cny!=null&&amount===withPaymentFee(cny)||
    (entry.search??=paymentSearch(entry)).includes(query));
  if(found){counts.pickAll++;counts[status]++}
  entry.visible=found&&(pickFilter==='pickAll'||pickFilter===status)
 }
 const ordered=sortProducts([...pickRows],filters.sort,entry=>[entry.o]);
 paymentGallery.set(ordered,ordered.filter(entry=>entry.visible));
 for(const [id,n] of Object.entries(counts)){
  $(id).setAttribute('aria-pressed',String(id===pickFilter));
  $(id).querySelector('span').textContent=n
 }
 $('noPicks').hidden=counts[pickFilter]>0;
 if(!counts[pickFilter]){
  $('noPicks').querySelector('strong').textContent=!pickRows.length?'Нет заказов для списания':
   query||filters.filtered?'По этому запросу заказов нет':pickFilter==='pickMissing'?'Все списания учтены':'Пока нет списаний';
  $('pickReset').textContent=pickRows.length?'Сбросить фильтры':'К покупкам'
 }
 preview()
}
const paymentGallery=createGallery($('picks'),({o})=>{
 const {card,body}=parcelCard([o],{kind:'choice',select:{
  checked:chosen.has(o.id),change:checked=>{if(checked)chosen.add(o.id);else chosen.delete(o.id);preview()}
 }});
 const cost=valueOfOrder(o),prices=productPrices(o.amount,{cost,unknown:'—'});
 if(cost===null)prices.querySelector('strong').setAttribute('aria-label','Не списано');
 prices.querySelector('.goods-yuan').classList.add('choice-cny');
 const end=el('span','card-end shipment-end'),desc=el('span','parcel-info');
 desc.append(el('small','',[formatDay(o.date.slice(0,10)),o.tracking].filter(Boolean).join(' · ')));
 end.append(ownerLine(whoKey(o)),desc);
 body.append(productCaption(o.title,galleryCaption(o)),chinaLine(o),prices,end);
 return card
});
function drawChoices(){
 pickRows=[];
 for(const o of paymentOrders){
  pickRows.push({o,cny:o.amount,search:null,status:valueOfOrder(o)===null?'pickMissing':'pickPaid'})
 }
 $('pickSearch').disabled=!pickRows.length;
 filterChoices()
}
function resetPickFilters(){
 pickFilter='pickAll';manualFilters.clear()
}
function startPayment(cost,source=null){
 showManualPayment();chosen.clear();resetPickFilters();
 statementPayment=source;
 const note=$('paymentSource');note.replaceChildren();
 if(source){
  note.append(el('span','',bankLabel(source)+' · Выписка от '+formatDay(source.date)),
   el('strong','',byn(Math.abs(source.byn))+' · '+bankAmount(source)));
  if(source.usd!=null)note.append(el('span','payment-no-match','Платёж 1688 в USD. Сверь дату и состав заказа. Сумма в BYN взята из выписки.'));
  const paid=Math.abs(source.cny);
  const sameShop=paymentOrders.filter(o=>(o.market||'pdd')===bankShop(source));
  if(source.cny!=null&&!sameShop.some(o=>o.amount===paid)){
   const candidate=sameShop.find(o=>withPaymentFee(o.amount)===paid);
   note.append(el('span','payment-no-match',candidate?'С учётом возможной комиссии 3% подходит цена '+yuan(candidate.amount)+'. Сверь дату и товар.':
    'В покупках нет отдельного заказа на эту сумму в юанях.'))
  }
 }
 $('charged').value=cost===null?'':(cost/100).toFixed(2).replace('.',',')
}
function beginPayment(o){
 startPayment(valueOfOrder(o));chosen.add(o.id);switchPage('Bank')
}
for(const btn of $('pickStatus').querySelectorAll('button')){
 btn.onclick=()=>{pickFilter=btn.id;filterChoices()}
}
$('pickReset').onclick=()=>{
 if(!pickRows.length){switchPage('Orders');return}
 resetPickFilters();filterChoices();$('pickSearch').focus()
};
$('charged').oninput=preview;
$('clearPicks').onclick=()=>{
 chosen.clear();for(const check of $('picks').querySelectorAll('input'))check.checked=false;
 preview()
};
$('commit').onclick=async()=>{
 const {batch,total,parts,valid}=paymentPlan();if(!valid)return;
 if(statementPayment&&total===-statementPayment.byn){
  if(pending||conflict)return notify('Дождись сохранения или обнови страницу.');
  if(batch.some(o=>info(o).cost||linkFor(o)))return notify('Выбери только покупки без цены и списания.');
  const changes=Object.fromEntries(batch.map((o,i)=>[o.id,{...info(o),cost:parts[i],currency:'BYN'}]));
  const page=$('bankPage');
  page.inert=true;pending=true;
  try{
   await putStateChanges(changes,statementPayment.id);
   pending=false;location.replace('/#statement');location.reload()
  }catch{
   notify('Не удалось привязать платёж. Обнови страницу и проверь списание.')
  }finally{page.inert=false;pending=false}
  return
 }
 batch.forEach((o,i)=>Object.assign(editInfo(o),{cost:parts[i],currency:'BYN'}));
 chosen.clear();statementPayment=null;$('charged').value='';$('paymentSource').textContent='';$('pickSearch').value='';
 if(batch.length===1&&batch[0].tracking){switchPage('Scan');lookup(batch[0].tracking)}else switchPage('Orders');
 refreshPrices(batch);savedNotice('Сохранено · '+byn(total))
};
