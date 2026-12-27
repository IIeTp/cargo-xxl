// All admin surfaces use the same confirmation, including dialogs opened on
// top of a product or a recipient. Capture the target once, before confirming.
const removal=$('removeDialog');
let removing=false;
function positionCount(count){
 const form=new Intl.PluralRules('ru').select(count);
 return count+'\u00a0'+(form==='one'?'позиция':form==='few'?'позиции':'позиций')
}
function removeButton(label,action,iconOnly=false){
 const button=el('button','remove-entry');
 button.type='button';button.title=label;
 button.setAttribute('aria-label',label);
 button.setAttribute('aria-haspopup','dialog');
 button.append($('trashIcon').content.firstElementChild.cloneNode(true));
 if(!iconOnly)button.append(label);
 button.onclick=action;
 return button
}
function askRemoval({request,title,subject,effect,whole,blocked}){
 if(removing||removal.open)return;
 const cancel=$('cancelRemoval'),confirm=$('confirmRemoval'),error=$('removeError');
 const historyCheck=$('removeHistory');
 $('removeHistoryLabel').hidden=!request.removePayments;
 historyCheck.checked=false;
 historyCheck.onchange=()=>{confirm.disabled=!historyCheck.checked};
 const scope=$('removeScope'),one=$('removeOne'),all=$('removeWhole');
 const originalVersion=version;
 $('removeSubject').textContent=subject;
 scope.hidden=!whole;one.checked=true;all.checked=false;
 if(whole)$('removeWholeLabel').textContent='Всю посылку · '+positionCount(whole.count);
 function render(){
  const choice=whole&&all.checked?whole:{title,effect,request};
  $('removeTitle').textContent=choice.title;
  $('removeEffect').textContent=choice.effect;
  confirm.textContent=choice.request.kind==='item'?'Удалить товар':choice.request.kind==='parcel'?'Удалить посылку':'Удалить';
  return choice.request
 }
 one.onchange=all.onchange=render;
 render();
 error.textContent=blocked||'';
 $('removeFinal').hidden=confirm.hidden=!!blocked;
 cancel.textContent=blocked?'Закрыть':'Отмена';
 cancel.disabled=scope.disabled=historyCheck.disabled=false;
 confirm.disabled=!!request.removePayments;
 cancel.onclick=()=>removal.close();
 removal.oncancel=e=>{if(removing)e.preventDefault()};
 confirm.onclick=async()=>{
  if(removing||blocked||!removal.open||confirm.disabled)return;
  if(conflict||version!==originalVersion){error.textContent='Данные изменились. Обнови страницу и проверь запись.';return}
  if(pending){error.textContent='Дождись сохранения изменений.';return}
  const target=render();
  removing=confirm.disabled=cancel.disabled=scope.disabled=historyCheck.disabled=true;
  error.textContent='';confirm.textContent='Удаляю…';
  try{
   await postAccount('remove',{...target,confirm:true,version:originalVersion});
   // Reload the authoritative ledger, delivery shares, links and balances.
   location.reload()
  }catch(err){
   if(err.message==='409'){
    conflict=true;error.textContent='Запись или отметка о прибытии изменилась. Обнови страницу и проверь данные.'
   }else if(err.message==='422')error.textContent='Удаление отклонено. Проверь связанные записи.';
   else error.textContent='Сервер не подтвердил удаление. Обнови страницу и проверь запись.';
   removing=cancel.disabled=scope.disabled=false;
   render()
  }
 };
 removal.showModal();cancel.focus()
}
function removeLoad(load){
 const group=orders.filter(o=>loadFor(o)===load);
 askRemoval({title:'Удалить груз?',request:{kind:'load',id:load.id},
  subject:loadName(load)+(configured(load)?'\nДоставка · '+byn(load.charge):''),
  effect:(group.length?'В составе груза '+positionCount(group.length)+'. Товары перейдут в «Без груза» с прежним весом и ценой.\n':'')+
   (load.waybill?'Накладная и стоимость доставки будут удалены.':'Параметры доставки будут удалены.')+
   (group.length?' Балансы получателей пересчитаются.':'')})
}
function removeRecipient(a){
 const count=orders.filter(o=>whoKey(o)===a.name).length;
 askRemoval({title:'Удалить пользователя?',subject:a.name,
  request:{kind:'person',id:a.name,removePayments:a.history.length>0},
  effect:'Личная ссылка перестанет работать.'+(count?'\nУ получателя '+positionCount(count)+'. Товары останутся без назначения.':'')+
    (a.history.length?'\nЗаписей в истории платежей · '+a.history.length+'. Внесено с учётом возвратов · '+byn(a.paid)+'.':'')})
}
function removePayment(p,a){
 const after=a.paid-p.amount;
 askRemoval({title:p.amount>0?'Удалить взнос?':'Удалить возврат?',request:{kind:'payment',id:p.id},
  subject:[a.name,formatDay(p.day),byn(Math.abs(p.amount))].join(' · ')+(p.note?'\n'+p.note:''),
  blocked:after<0?'Сначала удали связанный возврат. Сумма возвратов превысит взносы.':'',
  effect:after<0?'Внесено с учётом возвратов · '+byn(a.paid):'После удаления будет внесено '+byn(after)+'. Баланс пересчитается.'})
}
function bankRemoveButton(r){
 const label=r.byn<0?'Удалить списание':r.allocated?'Удалить возврат':'Удалить зачисление';
 return removeButton(label,()=>{
  const linked=orders.filter(o=>debitOf(o)===r),prices=linked.filter(matchesBank).length;
  askRemoval({title:label+'?',subject:[pdfDate(r.date),byn(Math.abs(r.byn)),bankAmount(r)].join(' · '),
   request:{kind:'bank',id:r.id},
   effect:(r.shares?'Отменится распределение возврата. Связанных позиций · '+r.shares.size+'. Балансы пересчитаются.\n':'')+
     (linked.length?'Связанных позиций · '+linked.length+'. Товары сохранятся. '+
     (prices?'Из выписки взяты цены для '+prices+' из '+linked.length+'. Эти цены удалятся, балансы пересчитаются.\n':''):'')+
     'Операция исчезнет из Cargo XXL. Повторный импорт выписки может вернуть её.'})
 })
}
function removeOrder(o){
 const key=parcelKey(o),group=cancelledImport(o)?[o]:actual.filter(item=>parcelKey(item)===key);
 const many=group.length>1;
 const owners=new Set(group.map(whoKey).filter(Boolean));
 const request={kind:'item',id:o.id,count:1,receiptId:cancelledImport(o)?0:receiptOf(o)?.id||0};
 const effect='Балансы и стоимость доставки пересчитаются. Платежи и выписка сохранятся.';
 askRemoval({title:many?'Удалить товар?':'Удалить посылку?',subject:o.title+'\n'+(o.tracking||shopReference(o)),
  request:many?request:{...request,kind:'parcel'},
  effect:(many?'Остальные товары этой посылки сохранятся. ':'')+effect,
  whole:many?{count:group.length,title:'Удалить всю посылку?',request:{...request,kind:'parcel',count:group.length},
   effect:(owners.size>1?'В посылке товары нескольких получателей. ':'')+
     (request.receiptId?'Отметка о приёмке тоже удалится. ':'')+effect}:null})
}
function orderRemovalActions(o){
 const actions=$('orderRemoval'),debit=debitOf(o),credit=refunds.get(debit?.id);
 actions.parentElement.open=false;
 actions.replaceChildren(removeButton('Удалить посылку',()=>removeOrder(o)));
 if(debit)actions.append(bankRemoveButton(debit));
 if(credit)actions.append(bankRemoveButton(credit))
}
