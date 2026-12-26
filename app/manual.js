const openManual=(()=>{
const modal=$('mp'), pick=$('mpPick'), form=$('mpForm'), choices=$('mpChoices'), scroll=modal.querySelector('.mp-scroll');
const icons={
 card:'M4 5h16q2 0 2 2v10q0 2-2 2H4q-2 0-2-2V7q0-2 2-2M2 10h20M6 15h4',
 close:'M6 6l12 12M6 18 18 6', plus:'M5 12h14M12 5v14', minus:'M5 12h14',
 down:'m6 9 6 6 6-6', check:'m4 12 5 5L20 6',
 parcel:'M21 11V7L12 2 3 7v10l9 5 3-1.6M3 7l9 5 9-5M12 12v10M7.5 4.5l9 5M19 14v8m-4-4h8',
 box:'M3 7 12 2l9 5v10l-9 5-9-5zM3 7l9 5 9-5M12 12v10M7.5 4.5l9 5',
 scan:'M8 3H4a1 1 0 0 0-1 1v4m13-5h4a1 1 0 0 1 1 1v4M3 16v4a1 1 0 0 0 1 1h4m8 0h4a1 1 0 0 0 1-1v-4M7 8v8m3-8v8m4-8v8m3-8v8',
 truck:'M5 17H2V5h13v12H9m6-9h4l3 5v4h-1m-6 0h2M9 17a2.25 2.25 0 1 1-4.5 0 2.25 2.25 0 1 1 4.5 0M21 17a2.25 2.25 0 1 1-4.5 0 2.25 2.25 0 1 1 4.5 0',
 calendar:'M5 5h14q2 0 2 2v12q0 2-2 2H5q-2 0-2-2V7q0-2 2-2M7 3v4m10-4v4M3 11h18',
 image:'M17 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-8M3 16l5-5 5 5 3-3 5 5M20 2v6m-3-3h6',
 bill:'M5 3l2 1.5L9.5 3 12 4.5 14.5 3 17 4.5 19 3v18l-2-1.5-2.5 1.5-2.5-1.5L9.5 21 7 19.5 5 21zM9 9h6m-6 4h6',
 settings:'M3 7h3m4 0h11M3 17h11m4 0h3M10 7a2 2 0 1 1-4 0 2 2 0 1 1 4 0M18 17a2 2 0 1 1-4 0 2 2 0 1 1 4 0',
 trash:'M3 6h18M9 6V3h6v3m-10 0 1 13q0 2 2 2h8q2 0 2-2l1-13M10 10v7m4-7v7',
 link:'M10 14a5 5 0 0 0 7 0l4-4a5 5 0 0 0-7-7l-2 2m2 5a5 5 0 0 0-7 0l-4 4a5 5 0 0 0 7 7l2-2'
};
function icon(key){
 const s=document.createElementNS('http://www.w3.org/2000/svg','svg'),p=document.createElementNS(s.namespaceURI,'path');
 s.setAttribute('class','mp-svg');s.setAttribute('viewBox','0 0 24 24');s.setAttribute('aria-hidden','true');
 p.setAttribute('d',icons[key]);s.append(p);return s
}
const decorate=root=>root.querySelectorAll('i[data-i]').forEach(i=>i.replaceWith(icon(i.dataset.i)));
decorate(modal);decorate(pick);
const track=$('mpTrack'),carrier=$('mpCarrier'),load=$('mpLoad'),stage=$('mpStage'),date=$('mpDate'),store=$('mpMarket');
const matchView=$('mpMatch'), submit=$('mpCreate'), warning=$('mpWarning');
const blank=()=>({id:'',name:'',variant:'',price:'',cost:'',weight:'',qty:'1',who:'',url:'',urlPhoto:''});
const btn=(text,handler,cls='')=>{const b=el('button',cls,text);b.type='button';b.onclick=handler;return b};
const cents=t=>{if(!/^\d{1,9}([.,]\d{0,2})?$/.test(t.trim()))return null;const [a,b='']=t.trim().split(/[.,]/);return Number(a)*100+Number(b.padEnd(2,'0'))};
const number=(n,c='')=>(n/100).toLocaleString('ru-RU',{minimumFractionDigits:2,maximumFractionDigits:2})+(c?' '+c:'');
const validUrl=s=>{
 if(!s.startsWith('https://')||/[\s\\]/.test(s))return false;
 try{const u=new URL(s);return u.hostname&&!u.username&&!u.password}catch{return false}
};
const qtyOf=r=>/^\d{1,4}$/.test(r.qty)&&Number(r.qty)>0?Number(r.qty):null;
const amount=r=>cents(r.price)===null||qtyOf(r)===null?null:qtyOf(r)*cents(r.price);
const today=()=>new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'}).format(new Date());
const list=$('mpList'),delivery=$('mpDelivery'),logistics=$('mpLogistics'),purchase=$('mpPurchase');
const small=window.matchMedia?.('(max-width:760px)');
const extras=new Set();
let rows=[],active=0,attached='',manualStage=false,beforeMatch,fromLoad=0;
let startPoint='',lastTab=null,scanFrom='',mpEditing=null,busy=false;
const paymentButton=$('mpPayment');
let debits=[],payment=null,portion=0,shares=[];
const itemCost=(row,i)=>payment?shares[i]??null:cents(row.cost);
const attachment=()=>matches(track.value).filter(o=>!mpEditing?.includes(o));
function summarize(){
 const totals=$('mpTotal'),main=totals.querySelector('b');
 const byn=rows.map(itemCost).filter(n=>n!==null);
 const cny=rows.map(amount).filter(n=>n!==null);
 const total=(a,u)=>a.length?number(a.reduce((s,n)=>s+n,0),u):'Без цены';
 const n=Math.max(byn.length,cny.length);
 totals.querySelector('small').textContent=n&&n<rows.length?'Учтено '+n+' из '+rows.length+' поз.':'Товары без доставки';
 main.textContent=byn.length>=cny.length?total(byn,'BYN'):total(cny,'¥');
 main.nextElementSibling.textContent=byn.length===rows.length&&cny.length===rows.length?total(cny,'¥'):'';
 $('mpCount').textContent=rows.length
}
function hideWarning(){
 warning.hidden=true;
 for(const node of modal.querySelectorAll('[aria-invalid]'))node.removeAttribute('aria-invalid')
}
function fail(text,input){
 warning.hidden=false;warning.textContent=text;
 if(input){
  if(logistics.contains(input))showDelivery(true);
  if(input.closest('details'))input.closest('details').open=true;
  input.setAttribute('aria-invalid','true');input.focus({preventScroll:true});input.scrollIntoView({block:'center'})
 }
 return false
}
function photoImage(alt){
 const img=el('img');img.alt=alt;img.referrerPolicy='no-referrer';img.decoding='async';return img
}
function portrait(row,button=null){
 const box=button||el('span','mp-thumb'),src=row.urlPhoto;
 const fallback=()=>{
  const ph=el('span','mp-empty');
  ph.append(icon(button?'image':'box'));
  if(button)ph.append(src?'Заменить фото':'Фото по ссылке');
  return ph
 };
 if(!src){box.append(fallback());return box}
 const img=photoImage(row.name||'Фото товара');
 img.onerror=()=>box.replaceChildren(fallback());
 img.src=src;box.append(img);
 if(button){const camera=el('span','mp-camera');camera.append(icon('link'),el('span','','Фото по ссылке'));box.append(camera)}
 return box
}
function openPick(title){
 $('mpPickTitle').textContent=title;choices.replaceChildren();
 pick.scrollTop=0;
 if(!pick.open)pick.showModal()
}
pick.querySelector('.mp-header button').onclick=()=>pick.close();

// Only suggest a portion. A selection is committed together with the parcel.
function basket(){
 const weights=rows.map(amount);
 if(!weights.every(n=>n>0&&n<=999999999))return null;
 const sum=weights.reduce((a,b)=>a+b,0);
 return {weights,sum,fees:[withPaymentFee(sum),weights.reduce((s,n)=>s+withPaymentFee(n),0)]}
}
function allocation(value){
 if(rows.length===1)return [value];
 const goods=basket();
 if(!goods||goods.sum>2147483647)return [];
 const parts=splitMoney(value,goods.weights);
 return parts.every(n=>n>0)?parts:[]
}
function refreshShares(){
 shares=payment?allocation(portion):[];
 paymentButton.hidden=!debits.length;
 paymentButton.dataset.linked=String(!!payment);
 $('mpPaymentText').textContent=payment?
  (portion<-payment.r.byn?'Доля · ':'')+byn(portion):'Без пары · '+debits.length
}
function setPayment(debit,value){
 payment=debit;portion=value;pick.close();renderRows()
}
function choosePortion(debit){
 openPick('Сумма на посылку');
 const {r,left,cny,others}=debit,goods=basket();
 const info=el('div','mp-debit-info');
 info.append(el('span','',formatDay(r.date)+' · Платёж № '+r.id),el('b','',byn(-r.byn)+' · '+bankAmount(r)));
 if(r.fee)info.append(el('small','','Комиссия по выписке · '+byn(r.fee)));
 if(others.length){
  info.append(el('span','','Уже распределено · '+byn(-r.byn-left)),el('strong','','Доступно · '+byn(left)));
  const names=[...new Set(others.map(o=>o.tracking||o.title))];
  info.append(el('small','',names.slice(0,3).join(' · ')+(names.length>3?' и ещё '+(names.length-3):'')))
 }
 const input=el('input');input.id='mpPortion';input.type='text';input.inputMode='decimal';input.maxLength=12;input.autocomplete='off';
 const label=el('label');label.append(el('span','mp-label','На эту посылку, BYN'),input);
 const actions=el('div','mp-portion-tools'),note=el('div','mp-portion-note');
 note.setAttribute('role','status');
 const apply=btn('Привязать платёж',()=>setPayment(debit,cents(input.value)),'main mp-full');
 function update(){
  const n=cents(input.value);
  const problem=!n?'Введи сумму больше нуля.':n>left?'Доступно только '+byn(left)+'.':
   n>2147483647?'Слишком большая сумма.':!allocation(n).length?
    (!goods?'Укажи цену в юанях для каждого товара.':'Проверь цены и сумму для распределения по товарам.'):'';
  apply.disabled=!!problem;
  for(const b of actions.children)b.setAttribute('aria-pressed',String(Number(b.dataset.value)===n));
  note.dataset.error=String(!!problem);
  note.textContent=problem||(n===left?'Если платёж общий, укажи только долю этой посылки.':'Для других посылок останется '+byn(left-n)+'.');
  if(!problem&&rows.length>1)note.append(' Разделим по стоимости товаров в юанях.')
 }
 const use=n=>{input.value=moneyInput(n);update()};
 const shortcut=(title,n)=>{
  const b=btn(title,()=>use(n));
  b.dataset.value=n;actions.append(b)
 };
 const fee=goods&&goods.sum<cny&&goods.fees.includes(cny);
 let suggested=left;
 if(goods&&goods.sum<cny&&!fee){
  suggested=splitMoney(left,[goods.sum,cny-goods.sum])[0];
  if(suggested>0&&suggested<left)shortcut('По цене · '+yuan(goods.sum),suggested)
 }
 shortcut(others.length?'Весь остаток':'Весь платёж',left);
 if(fee)info.append(el('small','','Сумма совпадает с учётом комиссии 3%'));
 const typed=rows.map(row=>cents(row.cost));
 if(!payment&&typed.every(n=>n>0)){
  const entered=typed.reduce((a,b)=>a+b,0);
  if(entered<=left)suggested=entered
 }
 use(debit===payment?portion:suggested);
 input.oninput=update;
 input.onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();if(!apply.disabled)apply.click()}};
 choices.append(info,label,actions,note,apply,btn('Выбрать другой платёж',chooseDebit,'mp-full mp-link-action'));
 if(payment)choices.append(btn('Отвязать платёж',()=>setPayment(null,0),'mp-full mp-link-action'))
}
function chooseDebit(){
 openPick('Платёж из выписки');
 const search=el('input'),options=el('div','mp-pick-list'),goods=basket();
 search.type='search';search.placeholder='Дата, магазин или сумма';search.setAttribute('aria-label','Найти платёж');
 const clean=s=>s.replace(/\s/g,'').replaceAll('.',',');
 const ranked=debits.map(d=>{
  const {r,left,cny}=d;
  const hint=goods?.sum===cny?'Совпадает сумма':goods?.fees.includes(cny)?'Возможно, +3%':'';
  const day=formatDay(r.date),local=byn(-r.byn),foreign=bankAmount(r),shop=bankLabel(r);
  const rank=(hint?2:0)+(r.date===date.value?1:0);
  return {d,rank,hint,day,local,foreign,shop,match:clean([day,shop,local,foreign,byn(left),'№'+r.id].join('|').toLowerCase())}
 }).sort((a,b)=>b.rank-a.rank||b.d.r.date.localeCompare(a.d.r.date)||b.d.r.id-a.d.r.id);
 function filter(){
  const q=clean(search.value.toLowerCase());
  options.replaceChildren();options.scrollTop=0;
  const results=ranked.filter(x=>x.match.includes(q));
  if(!results.length)options.append(el('p','','Нет списаний по этому запросу.'));
  let offset=0;
  function more(){
   for(const {d,hint,day,local,foreign,shop} of results.slice(offset,offset+40)){
    const b=btn('',()=>choosePortion(d),'mp-choice mp-debit');
    b.setAttribute('aria-pressed',String(d===payment));
    const meta=el('span'),prices=el('span');
    meta.append(el('b','',day),el('small','','№ '+d.r.id+(shop?' · '+shop:'')));
    prices.append(el('b','',local),el('small','',foreign));
    b.append(meta,prices);
    if(d.others.length||hint)b.append(el('span','mp-debit-hint',d.others.length?'Осталось '+byn(d.left):hint));
    options.append(b)
   }
   offset+=40;
   if(offset<results.length){
    const next=btn('Показать ещё',()=>{next.remove();more()},'mp-link-action');
    options.append(next)
   }
  }
  more()
 }
 search.oninput=filter;
 choices.append(search,options);
 filter()
}
paymentButton.onclick=()=>payment?choosePortion(payment):chooseDebit();
function choosePhoto(row,source=''){
 openPick('Фото товара');
 const label=el('label'),url=el('input');url.maxLength=2048;
 url.type='url';url.inputMode='url';url.placeholder='https://…';url.autocomplete='off';url.spellcheck=false;
 url.value=source||row.urlPhoto;url.setAttribute('autocapitalize','off');url.setAttribute('aria-describedby','mpPhotoHint');
 label.append(el('span','mp-label','Ссылка на изображение'),url);
 const preview=el('div','mp-preview'),note=el('div','mp-photo-hint');
 note.id='mpPhotoHint';note.setAttribute('role','status');
 let approved=null,delay,timeout,pending;
 const clear=()=>{
  clearTimeout(delay);clearTimeout(timeout);
  if(pending){pending.onload=pending.onerror=null;pending.removeAttribute('src');pending=null}
 };
 pick.addEventListener('close',clear,{once:true});
 const select=remote=>{
  row.urlPhoto=remote;
  if(source&&remote===source&&row.url.trim()===source)row.url='';
  pick.close();renderRows()
 };
 const use=btn('Применить фото',()=>{if(approved)select(approved)},'main mp-full');
 function message(text,state=''){
  preview.dataset.state=state;
  preview.setAttribute('aria-busy',String(state==='loading'));
  note.dataset.state=state;note.textContent=text;
  url.setAttribute('aria-invalid',String(state==='error'))
 }
 function placeholder(text){
  const ph=el('span','mp-empty');ph.append(icon('image'),text);preview.replaceChildren(ph)
 }
 function show(remote){
  clear();approved=null;use.disabled=true;
  if(!remote){placeholder('Здесь появится фото');message('Вставь прямую ссылку на изображение.');return}
  if(!validUrl(remote)){
   placeholder('Проверь ссылку');message('Нужна прямая ссылка на изображение с https://','error');return
  }
  placeholder('Загружаю фото…');message('Проверяю изображение…','loading');
  delay=setTimeout(()=>{
   if(!pick.open||!preview.isConnected)return;
   const img=photoImage('Предпросмотр фото товара');pending=img;
   const failPreview=text=>{
    if(pending!==img)return;
    clear();placeholder('Фото недоступно');message(text,'error')
   };
   img.onerror=()=>failPreview('Не удалось открыть фото. Скопируй адрес самой картинки в браузере.');
   img.onload=()=>{
    if(pending!==img||!pick.open||!preview.isConnected)return;
    if(!img.naturalWidth||!img.naturalHeight)return failPreview('Не получилось прочитать изображение.');
    clearTimeout(timeout);pending=null;img.onload=img.onerror=null;
    preview.replaceChildren(img);
    approved=remote;use.disabled=false;
    message('Фото по ссылке · '+img.naturalWidth+' × '+img.naturalHeight+' пикс.','ready')
   };
   timeout=setTimeout(()=>failPreview('Фото загружается слишком долго. Проверь ссылку и попробуй снова.'),12000);
   img.src=remote
  },300)
 }
 url.oninput=()=>show(url.value.trim());
 url.onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();if(!use.disabled)use.click()}};
 choices.append(label,preview,note,use);
 if(row.urlPhoto)choices.append(btn('Убрать фото',()=>select(''),'mp-full mp-link-action'));
 show(url.value.trim());
 if(window.matchMedia?.('(pointer:fine)').matches)url.focus()
}
function people(row){
 openPick('Получатель');
 const names=new Set([...recipientNames,...extras]),search=el('input'),list=el('div','mp-pick-list');
 search.type='search';search.placeholder='Имя получателя';search.maxLength=64;search.setAttribute('aria-label','Найти или добавить получателя');
 const choose=name=>{row.who=name;if(name)extras.add(name);pick.close();renderRows()};
 function filter(){
  const name=recipientName(search.value,names);
  list.replaceChildren();
  for(const person of ['',...names]){
   const label=person||'Без получателя';
   if(name&&!label.toLowerCase().includes(name.toLowerCase()))continue;
   const b=btn('',()=>choose(person),'mp-choice');b.setAttribute('aria-pressed',String(person===row.who));
   b.append(recipientAvatar(person),el('span','',label));if(row.who===person)b.append(icon('check'));list.append(b)
  }
  if(name&&!names.has(name)){
   const add=btn('',()=>choose(name),'mp-choice mp-link-action');add.append(icon('plus'),el('span','','Добавить «'+name+'»'));list.append(add)
  }
 }
 search.oninput=filter;search.onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();list.querySelector('button')?.click()}};
 choices.append(search,list);filter();if(window.matchMedia?.('(pointer:fine)').matches)search.focus()
}
function confirmRemove(index){
 const row=rows[index];
 if(row.id||rows.length===1)return;
 const remove=()=>{rows.splice(index,1);active=Math.max(0,active-(index<=active?1:0));pick.close();renderRows()};
 if(!row.name&&!row.variant&&!row.urlPhoto&&!row.cost&&!row.price&&!row.weight&&!row.url)return remove();
 openPick('Убрать товар?');
 const actions=el('div','mp-action-row');actions.append(btn('Оставить',()=>pick.close()),btn('Убрать',remove,'main'));
 choices.append(el('p','',row.name||'Товар без названия'),actions)
}
// The item list owns only thumbnails. A single editor follows the active item.
function drawTab(tab,row,i){
 const cost=itemCost(row,i),sum=amount(row);
 const title=row.name.trim()||'Товар '+(i+1);
 const subtitle=(row.who||'Без получателя')+' · '+(qtyOf(row)||'—')+' шт.';
 const price=cost!==null?number(cost,'BYN'):sum!==null?number(sum,'¥'):'Без цены';
 tab.querySelector('strong').textContent=title;
 tab.querySelector('small').textContent=subtitle;
 tab.querySelector('b').textContent=price;
 tab.querySelector('.pd-tag').textContent=row.who||'№ '+(i+1);
 tab.setAttribute('aria-label',[title,subtitle,price].join(' · '))
}
function drawList(){
 const left=list.scrollLeft,top=list.scrollTop;
 list.parentElement.dataset.single=String(rows.length===1);
 $('mpRemove').hidden=rows.length===1||!!rows[active].id;
 list.replaceChildren(...rows.map((row,i)=>{
  const tab=btn('',()=>{
   active=i;renderRows();list.children[i].focus({preventScroll:true})
  },'pd-tab');
  tab.setAttribute('aria-pressed',String(i===active));
  const copy=el('span','pd-copy');
  copy.append(el('strong'),el('small'),el('b'));
  tab.append(portrait(row),copy,el('span','pd-tag'));drawTab(tab,row,i);
  return tab
 }));
 list.scrollLeft=left;list.scrollTop=top;
 requestAnimationFrame(()=>{
  if(!modal.open)return;
  const tab=list.children[active].getBoundingClientRect(),box=list.getBoundingClientRect();
  if(tab.right>box.right)list.scrollLeft+=tab.right-box.right+3;
  else if(tab.left<box.left)list.scrollLeft+=tab.left-box.left-3;
  if(tab.bottom>box.bottom)list.scrollTop+=tab.bottom-box.bottom+3;
  else if(tab.top<box.top)list.scrollTop+=tab.top-box.top-3
 })
}
function renderRows(){
 const view=$('mpRows'),position=scroll.scrollTop,row=rows[active];
 hideWarning();refreshShares();drawList();
 const root=$('mpRow').content.firstElementChild.cloneNode(true),find=q=>root.querySelector(q);
 decorate(root);
 const photo=find('.mp-picture'),owner=find('.mp-owner');
 function caption(reprice=false){
  if(payment&&reprice){
   refreshShares();
   rows.forEach((r,i)=>drawTab(list.children[i],r,i))
  }
  if(payment){
   const cost=find('[name=cost]');
   cost.readOnly=true;cost.value=moneyInput(itemCost(row,active));cost.placeholder='Укажи ¥'
  }
  find('.mp-byn .mp-label').textContent=payment?'Из выписки':'Списано за '+(qtyOf(row)||'—')+' шт.';
  find('[data-step="-1"]').disabled=qtyOf(row)<=1;
  find('[data-step="1"]').disabled=qtyOf(row)>=9999;
  drawTab(list.children[active],row,active)
 }
 portrait(row,photo);
 photo.setAttribute('aria-label',row.urlPhoto?'Изменить фото товара':'Добавить фото товара');photo.onclick=()=>choosePhoto(row);
 owner.querySelector('.avatar').replaceWith(recipientAvatar(row.who));
 owner.querySelector('.mp-owner-name').textContent=row.who||'Без получателя';
 owner.setAttribute('aria-label','Получатель · '+(row.who||'Не выбран'));owner.onclick=()=>people(row);
 const product=find('[name=url]'),asPhoto=btn('Посмотреть фото по ссылке',()=>choosePhoto(row,product.value.trim()),'mp-as-photo');
 product.closest('label').after(asPhoto);
 const suggestPhoto=()=>{
  const value=product.value.trim();
  asPhoto.hidden=!validUrl(value)||!(/\.(?:png|jpe?g|gif|webp|avif|bmp|svg)(?:$|[?#])/i.test(value))
 };
 product.addEventListener('input',suggestPhoto);
 const details=find('.mp-extra');details.open=!small?.matches||!!row.more;
 details.ontoggle=()=>{if(details.isConnected&&small?.matches)row.more=details.open};
 for(const input of root.querySelectorAll('input')){
  const k=input.name;input.value=row[k];
  input.oninput=()=>{hideWarning();row[k]=input.value;caption(k==='price'||k==='qty');summarize()};
  if(k==='price'||k==='cost'&&!payment)input.onblur=()=>{const v=cents(input.value);if(v!==null)input.value=row[k]=moneyInput(v)};
 }
 for(const step of root.querySelectorAll('[data-step]'))step.onclick=()=>{
  row.qty=String(Math.max(1,Math.min(9999,(qtyOf(row)||0)+Number(step.dataset.step))));
  find('[name=qty]').value=row.qty;caption(true);summarize();hideWarning()
 };
 suggestPhoto();caption();view.replaceChildren(root);summarize();scroll.scrollTop=position
}
small?.addEventListener?.('change',()=>{if(modal.open)renderRows()});
$('mpRemove').onclick=()=>confirmRemove(active);
$('mpAddRail').onclick=$('mpAdd').onclick=()=>{
 if(rows.length>=500)return fail('В одной посылке можно сохранить до 500 позиций.');
 rows.push(blank());active=rows.length-1;renderRows();
 scroll.scrollTop=0;
 $('mpRows').querySelector('[name=name]').focus({preventScroll:true})
};
function showStage(){
 const chip=$('mpStatus');chip.dataset.value=stage.value;
 chip.querySelector('span').textContent=stage.value==='waiting'?'Ожидает':stage.selectedOptions[0].textContent;
 chip.querySelector('svg').hidden=stage.disabled
}
function showDate(){
 date.nextElementSibling.textContent=date.value?formatDay(date.value):'Указать'
}

function shopName(){return store.value==='other'?$('mpStore').value.trim():store.value}
function refreshMeta(){
 const ref=$('mpReference').value.trim();
 $('mpPurchaseText').textContent=[shopName(),date.value?formatDay(date.value):'',ref?'№ '+ref:''].filter(Boolean).join(' · ')||'Указать';
 $('mpDeliveryText').textContent=[track.value.trim()||'Без трека',carrier.value.trim(),load.value?load.selectedOptions[0]?.textContent:''].filter(Boolean).join(' · ')
}
function showDelivery(show){
 logistics.hidden=!show;delivery.setAttribute('aria-expanded',String(show))
}
delivery.onclick=()=>showDelivery(logistics.hidden);
function selectTrack(){
 const key=normal(track.value),same=attachment(),existing=same[0];
 const shared=!!existing&&!!mpEditing&&key===normal(mpEditing[0].tracking);
 const locked=same.some(o=>!activeParcel(o)||loadFor(o)&&loadFor(o).status!=='open');
 const accepted=!!existing&&!locked&&(shared||!mpEditing&&attached===existing.id);
 if(!accepted&&beforeMatch){
  carrier.value=beforeMatch.carrier;load.value=beforeMatch.load;stage.value=beforeMatch.stage;beforeMatch=null
 }
 carrier.disabled=load.disabled=stage.disabled=accepted;
 if(!manualStage&&!accepted)stage.value=key?'transit':'waiting';
 submit.disabled=!!existing&&!accepted;
 matchView.hidden=!existing;matchView.dataset.allow=String(accepted);matchView.replaceChildren();
 if(existing){
  showDelivery(true);
  if(accepted){
   if(!beforeMatch)beforeMatch={carrier:carrier.value,load:load.value,stage:stage.value};
   carrier.value=existing.carrier||'';load.value=membership[existing.id]||'';
   stage.value=parcelState(existing);
   matchView.append(el('b','',shared?'Общая посылка':'Добавим в эту посылку'),el('span','',existing.title));
   if(!shared)matchView.append(btn('Отменить объединение',()=>{attached='';selectTrack()}))
  }else{
   const hint=el('span','',[existing.title,same.length>1?'Позиций · '+same.length:'',info(existing).who,loadFor(existing)?.name].filter(Boolean).join(' · '));
   matchView.append(el('b','',locked?'Посылка уже закрыта':'Такой трек уже есть'),hint);
   if(!locked&&!mpEditing)matchView.append(btn('Добавить к этой посылке',()=>{attached=existing.id;selectTrack()}));
   else matchView.append(el('span','','Укажи другой трек-номер.'))
  }
 }
 submit.textContent=mpEditing?'Сохранить':accepted?'Добавить товары':stage.value==='arrived'?'Создать и принять':'Создать посылку';
 showStage();refreshMeta()
}
track.oninput=()=>{attached='';selectTrack()};
stage.onchange=()=>{manualStage=true;selectTrack()};
date.oninput=showDate;
store.onchange=()=>{$('mpCustom').hidden=store.value!=='other';refreshMeta()};
form.addEventListener('input',()=>{hideWarning();refreshMeta()});
$('mpScan').onclick=()=>openCamera('live',(code,error)=>{
 if(error)return fail(error,track);
 track.value=code;hideWarning();track.oninput()
});
function packed(){
 return JSON.stringify([rows.map(({more,...item})=>item),payment?.r.id,portion,track.value,stage.value,carrier.value,load.value,store.value,date.value,$('mpStore').value,$('mpReference').value])
}
function closeForm(){
 if(pick.open)pick.close();modal.close();
 if(lastTab?.isConnected)lastTab.focus({preventScroll:true})
}
function cancel(){
 if(busy)return;
 if(startPoint===packed())return closeForm();
 openPick('Закрыть без сохранения?');
 const actions=el('div','mp-action-row');actions.append(btn('Закрыть',closeForm),btn('Продолжить',()=>pick.close(),'main'));
 choices.append(el('p','','Введённые данные не сохранятся.'),actions)
}
modal.oncancel=e=>{e.preventDefault();cancel()};
$('mpClose').onclick=$('mpCancel').onclick=cancel;

const moneyInput=n=>n===null?'':number(n).replace(/\s/g,'');
function openForm({edit=null,key='',cargoId=0,debit=null}={}){
 lastTab=document.activeElement;fromLoad=cargoId;scanFrom=key;
 mpEditing=edit?orders.filter(o=>o.manual?.batch===edit.manual.batch):null;
 debits=ledger.map(r=>availableDebit(r,edit?.manual.batch)).filter(Boolean);
 payment=edit?debits.find(d=>d.r===debitOf(edit))||null:null;
 portion=payment?mpEditing.reduce((sum,o)=>sum+linkFor(o).share,0):0;
 form.reset();hideWarning();active=0;attached='';beforeMatch=null;extras.clear();
 $('mpTitle').lastElementChild.textContent=edit?'Изменить посылку':'Новая посылка';
 rows=[blank()];if(key)rows[0].more=true;
 load.replaceChildren(optionFor('','Без груза',''),...sortedLoads().filter(l=>l.status==='open').map(l=>optionFor(l.id,l.name,false)));
 track.value=key;load.value=String(cargoId||'');date.value=debit?.date||today();manualStage=!!(key||edit&&(edit.tracking||parcelState(edit)!=='waiting'));
 if(key)stage.value='arrived';
 if(edit){
  track.value=edit.tracking;carrier.value=edit.carrier;date.value=edit.date.slice(0,10);stage.value=parcelState(edit);
  load.value=membership[edit.id]||'';store.value=edit.manual.shop;
  if(!store.value&&edit.manual.shop){store.value='other';$('mpStore').value=edit.manual.shop}
  $('mpReference').value=edit.manual.reference;
  rows=mpEditing.map(o=>({
   id:o.id,name:o.title,variant:o.variant,who:info(o).who||'',weight:String(info(o).grams||''),
   qty:String(o.qty),price:moneyInput(o.amount===null?null:o.amount/o.qty),cost:payment?'':moneyInput(valueOfOrder(o)),
   urlPhoto:o.path,url:o.product
  }));
  active=mpEditing.indexOf(edit)
 }
 track.disabled=$('mpScan').disabled=!!edit&&attachment().length>0;
 showDelivery(!!key||!!cargoId);purchase.open=false;
 store.onchange();showDate();selectTrack();renderRows();startPoint=packed();
 modal.showModal();$('mpTitle').focus({preventScroll:true});scroll.scrollTop=0;
 if(debit)choosePortion(debits.find(d=>d.r===debit))
}
function validate(){
 if(track.value.trim()&&!/^[A-Z0-9]{5,64}$/.test(normal(track.value)))return fail('Проверь трек-номер на наклейке.',$('mpTrack'));
 if(submit.disabled)return fail('Этот трек уже есть. Подтверди добавление или исправь номер.',track);
 if(stage.value==='arrived'&&!normal(track.value)&&(!mpEditing||!receiptOf(mpEditing[0])))return fail('Для приёмки укажи трек-номер.',track);
 if(!date.value||!date.validity.valid)return fail('Укажи дату покупки.',date);
 if(store.value==='other'&&!$('mpStore').value.trim())return fail('Укажи название магазина.',$('mpStore'));
 for(const [i,r] of rows.entries()){
  const invalid=(field,message)=>{
   if(i!==active){active=i;renderRows()}
   return fail(message,$('mpRows').querySelector('[name='+field+']'))
  };
  if(!r.name.trim())return invalid('name','Укажи название товара.');
  if(!qtyOf(r))return invalid('qty','Укажи целое количество от 1 до 9 999.');
  if(r.price.trim()&&(cents(r.price)===null||amount(r)>999999999))return invalid('price','Укажи цену за штуку в юанях. Например, 39,90.');
  if(payment&&rows.length>1&&!amount(r))return invalid('price','Укажи цену в юанях для распределения платежа.');
  if(!payment&&r.cost.trim()&&!(cents(r.cost)>0))return invalid('cost','Укажи сумму в BYN за всю позицию или оставь поле пустым.');
  if(r.weight.trim()&&!/^[1-9]\d{0,8}$/.test(r.weight))return invalid('weight','Укажи фактический вес в целых граммах.');
  if(r.url.trim()&&!validUrl(r.url.trim()))return invalid('url','Проверь ссылку на товар. Она должна начинаться с https://');
 }
 if(payment&&!shares.length)return fail('Проверь сумму и цены товаров для распределения платежа.',paymentButton);
 return true
}

form.onsubmit=async e=>{
 e.preventDefault();
 if(busy||!validate())return;
 busy=form.inert=true;
 const label=submit.textContent;
 submit.textContent='Сохраняю…';
 try{
  if(pending)await queue;
  if(conflict||pending||scanningReceipt)return fail('Заверши сохранение предыдущих изменений и повтори.');
  const first=mpEditing?.[0];
  const result=await postAccount('manual',{
   version,batch:first?.manual.batch||'',attach:attached,receiptId:first?receiptOf(first)?.id||0:0,
   load:Number(load.value),date:date.value+' 12:00:00',tracking:normal(track.value),carrier:carrier.value.trim(),
   shop:shopName(),reference:$('mpReference').value.trim(),status:stage.value,
   payment:payment?.r.id||0,portion:payment?portion:undefined,
   items:rows.map(r=>({id:r.id,title:r.name.trim(),variant:r.variant.trim(),who:r.who,photo:r.urlPhoto,
    product:r.url.trim(),qty:qtyOf(r),unit:cents(r.price),cost:payment?null:cents(r.cost),grams:r.weight.trim()?Number(r.weight):null}))
  });
  const action=fromLoad&&load.value?'freight':scanFrom&&track.value?'scan':'orders';
  history.replaceState({manual:result.batch,action},'','/#'+action);
  location.reload()
 }catch(err){
  fail(err.message==='409'?'Данные изменились. Обнови страницу и проверь посылку.':
   err.message==='422'?'Проверь данные, вес, статус и состав груза. Изменения не сохранены.':
   'Нет подтверждения от сервера. Перед повтором проверь, появилась ли посылка в покупках.')
 }finally{
  busy=form.inert=false;submit.textContent=label
 }
};
$('mpNew').onclick=()=>openForm();
$('mpFromLoad').onclick=()=>{
 const cargoId=selectedLoad;$('cancelLoad').click();openForm({cargoId})
};
if(typeof history!=='undefined'&&history.state?.manual){
 const {manual,action}=history.state;
 history.replaceState(null,'');
 const items=actual.filter(o=>o.manual?.batch===manual),first=items[0];
 if(first){
  if(action==='scan')lookup(first.tracking);
  if(action==='freight')showLoads(membership[first.id]);
  notify('Посылка сохранена · позиций '+items.length)
 }
}
return openForm
})();
function offerManual(key){
 const box=$('result').querySelector('.empty');
 if(!box||!key||matches(key).length)return;
 const add=el('button','main','Создать посылку с этим треком');add.id='mpUnknown';add.type='button';
 add.onclick=()=>{stop();openManual({key})};box.append(add)
}
