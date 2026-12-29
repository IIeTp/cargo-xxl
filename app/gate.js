const $=id=>document.getElementById(id);
// The phone layout scrolls the content row. On desktop it has no box.
const pageScroll=$('pageScroll');
const pageScroller=()=>pageScroll.clientHeight?pageScroll:window;
const pageOffset=()=>pageScroller().scrollTop??window.scrollY??0;
const el=(tag,cls,txt)=>{const a=document.createElement(tag);if(cls)a.className=cls;if(txt!==undefined)a.textContent=txt;return a};
// The public product URL is independent of the order and the recipient link.
function setProductLink(link,goodsId,market,product){
 if(product?.startsWith('https://')){
  link.href=product;link.hidden=false;
  link.setAttribute('aria-label','Открыть товар в новой вкладке');
  (link.querySelector('span')||link).textContent='Открыть товар';
  return true
 }
 // Dewu exports an SPU identifier but no verified public product URL.
 const available=market!=='dewu'&&typeof goodsId==='string'&&/^[1-9]\d{0,31}$/.test(goodsId);
 link.hidden=!available;
 if(available){
  const name=marketplaceName(market);
  link.href=market==='1688'?'https://detail.1688.com/offer/'+goodsId+'.html':
   market==='taobao'?'https://item.taobao.com/item.htm?id='+goodsId:'https://mobile.yangkeduo.com/goods.html?goods_id='+goodsId;
  link.setAttribute('aria-label','Открыть товар на '+name+' в новой вкладке');
  const label=link.querySelector('span')||link;
  label.textContent='Товар на '+name+(label===link?' ↗':'')
 }
 else link.removeAttribute('href');
 return available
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
  $('gateTitle').textContent=setup?'Первый запуск':login?'Вход':'Регистрация';
  $('gateNote').textContent=login?'Войди, чтобы открыть свои заказы.':
    (setup?'Создай единственного суперадминистратора. Ему будут доступны все данные из прежней базы. ':'У тебя будет отдельное пространство с собственными заказами и получателями. ')+
    'Логин от 3 символов латиницей. Пароль от 12 символов.';
  password.value=repeat.value=error.textContent='';
  password.autocomplete=login?'current-password':'new-password';
  $('confirmField').hidden=login;repeat.disabled=login;repeat.required=!login;
  submit.textContent=setup?'Создать суперадминистратора':login?'Войти':'Зарегистрироваться';
  toggle.hidden=setup||closed;toggle.textContent=login?'Регистрация':'У меня уже есть аккаунт'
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
   if(mode==='register'&&err.message==='403'){
    closed=true;mode='login';draw();
    error.textContent='Регистрация закрыта. Можно войти в существующий аккаунт.'
   }else error.textContent=err.message==='409'?(setup?'Аккаунт уже создан. Обнови страницу для входа.':'Этот логин занят.'):
    err.message==='401'?'Проверь логин и пароль.':err.message==='429'?'Подожди минуту перед следующей попыткой.':
    err.message==='422'?'Проверь длину логина и пароля.':'Не удалось связаться с сервером.';
   submit.disabled=toggle.disabled=false
  }
 };
 draw()
}
// Personal links render before the admin workspace is loaded. Share the same
// measured weights and delivery labels with the downloadable reports.
function currencyText(n,c){
 // Prices and statement amounts are stored as integer minor units.
 if(Number.isInteger(n)&&n>=0&&n<=0x7fffffff){
  const cents=n%100;
  return Math.floor(n/100)+','+(cents<10?'0':'')+cents+' '+c
 }
 return (n/100).toFixed(2).replace('.',',')+' '+c
}
const byn=n=>n==null?'—':currencyText(n,'BYN');
// Prepare the locale while the initial state is being fetched.
const gramFormat=new Intl.NumberFormat('ru-RU');
function grams(v){return gramFormat.format(Number(v))+' г'}
const recipientWeight=weight=>weight?'Фактический вес · '+grams(weight):'Ещё не взвешено';
const measuredCharge=(weight,charge)=>weight>0?charge??null:null;
const recipientDelivery=charge=>charge===null?'Доставка уточняется':'Доставка '+byn(charge);
async function myPage(fragment){
 gate('myPurchases');
 const [token,params]=fragment.split('?');
 const initial=new URLSearchParams(params).get('load')||'current';
 const panel=$('myBalance'),list=$('myItems');
 $('myName').textContent='Загружаю покупки…';list.hidden=panel.hidden=true;
 try{
  const result=await sendJSON('report',{token});
  renderPurchases(result,initial,key=>history.replaceState(history.state,'',linkWithLoad(token,key)))
 }catch(err){$('myName').textContent=err.message==='404'?'Ссылка недействительна или заменена.':'Не удалось загрузить покупки. Обнови страницу.'}
}
const connectFilters=setupOrderFilters();
if(typeof location!=='undefined'){
 // Only the static HTML can be reused. A frozen document may still contain
 // orders from a session that was closed or changed in another tab.
 window.addEventListener('pagehide',e=>{if(e.persisted)document.documentElement.hidden=true});
 window.addEventListener('pageshow',e=>{if(e.persisted)location.reload()});
 if(personalView!==location.hash.startsWith(personalPrefix))return location.reload();
 window.addEventListener('hashchange',()=>{if(personalView||location.hash.startsWith(personalPrefix))location.reload()});
 if(personalView)return myPage(location.hash.slice(personalPrefix.length))
}
