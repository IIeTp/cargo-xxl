// Recipient contributions are independent of merchant debits. All values are
// integer BYN kopecks, including the already apportioned delivery per order.
let payments=initialState.payments||[],profiles=initialState.profiles||{};
const personalName=name=>Object.hasOwn(profiles,name)?profiles[name]:name;
const canShare=!!(initialState.account||initialState.demoLinks);
const linkNote=initialState.demoLinks?'Тестовая ссылка работает в этом браузере, пока открыта исходная вкладка демо.':
 'Ссылка открывается без пароля.'+(typeof location!=='undefined'&&location.hostname==='127.0.0.1'?' Адрес доступен только на этом компьютере.':'');
async function personalLink(name,rotate=false){
 const {token}=await postAccount('link',{name,rotate});
 const url=key=>new URL(linkWithLoad(token,key),document.baseURI).href;
 return {token,url}
}
async function copyUrl(url,field,hint){
 field.value=url;field.hidden=false;
 try{await navigator.clipboard.writeText(url);hint.textContent='Ссылка скопирована. '+linkNote}
 catch{field.focus();field.select();hint.textContent='Скопируй выделенную ссылку. '+linkNote}
}
const reportDialog=$('reportDialog');
let reportRequest=0;
async function previewPersonal(name){
 if(personBusy)return;
 const request=++reportRequest;
 const page=$('myPurchases'),note=$('previewNote'),open=$('openPreview'),copy=$('copyPreview');
 open.removeAttribute('href');copy.disabled=true;
 $('previewUrl').hidden=true;$('previewUrl').value='';
 page.hidden=true;reportDialog.append(page);
 note.textContent='Загружаю покупки…';
 reportDialog.showModal();reportDialog.scrollTop=0;
 try{
  const {token,url}=await personalLink(name);
  if(!reportDialog.open||request!==reportRequest)return;
  const result=await sendJSON('report',{token});
  if(!reportDialog.open||request!==reportRequest)return;
  const setLink=key=>{
   open.href=url(key);$('previewUrl').hidden=true;$('previewUrl').value='';
   note.textContent=linkNote
  };
  renderPurchases(result,peopleScope.value,setLink);
  page.hidden=false;note.textContent=linkNote;
  copy.disabled=false
 }catch{
  if(request===reportRequest)note.textContent='Не удалось открыть личную страницу. Обнови список пользователей.'
 }
}
$('closePreview').onclick=()=>reportDialog.close();
$('copyPreview').onclick=()=>copyUrl($('openPreview').href,$('previewUrl'),$('previewNote'));
$('viewReport').onclick=()=>previewPersonal(editingPerson.name);
async function copyPersonal(rotate){
 if(personBusy||personAction!=='rename'||(rotate&&!window.confirm('Старая ссылка перестанет открываться. Заменить её?')))return;
 const field=$('recipientUrl'),hint=$('shareNote');
 personBusy=true;$('linkActions').inert=true;
 try{
  const {url}=await personalLink(editingPerson.name,rotate);
  await copyUrl(url(peopleScope.value),field,hint)
 }catch{hint.textContent='Не удалось получить ссылку. Обнови страницу.'}
 finally{personBusy=false;$('linkActions').inert=false}
}
$('copyReport').onclick=()=>copyPersonal(false);
$('rotateReport').onclick=()=>copyPersonal(true);
function balanceFor(name,items=mine(name),history=payments.filter(p=>p.name===name)){
 let goods=0,shipping=0,missingPrice=0,missingDelivery=0,review=0,charged=0;
 let weight=0,measured=0;
 for(const o of items){
  if(!billable(o))continue;
  charged++;
  const price=netCost(o),grams=weightOf(o),charge=freight(o,grams);
  if(grams){measured++;weight+=grams}
  if(price===null)missingPrice++;else goods+=price;
  if(charge===null)missingDelivery++;else shipping+=charge;
  if(debitOf(o)?.needsReview&&matchesBank(o))review++
 }
 const paid=history.reduce((s,p)=>s+p.amount,0),total=goods+shipping;
 return {name,items,history,goods,shipping,total,paid,due:total-paid,missingPrice,missingDelivery,review,charged,weight,measured,
  partial:!!(missingPrice||missingDelivery||review)}
}
function measuredSummary(items){
 let weight=0,measured=0;
 for(const o of items){
  const g=weightOf(o);
  if(g){measured++;weight+=g}
 }
 return measuredLabel(weight,measured,items.length)
}
function measuredLabel(weight,measured,count){
 if(!measured)return 'Ещё не взвешено';
 const progress=measured<count?' ('+measured+' из '+count+')':'';
 return 'Взвешено · '+grams(weight)+progress
}
function pendingLabel(a){
 return 'Предварительно · '+[a.missingPrice?'нет цены в BYN у '+a.missingPrice:'',
  a.missingDelivery?'доставка пока не учтена · '+a.missingDelivery:'',a.review?'проверить списания у '+a.review:''].filter(Boolean).join(' · ')
}
function balanceTitle(a,due){
 if(due>0)return 'К доплате';
 if(due<0)return a.partial||!a.items.length?'Аванс':'Переплата';
 return a.partial?'Сумма уточняется':a.items.length?'Всё оплачено':'Нет задолженности'
}
function balanceLabel(a,due=a.due){
 return balanceTitle(a,due)+(due?' '+byn(Math.abs(due)):'')
}
const peopleScope=loadSwitcher('people',renderPeople);
const peopleFilters=listFilters('people',()=>renderPeople({filtering:true}),{
 placeholder:'Имя или товар',
 fields:[['balance','Баланс',[['any','Любой баланс'],['due','К доплате'],['paid','Всё оплачено'],['credit','Аванс или переплата'],['partial','Сумма уточняется'],['empty','Нет покупок']],'orderPerson'],chinaField],
 sort:[['name','По имени'],['due','Больше долг'],['credit','Больше аванс'],['count','Больше покупок']]
});
// Both disclosures float over the list. The filter listbox itself lives in
// the top layer and is temporarily outside the filter bar in the DOM.
function bindPeopleDisclosures(){
 const debt=$('peopleDebt'),toggle=$('peopleToggle'),fields=$('peopleMore');
 const expanded=()=>toggle.getAttribute('aria-expanded')==='true';
 const closeFilters=()=>toggle.setAttribute('aria-expanded','false');
 function dismiss(event){
  if(debt.open&&!debt.contains(event.target))debt.open=false;
  if(expanded()&&!toggle.contains(event.target)&&!fields.contains(event.target)&&
    !$('orderOptions').contains(event.target))closeFilters()
 }
 document.addEventListener('pointerdown',dismiss);
 document.addEventListener('focusin',dismiss);
 document.addEventListener('keydown',event=>{
  if(event.key!=='Escape'||$('peoplePage').hidden||document.querySelector('dialog[open]'))return;
  if(debt.open){
   debt.open=false;debt.querySelector('summary').focus({preventScroll:true})
  }else if(expanded()&&!$('orderOptions').contains(event.target)){
   closeFilters();toggle.focus({preventScroll:true})
  }else return;
  event.preventDefault()
 })
}
bindPeopleDisclosures();
function matchesBalance(a,key){
 if(key==='due')return a.due>0;
 if(key==='credit')return a.due<0;
 if(key==='paid')return !!a.items.length&&!a.partial&&!a.due;
 if(key==='partial')return a.partial;
 if(key==='empty')return !a.items.length;
 return true
}
let peopleChoices;
const peopleRows=new Map();
function renderPeople({repriced,filtering}={}){
 // Search, balance filters and sorting change visibility only. A new
 // period, membership or payment invalidates the rows, including hidden
 // ones. Price and weight edits supply the owners affected by rounding.
 if(!repriced&&!filtering)peopleRows.clear();
 const rows=$('accountRows');
 if(peopleChoices!==loadChoices){
  peopleChoices=loadChoices;
  const options=loadChoices.filter(([key])=>key!=='all'&&key!=='current');
  // Named loads belong before the longer list of parcel states on phones.
  peopleScope.fill(options.sort(([a],[b])=>Number(/^\d+$/.test(b))-Number(/^\d+$/.test(a))))
 }
 const filters=peopleFilters.read();
 // Contributions have no load id. Never subtract an account's lifetime
 // payments from the subtotal of a single shipment.
 // Group contributions once per render. A row still needs its full history
 // even when a load or an order search narrows the item subtotal.
 const users=[],byRecipient=new Map();
 for(const payment of payments){
  if(!byRecipient.has(payment.name))byRecipient.set(payment.name,[]);
  byRecipient.get(payment.name).push(payment)
 }
 for(const name of [...recipientNames].sort((a,b)=>a.localeCompare(b,'ru'))){
  const previous=peopleRows.get(name);
  if(repriced&&!repriced.has(name)){
   if(previous?.row.parentNode===rows)users.push(previous);
   continue
  }
  if(filtering&&previous){
   if(matchesBalance(previous.account,filters.balance)&&matchesGroup(previous.items,filters,name,personalName(name)))
    users.push(previous);
   continue
  }
  peopleRows.delete(name);
  const account=balanceFor(name,mine(name),byRecipient.get(name)||[]);
  if(!matchesBalance(account,filters.balance))continue;
  const period=recipientPeriod(account.items,loadFor,peopleScope.value,matchesScope);
  const items=period.items;
  if(!items.length&&peopleScope.value!=='current'&&peopleScope.value!=='all')continue;
  if(!matchesGroup(items,filters,name,personalName(name)))continue;
  const selected=items.length===account.items.length?account:balanceFor(name,items,[]);
  users.push({...selected,account,period,due:account.due,paid:account.paid})
 }
 if(filters.sort==='due')users.sort((a,b)=>b.due-a.due);
 if(filters.sort==='credit')users.sort((a,b)=>a.due-b.due);
 if(filters.sort==='count')users.sort((a,b)=>b.items.length-a.items.length);
 $('peopleCount').textContent=users.length;
 const same=users.length&&rows.children.length===users.length&&users.every((a,i)=>a.row===rows.children[i]);
 if(!same)rows.replaceChildren();
 let total=0,paid=0,debt=0,credit=0;
 for(const a of users){
  total+=a.total;paid+=a.paid;debt+=Math.max(0,a.due);credit+=Math.max(0,-a.due);
  if(a.row){if(!same)rows.append(a.row);continue}
  const row=el('div','account-grid account-row'),profile=el('div','account-name');
  a.row=row;peopleRows.set(a.name,a);
  const name=el('button','account-edit',a.name);name.type='button';
  name.setAttribute('aria-label','Изменить пользователя · '+a.name);
  name.onclick=()=>openAccount('rename',a.name);
  const change=el('span','edit-mark');change.setAttribute('aria-hidden','true');name.append(change);
  const display=personalName(a.name);
  profile.append(recipientAvatar(a.name),name);
  if(display!==a.name){
   profile.append(el('small','account-display','На странице · '+display));
   name.setAttribute('aria-label','Изменить пользователя · '+a.name+' · На странице · '+display)
  }
  if(a.items.length){
   const list=el('button','account-orders','Покупки · '+a.items.length);
   list.setAttribute('aria-label',list.textContent+' · '+a.name);
   list.onclick=()=>showPersonOrders(a.name,a.period.key);profile.append(list);
   if(a.period.label)profile.append(el('small','account-period',a.period.label));
   if(a.charged<a.items.length)profile.append(el('small','','Вне долга · '+(a.items.length-a.charged)))
  }else profile.append(el('small','','Нет покупок'));
  row.append(profile);
  for(const [kind,title,amount,n] of [['goods','Товары',a.goods,a.missingPrice],['shipping','Доставка',a.shipping,a.missingDelivery],['paid','Внесено всего',a.paid,0]]){
   const cell=el('div','account-number account-'+kind);
   cell.append(el('small','account-caption',title),el('span','',n&&n===a.charged?'—':byn(amount)));
   if(n&&n<a.charged)cell.append(el('small','',kind==='goods'?'Без цены · '+n:'Без расчёта · '+n));
   if(kind==='goods'&&n&&n===a.charged)cell.append(el('small','','Нет цены в BYN'));
   if(kind==='shipping'&&a.charged)cell.append(el('small','',measuredLabel(a.weight,a.measured,a.charged)));
   row.append(cell)
  }
  const balance=el('div','account-due');
  const title=balanceTitle(a.account,a.due);
  balance.append(el('small',a.due?'balance-kind':'account-caption',a.due?title+' ':'За всё время'),
   el('strong',a.due>0?'outstanding':'',a.due?byn(Math.abs(a.due)):title));
  if(a.account.partial)balance.append(el('small','',a.account.review?'Проверить списания':'Предварительно'));
  if(a.account.partial&&a.due===0)balance.classList.add('incomplete');
  const btn=el('button','link','Платежи');
  btn.setAttribute('aria-label','Платежи · '+a.name);
  btn.onclick=()=>openAccount('payment',a.name);
  const actions=el('div','account-actions');
  actions.append(btn);
  if(canShare){
   const page=el('button','account-page','Личная страница');
   page.type='button';page.setAttribute('aria-label','Личная страница · '+a.name);
   page.onclick=()=>previewPersonal(a.name);actions.append(page);
   row.classList.add('can-preview');
   row.onclick=event=>{
    if(!event.target.closest('button,a,input,select')&&!window.getSelection?.()?.toString())page.click()
   }
  }
  row.append(balance,actions);rows.append(row)
 }
 $('accountPeriod').textContent=peopleScope.value==='current'?'Выбранные покупки':peopleScope.title;
 $('accountTotal').textContent=byn(total);$('accountPaid').textContent=byn(paid);
 $('accountDebt').textContent=byn(debt);$('accountCredit').textContent=byn(credit);
 $('peopleDebt').classList.toggle('large-sum',$('accountDebt').textContent.length>11);
 const missing=mine('').filter(o=>billable(o)&&(peopleScope.value==='current'||matchesScope(o,peopleScope.value))).length;
 const hint=$('accountHint');
 hint.textContent=[users.some(a=>a.missingDelivery)?'Часть доставки ещё не учтена.':
  users.some(a=>a.partial)?'Предварительный расчёт. Учтены известные цены в BYN и рассчитанная доставка.':'',
  missing?'Не учтены покупки без получателя · '+missing+'.':''].filter(Boolean).join(' ');
 hint.hidden=!hint.textContent;
 document.querySelector('.account-head').hidden=!users.length;
 if(!users.length){
  const empty=el('div','empty');
  if(recipientNames.size)empty.append(el('strong','','Пользователи не найдены'),el('p','','Измени условия поиска или сбрось фильтры.'));
  else empty.append(el('strong','','Пока нет пользователей'),el('p','','Добавь получателя здесь или назначь его при импорте покупок. Взнос можно записать до первого заказа.'));
  rows.append(empty)
 }
}
const personDialog=$('personDialog'),personForm=$('personForm');
let editingPerson,personAction,refunding=false,personBusy=false;
function paymentPreview(){
 const value=cents($('paymentAmount').value);
 const a=editingPerson;
 $('paymentResult').textContent=value?'После операции · '+balanceLabel(a,a.due+(refunding?value:-value))+(a.partial?' · предварительно':''):'';
 $('personError').textContent=''
}
function paymentKind(out){
 refunding=out;
 $('payIn').setAttribute('aria-pressed',String(!out));$('payOut').setAttribute('aria-pressed',String(out));
 $('savePersonChange').textContent=out?'Записать возврат':'Записать взнос';
 paymentPreview()
}
function openAccount(action,name=''){
 const a=editingPerson=balanceFor(name);
 personAction=action;
 const paying=action==='payment',adding=action==='create';
 $('personTitle').textContent=paying?name:adding?'Новый пользователь':'Изменить пользователя';
 $('displayName').value=personalName(name);
 $('linkBlock').hidden=action!=='rename'||!canShare;
 $('recipientUrl').hidden=true;$('recipientUrl').value='';
 $('shareNote').textContent=linkNote;
 $('personName').value=name;$('personName').required=!paying;
 for(const field of $('entryPayment').querySelectorAll('input'))field.disabled=!paying;
 $('entryName').hidden=paying;$('entryPayment').hidden=!paying;
 $('personHistory').hidden=!paying;
 $('paymentDay').required=$('paymentAmount').required=paying;
 $('personError').textContent='';
 $('removePerson').hidden=action!=='rename';
 $('savePersonChange').textContent=adding?'Добавить':'Сохранить';
 if(paying){
  const summary=$('personSummary');
  summary.replaceChildren(el('strong','',balanceLabel(a)),el('small','','Начислено '+byn(a.total)+' · Внесено '+byn(a.paid)));
  if(a.items.length){
   const period=recipientPeriod(a.items,loadFor,peopleScope.value,matchesScope);
   const all=peopleScope.value==='all',items=period.items;
   const report=el('button','link',all?'Отчёт по всем покупкам':'Отчёт · '+(period.label||peopleScope.title));report.type='button';
   report.onclick=()=>personal(name,items,all,period.label||peopleScope.title);
   if(items.length)summary.append(report)
  }
  if(a.partial)summary.append(el('small','',pendingLabel(a)));
  $('paymentAmount').value='';$('paymentNote').value='';
  const now=new Date();
  $('paymentDay').value=new Date(now.getTime()-now.getTimezoneOffset()*60000).toISOString().slice(0,10);
  $('payOut').disabled=!a.paid;paymentKind(false);
  const history=$('personHistory');history.replaceChildren(el('h3','','История платежей'));
  if(!a.history.length)history.append(el('p','dim','Взносов пока нет.'));
  for(const p of a.history){
   const row=el('div','payment-line'),title=el('div','',p.amount>0?'Взнос':'Возврат');
   title.append(el('small','',[formatDay(p.day),p.note].filter(Boolean).join(' · ')));
   row.append(title,el('b',p.amount>0?'':'outstanding',(p.amount>0?'+':'−')+byn(Math.abs(p.amount))));
   if(p.id)row.append(removeButton(p.amount>0?'Удалить взнос':'Удалить возврат',()=>removePayment(p,a),true));
   history.append(row)
  }
 }
 personDialog.showModal();
 $(paying?'paymentAmount':'personName').focus()
}
$('newPerson').onclick=()=>openAccount('create');
$('closePerson').onclick=()=>personDialog.close();
personDialog.oncancel=e=>{if(personBusy)e.preventDefault()};
$('payIn').onclick=()=>paymentKind(false);
$('payOut').onclick=()=>paymentKind(true);
$('paymentAmount').oninput=paymentPreview;
$('removePerson').onclick=()=>removeRecipient(editingPerson);
personForm.onsubmit=async event=>{
 event.preventDefault();
 if(personBusy)return;
 const error=$('personError'),a=editingPerson,action=personAction;
 const request={name:a.name,action,version};
 if(pending||conflict){error.textContent=conflict?'Обнови страницу перед сохранением.':'Дождись сохранения изменений.';return}
 if(action==='payment'){
  const amount=cents($('paymentAmount').value);
  if(!amount||!$('paymentDay').value){error.textContent='Укажи дату и положительную сумму с точностью до копейки.';return}
  if(refunding&&amount>a.paid){error.textContent='Сумма возврата превышает внесённую сумму.';return}
  Object.assign(request,{amount:refunding?-amount:amount,day:$('paymentDay').value,note:$('paymentNote').value.trim()})
 }else{
  const name=$('personName').value.trim().replace(/\s+/gu,' ');
  if(!name){error.textContent='Введи имя получателя.';return}
  request.display=$('displayName').value.trim().replace(/\s+/gu,' ')||name;
  if(name===a.name&&request.display===personalName(a.name)){personDialog.close();return}
  if([...recipientNames].some(n=>n!==a.name&&n.toLocaleLowerCase('ru')===name.toLocaleLowerCase('ru'))){
   error.textContent='Такое имя уже есть.';return
  }
  request[action==='create'?'name':'newName']=name
 }
 personBusy=true;personForm.inert=true;error.textContent='Сохраняю…';
 try{
  const result=await fetch('/api/people',{method:'POST',headers:requestHeaders,body:JSON.stringify(request),cache:'no-store',signal:AbortSignal.timeout(10000)});
  if(result.status===409){
   conflict=true;error.textContent='Данные изменились в другой вкладке. Закрой окно и обнови страницу.';
   status('error','Есть другая версия','Обнови страницу и проверь платежи перед повторным вводом.');return
  }
  if(!result.ok){error.textContent='Запись отклонена. Проверь имя, дату и сумму.';return}
  const data=await result.json();
  version=data.version;payments=data.payments;profiles=data.profiles||profiles;
  if(action==='rename'&&request.newName!==a.name){
   for(const o of a.items)info(o).who=request.newName;
   if(filterWho===a.name)filterWho=request.newName
  }
  if(action!=='payment'){
   recipientNames.clear();
   for(const name of data.recipients)recipientNames.add(name);
   for(const node of document.querySelectorAll('.recipient-picker'))if(node.names===recipientNames)node.fill();
   refreshLogistics()
  }else renderPeople();
  personDialog.close();
  status('ok','Сохранено на сервере');
  notify(action==='payment'?(request.amount>0?'Взнос записан':'Возврат записан')+' · '+byn(Math.abs(request.amount)):'Список пользователей обновлён')
 }catch{error.textContent='Нет подтверждения записи. Обнови страницу и проверь данные перед повтором.'}
 finally{personBusy=false;personForm.inert=false}
};
