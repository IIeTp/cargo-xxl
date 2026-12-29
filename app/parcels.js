// Parcel states are independent of load membership and the merchant's payment record.
const parcelLabels={
 waiting:'Ожидает отправки',transit:'В пути',arrived:'Прибыла',delivered:'Доставлена получателю',
 cancelled:'Отменена',returned:'Возврат',lost:'Утеряна'
};
const parcelShort={waiting:'Ожидает',delivered:'Доставлена',archived:'В архиве'};
const parcelLabel=state=>parcelShort[state]||parcelLabels[state];
let parcelStatuses=parcelTable(initialState.parcelStatuses,initialState.hasParcelStatuses);
const parcelKey=o=>o.trackKey||'@'+(o.manual?.batch||o.id);
// Scans, manual status changes and load updates invalidate affected orders.
// Marketplace stages and refund edits already reload the whole workspace.
function parcelState(o){
 return o.parcelStatus??=cancelledImport(o)?'cancelled':refunded(o)?'returned':parcelStatuses?.[parcelKey(o)]||
  (delivered(o)?'archived':receiptOf(o)?'arrived':o.stage==='waiting'?'waiting':'transit')
}
const exempt=state=>['cancelled','returned','lost'].includes(state);
const billable=o=>!exempt(parcelState(o));
function activeParcel(o){
 if(delivered(o))return false;
 const state=parcelState(o);
 return !exempt(state)&&state!=='delivered'
}
const parcelDialog=$('parcelDialog'),parcelForm=$('parcelForm');
let editingParcel=null,parcelBusy=false;

function labelParcel(button,o){
 const state=parcelState(o),text=parcelLabel(state);
 button.className='tag '+state;
 button.textContent=text;
 if(!cancelledImport(o)&&!refunded(o)){
  button.title='Изменить статус посылки';
  button.setAttribute('aria-label','Статус посылки · '+(parcelLabels[state]||'Груз доставлен')+' · '+o.title)
 }else{button.title='';button.removeAttribute('aria-label')}
}
function refreshDetailStatus(o){
 const button=$('detailStatus'),note=$('detailStatusNote');
 labelParcel(button,o);
 button.disabled=cancelledImport(o)||refunded(o);
 const items=detailOrders(),index=items.indexOf(o);
 $('detailStep').textContent=index<0?'—':(index+1)+' из '+items.length;
 $('previousOrder').disabled=$('nextOrder').disabled=items.length<(index<0?1:2);
 const text=cancelledImport(o)?'Заказ отменён в исходных данных.':
  fullCredit(o)?'Полный возврат по выписке. Товар и доставка исключены из долга.':
  refunded(o)?'Магазин подтвердил возврат. Товар и доставка исключены из долга.':
  !billable(o)?'Товар и доставка исключены из долга. Цена и оплата сохранены.':
  parcelState(o)==='delivered'?'Доставлена получателю. Начисления сохранены.':
  delivered(o)?'Груз доставлен. Статус посылки можно менять отдельно.':
  index<0?'Покупка больше не подходит под выбранный фильтр.':'';
 note.textContent=text;note.hidden=!text
}
$('detailStatus').onclick=()=>openParcelStatus(currentOrder);

function selectParcelState(state){
 const {previous,items}=editingParcel;
 editingParcel.next=state;
 $('saveParcel').disabled=state===previous;
 const amount=items.filter(whoKey).reduce((sum,o)=>sum+(netCost(o)||0)+(freight(o)||0),0);
 let hint='Изменится только эта посылка. Статус груза сохранится.';
 if(exempt(state)&&exempt(previous))hint='Товар и доставка не входят в долг.';
 else if(exempt(state))hint=amount?'Уменьшим начисления на '+byn(amount)+'.':'Товар и доставка не войдут в долг.';
 else if(exempt(previous))hint=amount?'Восстановим начисления на '+byn(amount)+'.':'Товар и доставка снова войдут в расчёт.';
 else if(state!==previous){
  if(state==='delivered')hint='Посылка перейдёт в историю. Начисления сохранятся.';
  else if(state==='arrived')hint='Посылка будет отмечена в приёмке. Вес не изменится.';
  else if(receiptOf(items[0]))hint='Отметка о прибытии будет снята. Вес сохранится.'
 }
 $('parcelImpact').textContent=hint;
 $('parcelError').textContent=''
}
function openParcelStatus(o){
 if(!o||cancelledImport(o)||refunded(o)||parcelBusy||!orderView.open&&grid.classList.contains('selecting'))return;
 const items=parcelItems([o]).filter(item=>!refunded(item)),previous=parcelState(o);
 editingParcel={o,previous,items,receiptId:receiptOf(o)?.id||0};
 const subject=items.length>1?(o.tracking?'Общий трек':'Общая посылка')+' · изменятся все позиции ('+items.length+')':o.title;
 $('parcelTarget').textContent=subject+' · '+(o.tracking||'№ '+shopNumber(o));
 const options=$('parcelOptions');options.replaceChildren();
 for(const [key,text] of Object.entries(parcelLabels)){
  const label=el('label'),radio=el('input');
  radio.type='radio';radio.name='parcelStatus';radio.value=key;
  radio.checked=previous===key;radio.onchange=()=>selectParcelState(key);
  label.append(el('span','tag '+key,text),radio);options.append(label)
 }
 selectParcelState(previous);
 parcelDialog.showModal()
}
$('cancelParcel').onclick=()=>parcelDialog.close();
parcelDialog.oncancel=e=>{if(parcelBusy)e.preventDefault()};
parcelForm.onsubmit=async e=>{
 e.preventDefault();
 const {o,next,previous,items,receiptId}=editingParcel;
 if(parcelBusy||previous===next||!parcelLabels[next])return;
 const error=$('parcelError');
 parcelBusy=parcelForm.inert=true;
 try{
  if(pending)await queue;
  if(conflict||pending||scanningReceipt){
   error.textContent=conflict?'Обнови страницу перед сохранением.':'Дождись сохранения изменений и повтори.';return
  }
  const r=await fetch('/api/parcels',{method:'POST',headers:requestHeaders,cache:'no-store',
   body:JSON.stringify({order:o.id,status:next,version,receiptId}),signal:AbortSignal.timeout(10000)});
  if(r.status===409){
   error.textContent='Данные изменились на другом устройстве. Обнови страницу и проверь статус.';return
  }
  if(!r.ok)throw Error('save');
  const data=await r.json();
  version=data.version;
  const key=parcelKey(o);
  (parcelStatuses??=Object.create(null))[key]=data.status;
  setReceipt(key,data.receipt);
  for(const item of items){
   item.parcelStatus=null;
   item.selected=false
  }
  if($('orderSort').value==='arrival')$('orderSort').onchange();
  refreshLogistics();
  if(orderView.open)refreshDetailStatus(o);
  if(detailList)refreshStatement();
  parcelDialog.close();
  status('ok','Сохранено на сервере');
  if(!orderView.open)notify(parcelLabels[next]+(!shownOrders.includes(o)?' · Открой «Все покупки» для просмотра':''))
 }catch{
  error.textContent='Сервер не подтвердил смену статуса. Проверь подключение и обнови страницу.'
 }finally{parcelBusy=parcelForm.inert=false}
};
