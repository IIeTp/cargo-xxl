function showCreditLinks(o){
 const box=$('detailRefunds'),parts=creditParts(o);
 box.hidden=!parts.length;
 box.replaceChildren();
 for(const part of parts){
  const credit=transactions.get(part.credit);
  const edit=el('button'),text=el('span','',part.full?'Полный возврат':'Частичный возврат');
  text.append(el('small','',formatDay(credit.date)+' · Изменить'));
  edit.append(text,el('b','','+'+byn(part.share)));
  edit.setAttribute('aria-haspopup','dialog');
  edit.onclick=()=>openRefund(credit);
  box.append(edit)
 }
}

function openRefund(credit){
 const dialog=$('refundDialog'),rows=$('refundRows'),search=$('refundSearch'),chosenOnly=$('refundChosen');
 const save=$('refundSave'),cancel=$('refundCancel'),error=$('refundError'),confirm=$('refundConfirm');
 if(dialog.open||credit.byn<=0||credit.refundOf!=null)return;
 const revision=version,selected=new Map(),initial=credit.shares||new Map();
 let busy=false,only=false,limit=30;
 $('refundSource').textContent=[bankLabel(credit),formatDay(credit.date),bankAmount(credit)].filter(Boolean).join(' · ');
 $('refundTotal').textContent=byn(credit.byn);
 search.value='';confirm.checked=false;
 const candidates=[];
 for(const o of actual){
  const original=initial.get(o.id),other=creditParts(o).filter(x=>x.credit!==credit.id);
  const finalized=other.some(x=>x.full);
  if(!original&&(refunds.has(debitOf(o)?.id)||finalized))continue;
  const price=valueOfOrder(o),previous=other.reduce((sum,x)=>sum+x.share,0);
  const remaining=price===null?null:Math.max(0,price-other.reduce((sum,x)=>sum+(x.full?0:x.share),0));
  const text=[orderSearchText(o),whoKey(o),loadFor(o)?.name,formatDay(o.date.slice(0,10)),
   byn(price),yuan(o.amount)].join(' ').toLocaleLowerCase('ru');
  const rank=original?0:o.stage==='refunded'?1:remaining===credit.free||o.amount===credit.cny?2:
   bankShop(credit)===(o.market||'pdd')?3:4;
  const entry={o,remaining,previous,finalized,text,rank};
  if(original)selected.set(o.id,{entry,full:original.full,value:money(original.share)});
  candidates.push(entry)
 }
 candidates.sort((a,b)=>a.rank-b.rank||b.o.date.localeCompare(a.o.date));
 function money(n){return n?(n/100).toFixed(2).replace('.',','):''}
 function used(){return [...selected.values()].reduce((sum,part)=>sum+cents(part.value),0)}
 function update(){
  const total=used(),left=credit.byn-total,clearing=!!initial.size&&!selected.size;
  let problem='',changed=selected.size!==initial.size;
  for(const [id,part] of selected){
   const amount=cents(part.value),old=initial.get(id);
   const exceeds=!part.full&&part.entry.remaining!==null&&amount>part.entry.remaining;
   if(!amount)problem='Введи для каждой покупки сумму больше нуля с точностью до копейки.';
   else if(exceeds)problem='Частичный возврат больше остатка цены товара. Проверь сумму или выбери полный возврат.';
   if(!old||old.share!==amount||old.full!==part.full)changed=true;
   part.input?.setAttribute('aria-invalid',String(!amount||exceeds))
  }
  chosenOnly.textContent='Выбрано · '+selected.size;
  chosenOnly.disabled=!selected.size;
  chosenOnly.setAttribute('aria-pressed',String(only));
  $('refundUsed').textContent=byn(total);
  $('refundLeftLabel').textContent=left<0?'Превышение':'Свободно';
  $('refundLeft').textContent=byn(Math.abs(left));
  $('refundLeft').classList.toggle('over',left<0);
  $('refundClear').hidden=!clearing;
  $('refundHint').hidden=clearing;
  error.textContent=left<0?'Уменьши суммы на '+byn(-left)+'.':problem;
  save.disabled=busy||!changed||!!error.textContent||clearing&&!confirm.checked;
  save.textContent=clearing?'Отвязать покупки':initial.size?'Сохранить изменения':'Сохранить возврат'
 }
 function inputs(row,part){
  const editor=el('div','refund-entry'),amount=el('input'),mode=el('select');
  const title=part.entry.o.title;
  amount.inputMode='decimal';amount.value=part.value;amount.placeholder='Сумма';
  amount.setAttribute('aria-label','Возврат в BYN · '+title);
  mode.setAttribute('aria-label','Вид возврата · '+title);
  const kind=part.full?'full':'partial';
  mode.append(optionFor('partial','Частичный',kind),optionFor('full','Полный',kind));
  mode.disabled=part.entry.finalized;
  part.input=amount;
  amount.oninput=()=>{part.value=amount.value;update()};
  amount.onblur=()=>{if(cents(part.value))amount.value=part.value=money(cents(part.value))};
  mode.onchange=()=>{part.full=mode.value==='full';update()};
  const field=el('span','refund-amount');
  field.append(amount,el('small','','BYN'));
  editor.append(field,mode);row.append(editor)
 }
 function render(entry){
  const {o,previous,remaining}=entry;
  const row=el('div','refund-row'),label=el('label'),check=el('input'),text=el('span');
  const selectedPart=selected.get(o.id);
  check.type='checkbox';check.checked=!!selectedPart;
  check.setAttribute('aria-label',o.title);
  text.append(el('strong','',o.title));
  const description=[o.variant,whoKey(o)].filter(Boolean).join(' · ');
  if(description)text.append(el('small','',description));
  text.append(el('small','',[o.tracking,shopReference(o)].filter(Boolean).join(' · ')));
  if(previous)text.append(el('small','','Уже возвращено '+byn(previous)));
  const price=el('span','refund-value',valueOfOrder(o)===null?'Без цены':byn(valueOfOrder(o)));
  if(o.amount!==null)price.append(el('small','',yuan(o.amount)));
  price.append(el('small','',formatDay(o.date.slice(0,10))));
  label.append(check,parcelImage(o),text,price);
  row.append(label);
  row.classList.toggle('selected',!!selectedPart);
  if(selectedPart)inputs(row,selectedPart);
  check.onchange=()=>{
   confirm.checked=false;
   row.classList.toggle('selected',check.checked);
   if(check.checked){
    const available=Math.max(0,credit.byn-used());
    const part={entry,full:!entry.finalized&&o.stage==='refunded',value:money(Math.min(available,remaining??available))};
    selected.set(o.id,part);inputs(row,part);
    row.scrollIntoView({block:'nearest'})
   }else{
    selected.delete(o.id);row.querySelector('.refund-entry').remove();
    if(only){if(!selected.size)only=false;draw()}
   }
   update()
  };
  return row
 }
 function draw(){
  const query=search.value.trim().toLocaleLowerCase('ru');
  const matching=candidates.filter(({text,o})=>(!only||selected.has(o.id))&&text.includes(query));
  rows.replaceChildren(...matching.slice(0,limit).map(render));
  if(!matching.length)rows.append(el('p','dim',only?'Нет выбранных покупок.':query?'Покупки не найдены.':'Нет покупок для привязки.'));
  if(matching.length>limit){
   const more=el('button','wide','Показать ещё');
   more.onclick=()=>{limit+=30;draw()};rows.append(more)
  }
 }
 search.oninput=()=>{rows.scrollTop=0;limit=30;draw()};
 chosenOnly.onclick=()=>{only=!only;search.value='';search.oninput();update()};
 confirm.onchange=update;
 cancel.onclick=()=>dialog.close();
 dialog.oncancel=e=>{if(busy)e.preventDefault()};
 save.onclick=async()=>{
  if(save.disabled||busy)return;
  if(pending){error.textContent='Дождись сохранения изменений.';return}
  if(conflict||revision!==version){error.textContent='Данные изменились. Обнови страницу.';return}
  const items=Array.from(selected,([id,part])=>({id,share:cents(part.value),full:part.full}));
  busy=dialog.inert=save.disabled=true;
  save.textContent='Сохраняю…';
  try{
   await postAccount('refund',{version:revision,credit:credit.id,items});
   location.replace(items.length?'/#statement-refunds':'/#statement-credits');
   location.reload()
  }catch(err){
   busy=dialog.inert=false;
   if(err.message==='409')conflict=true;
   update();
   error.textContent=conflict?'Данные изменились. Обнови страницу и проверь возврат.':
    err.message==='422'?'Проверь суммы и уже привязанные возвраты.':'Сервер не подтвердил сохранение. Обнови страницу и проверь возврат.'
  }
 };
 dialog.onclose=()=>{
  rows.replaceChildren();search.oninput=chosenOnly.onclick=cancel.onclick=confirm.onchange=save.onclick=dialog.oncancel=dialog.onclose=null
 };
 draw();update();dialog.showModal();rows.scrollTop=0
}
