const $=id=>document.getElementById(id);
const el=(tag,cls,txt)=>{const a=document.createElement(tag);if(cls)a.className=cls;if(txt!==undefined)a.textContent=txt;return a};
// Recipient links run before the administrator data is loaded. Keep media rendering independent of it.
function parcelImage(item,onMissing){
 const img=el('img','thumbnail'),path=item.path||item.photo;
 img.width=375;img.height=375;img.alt='';img.draggable=false;
 img.loading='lazy';img.decoding='async';img.referrerPolicy='no-referrer';
 const url=item.url||'https://img.pddpic.com/'+path;
 const fallback=()=>img.replaceWith(el('span','image-missing','Нет фото'));
 if(!path&&!item.url)return el('span','image-missing','Нет фото');
 img.onerror=()=>{img.onerror=onMissing||fallback;img.src=url};
 img.src=item.thumb||url+'?imageMogr2/format/webp/quality/90/thumbnail/512x9999%3E';
 return img
}
function parcelCover(item,open,onMissing){
 const photo=el(open?'button':'span','photo parcel-cover');
 if(open){
  photo.type='button';photo.setAttribute('aria-haspopup','dialog');
  photo.setAttribute('aria-label','Открыть карточку · '+item.title);
  if(typeof open==='function')photo.onclick=open
 }
 photo.append(parcelImage(item,onMissing));
 return photo
}
function parcelText(title,caption){
 const body=el('span','card-body'),name=el('span','item-name',title);
 name.title=title;body.append(name);
 if(caption)body.append(el('span','item-details',caption));
 return body
}
const loginChannel=typeof BroadcastChannel==='function'?new BroadcastChannel('cargo-account'):null;
if(loginChannel)loginChannel.onmessage=()=>{
 if(!location.hash.startsWith('#recipient-'))location.reload()
};
const authHeaders={'X-Cargo':'8777','Content-Type':'application/json'};
async function sendJSON(path,input,headers=authHeaders){
 const r=await fetch('/api/'+path,{method:'POST',headers,body:JSON.stringify(input),cache:'no-store',signal:AbortSignal.timeout(12000)});
 if(!r.ok)throw Error(String(r.status));
 return r.json()
}
function gate(which){
 document.querySelector('main').hidden=true;$('gate').hidden=false;$(which).hidden=false
}
function loginPage({setup,closed=false}){
 gate('loginForm');
 let mode=setup?'setup':'login';
 const password=$('loginPassword'),repeat=$('loginRepeat'),error=$('gateError'),submit=$('loginSubmit'),toggle=$('changeLoginMode');
 function draw(){
  const login=mode==='login';
  $('gateTitle').textContent=setup?'Первый запуск':login?'Вход':'Новый администратор';
  $('gateNote').textContent=login?'Войди, чтобы открыть свои заказы.':
    (setup?'Создай единственного суперадминистратора. Ему будут доступны все данные из прежней базы. ':'У тебя будет отдельное пространство с собственными заказами и получателями. ')+
    'Логин от 3 символов латиницей. Пароль от 12 символов.';
  password.value=repeat.value=error.textContent='';
  password.autocomplete=login?'current-password':'new-password';
  $('confirmField').hidden=login;repeat.disabled=login;repeat.required=!login;
  submit.textContent=setup?'Создать суперадминистратора':login?'Войти':'Зарегистрироваться';
  toggle.hidden=setup||closed;toggle.textContent=login?'Регистрация администратора':'У меня уже есть аккаунт'
 }
 toggle.onclick=()=>{mode=mode==='login'?'register':'login';draw()};
 $('loginForm').onsubmit=async e=>{
  e.preventDefault();
  const login=$('loginName').value.trim();
  if(!/^[a-zA-Z0-9._-]{3,64}$/.test(login)){error.textContent='Допустимы латинские буквы, цифры, точка, дефис и подчёркивание.';return}
  if(mode!=='login'&&(password.value!==repeat.value||[...password.value].length<12)){
   error.textContent=password.value!==repeat.value?'Пароли не совпадают.':'Нужно не меньше 12 символов.';return
  }
  submit.disabled=toggle.disabled=true;error.textContent='';
  try{
   await sendJSON(mode,{login,password:password.value});
   loginChannel?.postMessage('changed');
   password.value=repeat.value='';
   location.reload()
  }catch(err){
   error.textContent=err.message==='409'?(setup?'Аккаунт уже создан. Обнови страницу для входа.':'Этот логин занят.'):
    err.message==='401'?'Проверь логин и пароль.':err.message==='429'?'Подожди минуту перед следующей попыткой.':
    err.message==='422'?'Проверь длину логина и пароля.':'Не удалось связаться с сервером.';
   submit.disabled=toggle.disabled=false
  }
 };
 draw()
}
// Personal links render before the admin workspace is loaded. Share the same
// measured weights and delivery labels with the downloadable reports.
const currencyText=(n,c)=>(n/100).toFixed(2).replace('.',',')+' '+c;
const byn=n=>n==null?'—':currencyText(n,'BYN');
const grams=v=>Number(v).toLocaleString('ru-RU')+' г';
const recipientWeight=weight=>weight?'Фактический вес · '+grams(weight):'Ещё не взвешено';
const measuredCharge=(weight,charge)=>weight>0?charge??null:null;
const recipientDelivery=charge=>charge===null?'Доставка уточняется':'Доставка '+byn(charge);
async function myPage(token){
 gate('myPurchases');
 const panel=$('myBalance'),list=$('myItems');
 $('myName').textContent='Загружаю покупки…';list.hidden=panel.hidden=true;
 try{
  const result=await sendJSON('report',{token});
  renderPurchases(result)
 }catch(err){$('myName').textContent=err.message==='404'?'Ссылка недействительна или заменена.':'Не удалось загрузить покупки. Обнови страницу.'}
}
function renderPurchases(result){
 const panel=$('myBalance'),list=$('myItems');
 panel.replaceChildren();list.replaceChildren();
 const labels={waiting:'Ожидает отправки',transit:'В пути',signed:'Вручено в Китае',completed:'Заказ завершён в Pinduoduo',
  delivered:'Доставлена',arrived:'Прибыла',returned:'Возврат',lost:'Утеряна',cancelled:'Отменена'};
 $('myName').textContent=result.name+' · Мои покупки';
 let goods=0,shipping=0,priced=0,rated=0,billableItems=0;
 list.append(el('h2','','Покупки · '+result.items.length));
 for(const item of result.items){
  const charged=!['cancelled','returned','lost'].includes(item.status);
  const delivery=measuredCharge(item.grams,item.delivery);
  if(charged){
   billableItems++;
   if(item.cost!==null){goods+=item.cost;priced++}
   if(delivery!==null){shipping+=delivery;rated++}
  }
  const row=el('article','my-item parcel-card'),cover=parcelCover(item),price=el('div','item-foot');
  const product=parcelText(item.title,[item.variant,item.qty+' шт.'].filter(Boolean).join(' · '));
  const tag=el('span','tag '+item.status,labels[item.status]||'В пути');
  cover.append(tag);
  if(charged||item.grams)product.append(el('small','',recipientWeight(item.grams)));
  price.append(el('strong','',item.cost===null?'Цена уточняется':byn(item.cost)),
   el('small','',currencyText(item.cny,'¥')));
  if(!charged)price.append(el('small','','Не входит в долг'));
  else if(item.grams)price.append(el('small','',recipientDelivery(delivery)));
  product.append(price);row.append(cover,product);list.append(row)
 }
 const due=goods+shipping-result.paid,totals=el('div','account-totals');
 for(const [label,n] of [['Товары',billableItems&&!priced?null:goods],['Доставка',billableItems&&!rated?null:shipping],['Внесено',result.paid],[due<0?'Аванс':'К доплате',Math.abs(due)]]){
  const block=el('div');block.append(el('small','',label),el('strong',label==='К доплате'?'outstanding':'',byn(n)));totals.append(block)
 }
 panel.append(totals);
 if(priced<billableItems||rated<billableItems){
  const note=rated<billableItems?'Доставка учитывается только после взвешивания и расчёта тарифа.':'';
  panel.append(el('p','dim',['Предварительный баланс.',priced<billableItems?'Часть цен ещё уточняется.':'',note].filter(Boolean).join(' ')))
 }
 if(!result.items.length)list.append(el('p','dim','Покупки появятся здесь после назначения.'));
 list.hidden=panel.hidden=false
}
const personalPrefix='#recipient-';
if(typeof location!=='undefined'){
 const personalView=location.hash.startsWith(personalPrefix);
 window.addEventListener('hashchange',()=>{if(personalView||location.hash.startsWith(personalPrefix))location.reload()});
 if(personalView)return myPage(location.hash.slice(personalPrefix.length))
}
