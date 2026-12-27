const account=initialState.account;
const postAccount=(path,input={})=>sendJSON(path,input,requestHeaders);
function aiFailure(err){
 const message=({
  interrupted:'Задача больше не найдена. Возможно, сервер был перезапущен или срок хранения результата истёк.',
  offline:'Потеряна связь с сервером Cargo XXL.',
  timeout:'Время ожидания ответа модели истекло.',
  connection:'Соединение с провайдером прервалось.',
  parameters:'Провайдер отклонил параметры запроса.',
  model:'Проверь адрес API и название модели. Модель недоступна.',
  service:'Ошибка на стороне провайдера.',
  provider:'Провайдер не выполнил запрос.',
  size:'Запрос или ответ превышает допустимый размер.',
  access:'Провайдер отклонил ключ или доступ к модели.',
  limit:'Достигнут лимит запросов провайдера.',
  quota:'Дневной лимит Cloudflare исчерпан.',
  capacity:'Модель временно перегружена.',
  '401':'Срок сеанса истёк. Войди в Cargo XXL заново.'
 })[err.message];
 if(!message)return '';
 return Number.isInteger(err.providerStatus)?message+' (HTTP '+err.providerStatus+')':message
}
async function aiJob(action,input){
 // Only retry status reads. Repeating the initial POST could bill the user twice.
 const {job}=await postAccount('ai/'+action,input);
 const attempts=input.items?200:60;
 let failures=0;
 for(let i=0;i<attempts;i++){
  await new Promise(resolve=>setTimeout(resolve,i===0&&action==='models'?200:800));
  let result;
  try{
   result=await postAccount('ai/result',{job});
   failures=0
  }catch(err){
   if(err.message==='404')throw Error('interrupted');
   const transient=['TypeError','AbortError','TimeoutError'].includes(err.name)||['502','503','504'].includes(err.message);
   if(!transient)throw err;
   if(++failures>2)throw Error('offline');
   continue
  }
  if(result.pending)continue;
  if(result.error){
   const err=Error(result.error);
   err.providerStatus=result.providerStatus;
   err.maxItems=result.maxItems;
   throw err
  }
  return result
 }
 throw Error('timeout')
}
// Each provider request uses the same opaque keys as the server (p1, p2, ...).
// Cache only within this selection. An edited draft never mutates the cache.
const aiBatchMax=128;
function aiBatchSize(){
 const size=initialState.account?.aiBatchSize;
 return Number.isInteger(size)&&size>0&&size<=aiBatchMax?size:aiBatchMax
}
const translationKey=row=>JSON.stringify([row.original,row.sku]);
async function translateRows(action,rows,cache,active,ready=()=>{},progress){
 const preview=action==='preview',groups=new Map();
 for(const row of rows){
  const key=translationKey(row);
  if(cache.has(key)){ready(row,cache.get(key));continue}
  if(!groups.has(key))groups.set(key,[]);
  groups.get(key).push(row)
 }
 const queue=[...groups.values()];
 let limit=aiBatchSize(),missing=false;
 const valid=s=>typeof s==='string'&&s.length<=512&&!/[\x00-\x1f\x7f]/.test(s);
 for(let start=0;start<queue.length&&active();){
  const chunk=[];
  let end=start;
  while(end<queue.length&&chunk.length<limit){
   const group=queue[end++].filter(row=>active(row));
   if(group.length)chunk.push(group)
  }
  if(!chunk.length)break;
  const items=chunk.map(([{id,original,sku}])=>preview?{id,original,sku}:{id});
  const input=items.length===1?items[0]:{items};
  if(preview)input.version=version;
  progress?.(items.length);
  let reply;
  try{reply=await aiJob(action,input)}
  catch(err){
   if(err.message==='size'&&items.length>1){
    limit=Number.isInteger(err.maxItems)&&err.maxItems>0&&err.maxItems<items.length?err.maxItems:Math.ceil(items.length/2);
    continue
   }
   throw err
  }
  if(!active())return;
  chunk.forEach((group,i)=>{
   const fields=items.length===1?reply:reply.items?.['p'+(i+1)];
   if(!valid(fields?.title)||!fields.title.trim()||!valid(fields.variant)){missing=true;return}
   const value={title:fields.title.trim(),variant:fields.variant.trim()};
   cache.set(translationKey(group[0]),value);
   for(const row of group)ready(row,value)
  });
  start=end
 }
 if(missing&&active())throw Error('partial')
}
function enableOrderSync(space){
 const inbox=$('pddInbox');
 inbox.dataset.space=space;
 $('syncPdd').hidden=$('syncSelected').hidden=false;
 let syncTimeout;
 function reportSync(text){
  if(importDialog.open)importStatus.textContent=text;
  else if(orderView.open&&currentOrder&&inbox.dataset.order===(currentOrder.line||currentOrder.id)){
   $('shopFeedback').hidden=false;$('shopFeedback').textContent=text
  }
  else notify(text)
 }
 inbox.addEventListener('cargo-xxl-opened',()=>{
  clearTimeout(syncTimeout);
  const order=inbox.dataset.order||'';
  const empty=order.includes(',')?'Выбранные заказы не найдены. Проверь аккаунт и версию расширения в этом браузере. Для нескольких заказов нужна версия 0.7.2 или новее.':
   order?'Выбранный заказ не найден в аккаунте.':'Нет заказов, которым требуется обновление.';
  reportSync(({ok:'Проверь найденные заказы во вкладке магазина и передай их в Cargo XXL.',
    mismatch:'Выбран другой аккаунт. Войди в исходный аккаунт и повтори передачу.',
    empty})[inbox.dataset.reply]||'Проверь соединение и адрес сервера в расширении.')
 });
 function sync(order='',market='pdd',alias=''){
  inbox.dataset.market=market;inbox.dataset.alias=alias;
  inbox.dataset.order=order;
  if(market==='dewu')return reportSync('Для обновления отметь заказы в Dewu и передай их из расширения ещё раз. Cargo XXL покажет изменения.');
  reportSync('Запрашиваю список через расширение…');
  clearTimeout(syncTimeout);
  syncTimeout=setTimeout(()=>reportSync('Расширение не ответило. Включи расширение Cargo XXL в этом браузере, проверь адрес сервера и обнови обе вкладки.'),4500);
  document.dispatchEvent(new Event('cargo-xxl-refresh'))
 }
 $('syncPdd').onclick=()=>sync();
 $('syncSingle').onclick=()=>sync(currentOrder.line||currentOrder.id,currentOrder.market,currentOrder.account);
 $('syncSelected').onclick=()=>{
  const selected=actual.filter(o=>o.selected&&!o.manual);
  if(!selected.length)return;
  const {market,account}=selected[0];
  if(selected.some(o=>o.market!==market||o.account!==account))return notify('Выбери покупки одной площадки и одного аккаунта для обновления.');
  sync([...new Set(selected.map(o=>o.line||o.id))].join(','),market,account)
 };
}
if(account){
 enableOrderSync(account.space);
 const settings=$('settingsDialog'),secret=$('aiKey'),note=$('settingsNote');
 const message=(node,text,bad=false)=>{node.textContent=text;node.dataset.error=String(bad)};
 const failAccount=err=>err.message==='403'||err.message==='401'?'Проверь доступ и войди заново.':err.message==='409'?'Данные изменились. Обнови страницу.':'Запрос не выполнен. Проверь подключение.';
 $('accountMenu').title='Аккаунт '+account.login+' · Настройки';
 $('accountLogin').textContent=account.login;$('accountRole').textContent=account.super?'Суперадминистратор':'Администратор';
 const model=$('aiModel'),endpoint=$('aiEndpoint'),effort=$('aiReasoning');
 const picker=$('modelPicker'),menu=$('modelMenu'),options=$('modelOptions'),toggle=$('toggleModels'),load=$('loadModels');
 const provider=$('aiProvider'),cf=$('cfAccount'),cfHint=$('cfHint');
 const cloudflare=()=>provider.value==='cloudflare';
 const cfPrefix='https://api.cloudflare.com/client/v4/accounts/',cfSuffix='/ai/v1/chat/completions';
 const cfId=/^[a-f0-9]{32}$/i;
 const cfUrl=/^https:\/\/api\.cloudflare\.com\/client\/v4\/accounts\/([^/]*)\/ai\/v1\/chat\/completions\/?$/i;
 function apiAddress(){
  if(!cloudflare())return endpoint.value.trim();
  const id=cf.value.trim();
  return cfId.test(id)?cfPrefix+id+cfSuffix:''
 }
 function checkConnection(required=false,misplaced=false){
  const key=secret.value.trim(),url=apiAddress();
  const collision=key.length>=8&&url.includes(key);
  let error='';
  if(misplaced)error='Здесь нужен Account ID. Токен вставь только в поле «API-ключ».';
  else if(cloudflare()&&!url&&(required||cf.value))error='Account ID состоит из 32 символов от 0 до 9 и от a до f. Скопируй его в панели Cloudflare.';
  else if(collision)error='Убери ключ из адреса. Account ID и токен должны различаться.';
  else if(required&&cloudflare()&&!key&&(!savedEndpoint||url!==savedEndpoint))error='Введи токен Workers AI в поле «API-ключ».';
  cfHint.hidden=!cloudflare()&&!error;
  message(cfHint,error||'В поиске панели Cloudflare выбери «Copy account ID». Адрес API соберётся автоматически.',!!error);
  if(error&&required)(!url&&cloudflare()?cf:secret).focus();
  return !!url&&!error
 }
 function showProvider(misplaced=false){
  const shared=$('useShared').value==='shared',isCF=cloudflare();
  $('cfField').hidden=!isCF;$('endpointField').hidden=isCF;
  cf.disabled=shared||!isCF;endpoint.disabled=shared||isCF;
  secret.placeholder=isCF?'Токен Workers AI без Bearer':'Задать ключ';
  resetModels(misplaced)
 }
 function parseProvider(url){
  const found=url.match(cfUrl);
  const isCF=!!found||/^https:\/\/api\.cloudflare\.com\/client\/v4\/accounts\/[^/]+(?:\/|$)/i.test(url);
  provider.value=isCF?'cloudflare':'custom';
  cf.value=found&&cfId.test(found[1])?found[1]:'';
  endpoint.value=isCF?'':url;
  return isCF&&!cf.value
 }
 const qwen='@cf/qwen/qwen3.8-27b';
 const examples=[qwen,'@cf/qwen/qwen2.5-coder-32b-instruct','@cf/ibm-granite/granite-4.0-h-micro'];
 let savedEndpoint='',catalog=null,loading=false,sequence=0,search='',highlight=-1,catalogError='';
 function syncReasoning(){
  $('reasoningField').hidden=model.value.trim()!==qwen
 }
 function closeModels(){
  menu.hidden=true;model.removeAttribute('aria-activedescendant');
  for(const node of [model,toggle])node.setAttribute('aria-expanded','false')
 }
 function resetModels(misplaced=false){
  ++sequence;catalog=null;loading=false;catalogError='';closeModels();
  load.textContent='Загрузить список';
  load.disabled=!checkConnection(false,misplaced)||(!secret.value.trim()&&(!savedEndpoint||savedEndpoint!==apiAddress()))
 }
 function highlightModel(index){
  const list=options.children;
  if(list[highlight])list[highlight].setAttribute('aria-selected','false');
  highlight=index;
  const item=list[index];
  if(!item){model.removeAttribute('aria-activedescendant');return}
  item.setAttribute('aria-selected','true');model.setAttribute('aria-activedescendant',item.id);
  item.scrollIntoView({block:'nearest'})
 }
 function pickModel(id){
  model.value=id;syncReasoning();model.focus();closeModels()
 }
 function positionModels(){
  if(menu.hidden)return;
  const box=picker.getBoundingClientRect(),bounds=settings.getBoundingClientRect();
  const viewport=window.visualViewport;
  const top=viewport?.offsetTop||0,bottom=top+(viewport?.height||window.innerHeight);
  const below=Math.min(bounds.bottom,bottom)-box.bottom,above=box.top-Math.max(bounds.top,top);
  menu.classList.toggle('above',below<285&&above>below)
 }
 settings.addEventListener('scroll',positionModels);
 window.visualViewport?.addEventListener('resize',positionModels);
 function renderModels(){
  const local=cloudflare()?examples:[];
  const names=catalog?.length?catalog:local;
  const normal=s=>s.toLowerCase().replace(/[\s._/-]+/g,'');
  const query=normal(search);
  const hits=names.filter(s=>normal(s).includes(query));
  options.replaceChildren();highlight=-1;model.removeAttribute('aria-activedescendant');
  for(const id of hits){
   const item=el('div','',id);
   item.id='modelOption'+options.children.length;
   item.setAttribute('role','option');item.setAttribute('aria-selected','false');
   item.onmousedown=e=>e.preventDefault();
   item.onclick=()=>pickModel(id);
   options.append(item)
  }
  options.scrollTop=0;
  let hint=catalog?'Моделей · '+hits.length:local.length?'Подсказки Workers AI':'Введи ID вручную или загрузи список.';
  if(!catalog&&load.disabled&&!local.length)hint='Введи адрес и ключ для загрузки списка или укажи ID вручную.';
  if(!hits.length&&names.length)hint='Совпадений нет. Можно ввести ID вручную.';
  if(catalog&&!catalog.length)hint=local.length?'Каталог пуст. Показаны подсказки Workers AI.':'Каталог пуст. Введи ID вручную.';
  if(loading)hint='Загружаю модели…';
  message($('modelStatus'),catalogError||hint,!!catalogError);positionModels()
 }
 async function fetchModels(){
  if(loading||load.disabled||!checkConnection(true))return;
  const ticket=++sequence;
  loading=true;load.disabled=true;catalogError='';
  const data={endpoint:apiAddress()};
  if(secret.value.trim())data.key=secret.value.trim();
  try{
   const result=aiJob('models',data);
   delete data.key;
   const reply=await result;
   if(ticket!==sequence)return;
   catalog=reply.models.sort(new Intl.Collator(undefined,{numeric:true}).compare);
   load.textContent='Обновить список'
  }catch(err){
   if(ticket!==sequence)return;
   catalogError=({'403':'Задай ключ для этого адреса.','422':'Проверь полный адрес Chat Completions.',
    '429':'Предыдущий запрос ещё выполняется.',access:'Проверь ключ и права на просмотр моделей.',
    limit:'Достигнут лимит провайдера.'})[err.message]||aiFailure(err)||'Каталог недоступен. Можно ввести ID вручную.'
  }finally{
   if(ticket===sequence){loading=false;load.disabled=false;if(!menu.hidden)renderModels()}
  }
 }
 function showModels(filter='',reload=false){
  search=filter;
  if(reload||(!catalog&&!catalogError&&!secret.value.trim()&&savedEndpoint===apiAddress()))fetchModels();
  menu.hidden=false;
  for(const node of [model,toggle])node.setAttribute('aria-expanded','true');
  renderModels()
 }
 model.oninput=()=>{syncReasoning();showModels(model.value)};
 model.onfocus=()=>showModels();
 model.onclick=()=>{if(menu.hidden)showModels()};
 toggle.onmousedown=e=>e.preventDefault();
 toggle.onclick=()=>{if(menu.hidden){model.focus();showModels()}else closeModels()};
 load.onclick=()=>{model.focus();showModels('',true)};
 provider.onchange=()=>{secret.value='';showProvider()};
 endpoint.oninput=()=>{
  const url=endpoint.value.trim();
  if(cfUrl.test(url)||/^https:\/\/api\.cloudflare\.com\/client\/v4\/accounts\/[^/]{33,}/i.test(url)){
   showProvider(parseProvider(url));cf.focus()
  }else resetModels()
 };
 cf.oninput=()=>{
  const value=cf.value.trim(),url=value.match(cfUrl);
  const id=url?url[1]:value;
  const misplaced=id.length>32||(id.length>=24&&!/^[a-f0-9]+$/i.test(id));
  cf.value=misplaced?'':id;resetModels(misplaced)
 };
 secret.oninput=()=>resetModels();
 picker.onfocusout=e=>{if(!picker.contains(e.relatedTarget))closeModels()};
 settings.addEventListener('pointerdown',e=>{if(!picker.contains(e.target))closeModels()});
 model.onkeydown=e=>{
  if(e.key==='ArrowDown'||e.key==='ArrowUp'){
   e.preventDefault();if(menu.hidden)showModels();
   const n=options.children.length;
   if(n)highlightModel(e.key==='ArrowDown'?(highlight+1)%n:highlight<0?n-1:(highlight+n-1)%n)
  }else if(!menu.hidden&&e.key==='Escape'){
   e.preventDefault();closeModels()
  }else if(!menu.hidden&&e.key==='Enter'){
   e.preventDefault();
   if(highlight>=0)pickModel(options.children[highlight].textContent);
   else if(options.children.length===1&&search)pickModel(options.firstElementChild.textContent);
   else closeModels()
  }
 };
 const tabs=grant=>{
  $('modelTab').setAttribute('aria-pressed',String(!grant));
  $('grantsTab').setAttribute('aria-pressed',String(grant));
  $('grants').hidden=!grant;$('aiForm').hidden=grant;note.textContent=''
 };
 $('modelTab').onclick=()=>tabs(false);
 $('grantsTab').onclick=()=>tabs(true);
 $('accountTabs').hidden=!account.super;
 const promptField=$('aiPrompt');
 let defaultPrompt='';
 $('useShared').onchange=()=>{
  const shared=$('useShared').value==='shared';
  promptField.required=!shared;
  promptField.placeholder=shared?'Используется промпт суперадминистратора':'';
  $('sharedPromptHint').hidden=!shared;
  if(shared&&promptField.value===defaultPrompt)promptField.value='';
  if(!shared&&!promptField.value)promptField.value=defaultPrompt;
  $('ownProvider').hidden=shared;
  if(shared)secret.value='';
  for(const node of $('ownProvider').querySelectorAll('input,select'))node.disabled=shared;
  showProvider()
 };
 function fillSettings(data){
  account.aiReady=!!data.aiReady;account.aiBatchSize=data.aiBatchSize;
  secret.value='';
  $('keyState').textContent=data.hasKey?'Ключ задан':'Ключ не задан';
  $('forgetKey').hidden=!data.hasKey;
  savedEndpoint=data.hasKey?data.endpoint:'';
  const misplaced=parseProvider(data.endpoint);
  defaultPrompt=data.defaultPrompt||'';
  model.value=data.model;promptField.value=data.prompt;
  effort.value=data.reasoning||'';syncReasoning();
  $('providerSwitch').hidden=!data.granted;
  $('useShared').value=data.shared?'shared':'own';$('useShared').onchange();
  if(misplaced)checkConnection(false,true);
  if(account.super)fillGrants(data)
 }
 const all=$('grantAll'),grants=$('grants'),registration=$('registrationOpen');
 function publicModelWarning(){
  $('publicModelWarning').hidden=!(registration.checked&&all.checked)
 }
 function fillGrants(data){
  registration.checked=data.registrationOpen===true;
  registration.disabled=typeof data.registrationOpen!=='boolean';
  all.checked=data.grantAll;all.disabled=false;
  publicModelWarning();
  $('grantHint').textContent=all.checked?'После отключения общего доступа сохранятся индивидуальные разрешения.':
   'Можно выбрать отдельных администраторов. У каждого будет свой промпт.';
  const rows=$('grantRows');rows.replaceChildren();
  if(!data.admins.length)rows.append(el('p','dim','Пока нет других администраторов.'));
  for(const admin of data.admins){
   const label=el('label','',admin.login),check=el('input');check.type='checkbox';
   check.checked=all.checked||admin.granted;check.disabled=all.checked;
   check.onchange=()=>saveGrant(check,{login:admin.login,granted:check.checked});
   label.append(check);rows.append(label)
  }
 }
 async function saveGrant(check,change){
  grants.inert=true;
  message(note,'Сохраняю доступ…');
  try{
   fillGrants(await postAccount('ai/grant',change));
   message(note,check===all?(all.checked?'Доступ открыт всем администраторам.':'Действуют индивидуальные разрешения.'):
    check.checked?'Доступ предоставлен.':'Доступ отозван.')
  }catch(err){check.checked=!check.checked;message(note,failAccount(err),true)}
  finally{grants.inert=false}
 }
 all.onchange=()=>saveGrant(all,{grantAll:all.checked});
 let settingsRequest=0;
 registration.onchange=async()=>{
  const request=settingsRequest,enabled=registration.checked;
  grants.inert=true;
  message(note,'Сохраняю настройки регистрации…');
  try{
   const saved=await postAccount('registration',{enabled});
   if(request!==settingsRequest)return;
   registration.checked=saved.enabled;
   message(note,saved.enabled?'Регистрация открыта.':'Регистрация закрыта.')
  }catch(err){
   if(request!==settingsRequest)return;
   registration.checked=!enabled;
   message(note,failAccount(err),true)
  }finally{
   grants.inert=false;
   publicModelWarning()
  }
 };
 async function openSettings(){
  const request=++settingsRequest;
  const loading=$('settingsLoading'),form=$('aiForm'),tabBar=$('accountTabs');
  // The provider, access mode and available fields are unknown until the reply.
  tabs(false);secret.value='';form.hidden=true;tabBar.inert=true;loading.hidden=false;
  settings.showModal();settings.scrollTop=0;
  try{
   const data=await postAccount('ai/settings');
   if(request!==settingsRequest||!settings.open)return;
   fillSettings(data);
   form.hidden=false;tabBar.inert=false
  }catch(err){
   if(request===settingsRequest)message(note,failAccount(err),true)
  }finally{
   if(request===settingsRequest)loading.hidden=true
  }
 }
 $('accountMenu').onclick=openSettings;
 if(typeof location!=='undefined'&&location.hash==='#orders-ai'){
  switchPage('Orders');history.replaceState(null,'','/#orders');openSettings()
 }
 $('closeSettings').onclick=()=>settings.close();
 settings.onclose=()=>{++settingsRequest;secret.value='';cf.value='';endpoint.value='';resetModels()};
 $('logout').onclick=async()=>{
  if(pending||conflict){message(note,'Сначала сохрани правки или обнови страницу.',true);return}
  try{await postAccount('logout');loginChannel?.postMessage('changed');location.reload()}catch(err){message(note,failAccount(err),true)}
 };
 async function saveModel(clear){
  const shared=$('useShared').value==='shared';
  if(!shared&&!clear&&!checkConnection(true))return;
  const cfg={endpoint:apiAddress()||savedEndpoint||'https://api.openai.com/v1/chat/completions',model:model.value.trim(),prompt:promptField.value,
    reasoning:model.value.trim()===qwen?effort.value:'',
    shared,clear};
  if(!shared&&(!cfg.prompt.trim()||(!clear&&!cfg.model))){message(note,'Заполни название модели и промпт.',true);return}
  if(!clear&&!cfg.shared&&secret.value.trim())cfg.key=secret.value.trim();
  secret.value='';resetModels();$('aiForm').inert=grants.inert=true;
  try{
   const result=await postAccount('ai/save',cfg);
   fillSettings(result);message(note,clear?'Ключ удалён.':'Настройки сохранены.')
  }catch(err){
   message(note,err.message==='409'?'При смене адреса задай ключ заново.':err.message==='422'?'Проверь адрес API, модель и параметры подключения.':failAccount(err),true)
  }finally{delete cfg.key;$('aiForm').inert=grants.inert=false}
 }
 $('aiForm').onsubmit=e=>{e.preventDefault();saveModel(false)};
 $('forgetKey').onclick=()=>{if(window.confirm('Удалить сохранённый ключ?'))saveModel(true)};
 const dialog=$('translateDialog'),infoAI=$('translationNote'),formAI=$('translationForm');
 const saveActions=$('translationSave'),applyOne=$('applyTranslation'),applyAll=$('applyAllTranslations');
 const replace=$('replaceTranslation');
 const proposals=new Map();
 const fullyTranslated=o=>o.titleRu&&(o.variantRu||!o.sku);
 let batch=[],pos=0,applied=0,run=0,skipped=0,single=false,proposal=null;
 function translatedFields(){
  const item=batch[pos];
  if(!proposal||!item)return;
  for(const [field,key] of [['newTitle','title'],['newVariant','variant']]){
   const input=$(field),locked=item[key+'Ru']&&!replace.checked;
   input.readOnly=!!locked;
   if(locked)input.value=item[key];
   else if(input.dataset.locked!=='false')input.value=proposal[key];
   input.dataset.locked=String(!!locked)
  }
 }
 replace.onchange=()=>{
  $('runAI').disabled=fullyTranslated(batch[pos])&&!replace.checked;
  applyOne.disabled=$('runAI').disabled;
  translatedFields()
 };
 function showProposal(result){
  proposal=result;
  for(const id of ['newTitle','newVariant'])delete $(id).dataset.locked;
  translatedFields();
  formAI.hidden=false;$('runAI').textContent='Ещё раз';
  message(infoAI,formAI.querySelector('input[readonly]')?'Переведённые поля защищены. Проверь остальные перед сохранением.':'Проверь результат. Исходный текст сохранится.')
 }
 function nextGroup(){
  return batch.slice(pos).filter(o=>!proposals.has(translationKey(o)))
 }
 function refreshTranslationActions(){
  const left=batch.length-pos;
  const missing=nextGroup().length,ready=left-missing;
  const bulk=left>1&&ready>0;
  saveActions.hidden=!ready;
  applyOne.hidden=!proposal;
  applyOne.textContent=bulk?'Только этот товар':'Применить перевод';
  applyOne.classList.toggle('main',!bulk);
  applyAll.hidden=!bulk;
  applyAll.textContent=(ready===left?'Применить ко всем':'Применить готовые')+' · '+ready;
  $('runAI').classList.toggle('main',!proposal);
  if(!proposal)$('runAI').textContent=missing>1?'Перевести · '+missing:'Перевести';
  return missing
 }
 function previewItem(){
  ++run;
  if(pos>=batch.length){dialog.close();return}
  const item=batch[pos];
  $('translateTitle').textContent=batch.length===1?'Перевод товара':'Перевод · '+(pos+1)+' из '+batch.length;
  const card=el('article','parcel-card');
  card.append(parcelCover(item),parcelText(item.original,item.sku));
  $('translationItem').replaceChildren(card);
  proposal=null;formAI.hidden=true;replace.checked=false;replace.disabled=false;
  const localized=item.titleRu||item.variantRu;
  $('replaceTranslationRow').hidden=!single||!localized;
  $('runAI').disabled=!!fullyTranslated(item);applyOne.disabled=false;
  $('skipAI').hidden=batch.length<2;$('skipAI').disabled=false;
  const cached=proposals.get(translationKey(item));
  if(cached)showProposal(cached);
  const n=refreshTranslationActions();
  if(cached)return;
  const notice=fullyTranslated(item)?'Перевод уже сохранён. Для повторного перевода разреши замену полей.':
    n>1?'Модель получит названия и варианты. Готовые переводы можно сохранить вместе или по одному.':
    localized?'Уже переведённые поля сохранятся. Остальные можно проверить перед сохранением.':
    'Модель получит исходное название, вариант и твой промпт. Перед сохранением можно поправить перевод.';
  message(infoAI,(skipped?'Уже переведено и пропущено · '+skipped+'. ':'')+notice)
 }
 function translate(items,fromCard=false){
  single=fromCard;
  const paid=items.filter(o=>!o.manual&&o.amount!==null);
  batch=single?paid:paid.filter(o=>!fullyTranslated(o));skipped=paid.length-batch.length;
  if(!batch.length){if(skipped)notify('Все выбранные товары уже переведены.');return}
  proposals.clear();pos=applied=0;previewItem();dialog.showModal()
 }
 const editor=$('itemEditor'),editForm=$('editForm'),draftName=$('nameDraft'),draftVariant=$('variantDraft');
 const editError=$('editError');
 $('editOrder').onclick=()=>{
  const o=currentOrder;
  if(o.manual)return closePanel(orderView,()=>openManual({edit:o}));
  $('sourceTitle').textContent=o.original;
  $('sourceVariant').textContent=o.sku||'Не указан';
  draftName.value=o.title;draftVariant.value=o.variant;
  editError.textContent='';
  editor.showModal();
  editor.querySelector('.edit-scroll').scrollTop=0
 };
 $('sourceCopy').onclick=()=>copyOrderText($('sourceCopy'),[currentOrder.original,currentOrder.sku].filter(Boolean).join('\n'),editor.querySelector('.source-block'));
 editor.oncancel=e=>{if(editForm.inert)e.preventDefault()};
 $('cancelDraft').onclick=editor.querySelector('.editor-dismiss').onclick=()=>editor.close();
 editForm.onsubmit=async e=>{
  e.preventDefault();
  if(editForm.inert)return;
  const o=currentOrder;
  const read=(input,old)=>input.value===old?old:input.value.trim().replace(/[\t\r\n]+/g,' ');
  const title=read(draftName,o.title),variant=read(draftVariant,o.variant);
  if(!title.trim()){editError.textContent='Укажи название товара.';draftName.focus();return}
  if(title===o.title&&variant===o.variant){editor.close();return}
  editForm.inert=true;editError.textContent='';$('keepDraft').textContent='Сохраняю…';
  try{
   await queue;
   if(pending||conflict){editError.textContent='Проверь сохранение предыдущих изменений.';return}
   const result=await postAccount('translation',{version,id:o.id,title,variant,manual:true});
   version=result.version
  }catch(err){
   editError.textContent=err.message==='422'?'Проверь название и характеристики товара.':failAccount(err);
   return
  }finally{editForm.inert=false;$('keepDraft').textContent='Сохранить'}
  updateOrderText(o,title,variant);editor.close()
 };
 $('translateOrder').onclick=()=>translate([currentOrder],true);
 $('translateSelected').hidden=false;
 $('translateSelected').onclick=()=>translate(actual.filter(o=>o.selected));
 $('configureAI').onclick=openSettings;
 $('skipAI').onclick=()=>{pos++;previewItem()};
 $('closeTranslation').onclick=()=>dialog.close();
 dialog.oncancel=e=>{if(dialog.inert)e.preventDefault()};
 dialog.onclose=()=>{++run;proposals.clear();if(applied)location.reload()};
 $('runAI').onclick=async()=>{
  const ticket=++run,item=batch[pos],again=!!proposal;
  const rows=again?[item]:nextGroup();
  $('runAI').disabled=$('skipAI').disabled=replace.disabled=true;formAI.hidden=saveActions.hidden=true;
  message(infoAI,rows.length>1?'Перевожу · '+rows.length:'Перевожу…');
  try{
   const cache=again?new Map():proposals;
   await translateRows('translate',rows,cache,()=>ticket===run);
   if(ticket!==run)return;
   showProposal(cache.get(translationKey(item)))
  }catch(err){
   if(ticket!==run)return;
   const cached=proposals.get(translationKey(item));
   if(!again&&cached)showProposal(cached);
   if(again)formAI.hidden=false;
   const problem=({partial:'Модель пропустила часть позиций.',
    '403':'Задай ключ и модель в настройках или проверь доступ к общей модели.',
    '429':'Дождись завершения предыдущего перевода.',format:'Нужен ответ JSON с текстовыми полями title и variant.'})[err.message]||aiFailure(err)||failAccount(err);
   const ready=batch.length-pos-nextGroup().length;
   message(infoAI,problem+(!again&&ready?' Готово '+ready+' из '+(batch.length-pos)+'. Остальные можно перевести после сохранения.':''),true)
  }finally{
   if(ticket===run){
    $('runAI').disabled=$('skipAI').disabled=replace.disabled=false;
    refreshTranslationActions();
    if(!saveActions.hidden)$('translateActions').scrollIntoView({block:'nearest'})
   }
  }
 };
 async function saveTranslations(all){
  if(dialog.inert||$('runAI').disabled||(!all&&!proposal))return;
  if(pending||conflict){message(infoAI,'Дождись сохранения изменений.',true);return}
  const current=batch[pos],edited=proposal&&{title:$('newTitle').value.trim(),variant:$('newVariant').value.trim()};
  if(edited&&!edited.title){message(infoAI,'Укажи название товара.',true);$('newTitle').focus();return}
  const items=[];
  if(all){
   for(const item of batch.slice(pos)){
    const fields=item===current?edited:proposals.get(translationKey(item));
    if(fields)items.push({id:item.id,...fields})
   }
   if(!items.length)return
  }
  dialog.inert=true;
  message(infoAI,all?'Сохраняю переводы · '+items.length:'Сохраняю перевод…');
  try{
   const result=await postAccount('translation',all?{version,items}:
    {version,id:current.id,...edited,replaceLocalized:single&&replace.checked});
   version=result.version;
   if(all){
    applied+=items.length;
    batch=nextGroup();pos=0;proposals.clear()
   }else{applied++;pos++}
   previewItem();
   if(all&&batch.length)message(infoAI,'Сохранено · '+items.length+'. Осталось перевести · '+batch.length+'.')
  }catch(err){message(infoAI,err.message==='422'?'Проверь названия и варианты товаров. Переводы не сохранены.':failAccount(err),true)}
  finally{dialog.inert=false}
 }
 formAI.onsubmit=e=>{e.preventDefault();return saveTranslations(false)};
 applyAll.onclick=()=>saveTranslations(true);
}else{
 $('accountMenu').onclick=()=>notify('Настройки аккаунта доступны на сервере Cargo XXL.')
}
