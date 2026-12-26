function recipientAvatar(name,avatar=el('span','avatar')){
 avatar.setAttribute('aria-hidden','true');
 avatar.textContent=name?Array.from(name)[0].toLocaleUpperCase('ru'):'?';
 avatar.dataset.color=name?name.codePointAt(0)%7%4:'none';
 return avatar
}
// The extension hands off the order list to this page. Only Cargo XXL sees names.
const recipientNames=new Set(initialState.recipients||[]);
for(const entry of Object.values(saved))if(entry.who?.trim())recipientNames.add(entry.who.trim());
const newRecipient='\u0001'; // Control characters are not valid recipient names.
function recipientName(value,names){
 const text=value.trim().replace(/\s+/gu,' ');
 if(!text||/[\x00-\x1f\x7f]/.test(text))return null;
 const key=text.toLocaleLowerCase('ru');
 return [...names].find(n=>n.toLocaleLowerCase('ru')===key)||text
}
function rememberRecipient(name,names){
 if(!name||names.has(name))return;
 names.add(name);
 for(const node of document.querySelectorAll('.recipient-picker')){
  if(node.names===names)node.fill()
 }
}
function recipientPicker(label,current,onPick,names=recipientNames){
 const box=el('div','recipient-picker'),select=el('select'),line=el('div','recipient-entry'),input=el('input');
 const button=el('button','link','Добавить');
 button.type='button';line.hidden=true;
 select.setAttribute('aria-label',label);
 input.type='text';input.autocomplete='off';input.maxLength=64;
 input.placeholder='Имя';input.setAttribute('aria-label','Новое имя · '+label);
 line.append(input,button);box.append(select,line);
 const option=(text,value)=>{const o=el('option','',text);o.value=value;return o};
 function choose(value){
  const match=Array.from(select.options).find(o=>o.value===value);
  if(match)match.selected=true
 }
 function fill(){
  const previous=select.options.length?select.value:current;
  select.replaceChildren(option('Не назначен',''),option('+ Новый получатель',newRecipient),
   ...[...names].sort((a,b)=>a.localeCompare(b,'ru')).map(n=>option(n,n)));
  choose(previous)
 }
 function set(name){
  if(current!==name){line.hidden=true;input.value=''}
  current=name;
  if(line.hidden&&select.value!==name)choose(name)
 }
 function accept(){
  const name=recipientName(input.value,names);
  if(!name){
   input.setCustomValidity('Введи имя получателя');input.reportValidity();input.focus();return false
  }
  rememberRecipient(name,names);
  line.hidden=true;input.value='';set(name);onPick(name);return true
 }
 box.names=names;box.fill=fill;fill();
 select.onchange=()=>{
  line.hidden=select.value!==newRecipient;
  if(!line.hidden){input.focus();return}
  current=select.value;input.value='';onPick(current)
 };
 button.onclick=accept;
 input.oninput=()=>input.setCustomValidity('');
 input.onkeydown=e=>{
  if(e.key==='Enter'){e.preventDefault();accept()}
  if(e.key==='Escape'){e.preventDefault();e.stopPropagation();line.hidden=true;set(current);select.focus()}
 };
 return {box,set,finish:()=>line.hidden||accept(),
  draft:()=>line.hidden?null:input.value,
  restore:text=>{if(text!=null){choose(newRecipient);line.hidden=false;input.value=text}}
 }
}

// Cards carry only the label. The shared picker owns the list and any draft,
// even if a resize or filter unmounts the card while the dialog is open.
function setOrderRecipient(button,o){
 const name=whoKey(o),label=name||'Без получателя';
 button.disabled=delivered(o);
 button.title=label;
 button.setAttribute('aria-label','Получатель · '+label+' · '+o.title);
 button.querySelector('.owner-name').textContent=label;
}
function orderRecipient(onSelect){
 const button=el('button','order-recipient');
 button.type='button';
 button.setAttribute('aria-haspopup','dialog');
 button.setAttribute('aria-controls','ownerSheet');
 button.append(el('span','owner-name'));
 button.onclick=onSelect;
 return button
}

// A single versioned write covers every editable selection, even across filters.
const openRecipients=(()=>{
 const dialog=$('ownerSheet'),change=$('assignOwner');
 const form=$('ownerForm'), list=$('ownerList'), nameInput=$('ownerName'), accept=$('saveOwner'), error=$('ownerError');
 const search=$('ownerSearch');
 let batch=[],choice=null,busy=false,single=false;
 const viewport=window.visualViewport;
 // The editor is the last option. Only scroll its own list, never the product
 // or the page behind the dialog, and leave the full focus ring visible.
 function revealNewOwner(){
  const choices=list.parentElement;
  choices.scrollTop=choices.scrollHeight
 }
 function fitOwners(){
  if(!dialog.open||!viewport)return;
  // Keep the action and current input above the phone keyboard, even when
  // only the visual viewport shrinks. Leave pinch zoom to the browser.
  const keyboard=viewport.scale===1?Math.max(0,innerHeight-viewport.height):0;
  dialog.style.setProperty('--owner-keyboard',keyboard+'px');
  dialog.style.setProperty('--owner-bottom',Math.max(0,keyboard-viewport.offsetTop)+'px');
  if(document.activeElement===nameInput)revealNewOwner()
 }
 viewport?.addEventListener('resize',fitOwners);
 viewport?.addEventListener('scroll',fitOwners);
 const normalize=s=>s.trim().toLocaleLowerCase('ru').replaceAll('ё','е');
 function filterNames(){
  const q=normalize(search.value);
  for(const row of list.children){
   const radio=row.querySelector('input[type=radio]');
   row.hidden=!!q&&radio.value!==newRecipient&&!row.dataset.search.includes(q);
   if(row.hidden&&radio.checked){radio.checked=false;choice=null;previewOwner()}
  }
  list.parentElement.scrollTop=0
 }
 search.oninput=filterNames;
 const target=()=>choice===newRecipient?recipientName(nameInput.value,recipientNames):choice;
 const changed=name=>name===null?[]:batch.filter(o=>whoKey(o)!==name);
 function previewOwner(){
  const name=target(),count=changed(name).length;
  accept.disabled=!count||busy||conflict;
  accept.textContent=count?(name?'Назначить':'Снять назначение')+(single?'':' · '+count):'Назначить';
  if(!single&&name!==null&&!count)accept.textContent=name?'Уже назначен':'Уже без получателя';
  error.textContent=conflict?'Данные изменились. Обнови страницу.':''
 }
 function option(value,title,amount){
  const row=el('label','owner-row'),radio=el('input');
  radio.type='radio';radio.name='owner';radio.value=value;
  const avatar=value===newRecipient?el('span','avatar','+'):recipientAvatar(value);
  if(!value)avatar.innerHTML='<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="9" cy="8" r="3.5"/><path d="M2.5 20v-1a6 6 0 0 1 6-5h1a6 6 0 0 1 6 5v1M16 8h6"/></svg>';
  const content=el('span','owner-text',title);
  if(amount)content.append(el('small','',single?'Сейчас':('Из выбранных · '+amount)));
  if(value&&value!==newRecipient&&personalName(value)!==value)content.append(el('small','',personalName(value)));
  row.dataset.search=normalize(title+' '+(value?personalName(value):''));
  radio.checked=choice===value;
  row.append(avatar,content,radio);
  radio.onchange=()=>{
   choice=value;
   nameInput.hidden=choice!==newRecipient;
   if(!nameInput.hidden){
    nameInput.focus({preventScroll:true});
    revealNewOwner()
   }
   previewOwner()
  };
  if(value===newRecipient){
   // Keep the text field alongside the label so it never activates the radio.
   const entry=el('div','owner-new');
   radio.setAttribute('aria-label',title);
   entry.append(row,nameInput);
   list.append(entry)
  }else list.append(row)
 }
 function openOwners(order){
  if(dialog.open||busy)return;
  single=!!order;
  const all=single?[order]:orders.filter(o=>o.selected);
  if(!all.length)return;
  batch=all.filter(o=>!cancelledImport(o)&&!delivered(o));
  choice=single?whoKey(order):null;
  search.hidden=recipientNames.size<6||!batch.length;search.value='';
  nameInput.value='';nameInput.hidden=true;
  const counts=new Map();
  for(const o of batch)counts.set(whoKey(o),(counts.get(whoKey(o))||0)+1);
  list.replaceChildren();
  for(const name of [...recipientNames].sort((a,b)=>a.localeCompare(b,'ru')))option(name,name,counts.get(name));
  option('','Без получателя',counts.get(''));
  option(newRecipient,'Новый получатель');
  const photos=$('ownerPhotos');photos.replaceChildren();
  for(const o of all.slice(0,3))photos.append(parcelImage(o));
  const hidden=single?0:all.filter(o=>!shownSet.has(o)).length,locked=all.length-batch.length;
  $('ownerCount').textContent=single?order.title:'Выбрано · '+all.length;
  $('ownerPrices').textContent=selectedAmount(all);
  $('ownerLimit').textContent=[hidden?'Скрыто фильтром · '+hidden+'.':'',locked?'Без изменений · '+locked+'. В доставленных грузах и у заказов без суммы получатель недоступен.':''].filter(Boolean).join(' ');
  $('ownerPrices').hidden=!batch.length;
  list.inert=!batch.length;
  previewOwner();
  openPanel(dialog);fitOwners();list.parentElement.scrollTop=0;
  if(single)list.querySelector('input:checked')?.scrollIntoView?.({block:'nearest'})
 }
 nameInput.oninput=previewOwner;
 dialog.querySelector('.dismiss-owner').onclick=()=>closePanel(dialog);
 dialog.oncancel=e=>{e.preventDefault();if(!busy)closePanel(dialog)};
 if(panelHistory)window.addEventListener('popstate',()=>{
  if(!dialog.open)return;
  if(busy)panelHistory.pushState({viewerId,panel:dialog.id},'');
  else dialog.close()
 });
 change.onclick=()=>openOwners();
 form.onsubmit=async e=>{
  e.preventDefault();
  const who=target(),items=changed(who);
  if(!items.length||busy)return;
  if(conflict||pending){error.textContent=conflict?'Обнови страницу перед сохранением.':'Дождись сохранения изменений.';return}
  pending=busy=form.inert=true;accept.textContent='Сохраняю…';error.textContent='';
  const changes=Object.fromEntries(items.map(o=>[o.id,{...info(o),who}]));
  try{
   const result=await putStateChanges(changes);
   rememberRecipient(who,recipientNames);
   for(const o of items){
    info(o).who=who;
    confirmed[o.id]=changes[o.id]
   }
   recalculate();
   if(!single)clearOrderSelection();
   refreshSavedState(result);
   closePanel(dialog);
   notify((who?'Получатель назначен':'Назначение снято')+' · '+items.length)
  }catch(e){
   error.textContent=conflict?'Данные изменились. Обнови страницу.':
    e.message==='422'?'Проверь имя и доступность выбранных покупок.':'Нет подтверждения записи. Проверь подключение.';
   accept.textContent='Повторить';accept.disabled=conflict
  }finally{pending=busy=form.inert=false}
 };
 return openOwners
})();
// The open card is reused as the user pages between purchases.
const detailOwner=orderRecipient(()=>openRecipients(currentOrder));
detailOwner.id='detailOwner';
$('detailZoom').after(detailOwner);
