// SQLite is authoritative. Keep only the working set of the current tab in memory.
let version=initialState.version;
const saved=initialState.saved;
const storeStatus=$('storeStatus'), warning=$('saveWarning');
const info=o=>saved[o.id]||(saved[o.id]={});
function validShipment(s){
 if(!s)return false;
 const tare=s.tare===null?0:s.tare;
 return [s.gross,tare,s.charge].every(n=>Number.isSafeInteger(n)&&n>=0&&n<=999999999)&&s.gross>tare
}
const requestHeaders={...authHeaders};
if(initialState.account)requestHeaders['X-Cargo-Space']=initialState.account.space;
let confirmed=JSON.parse(JSON.stringify(saved));
let sequence=0,queue=Promise.resolve(),pending=false,conflict=false;
function status(kind,title,detail=''){
 storeStatus.dataset.state=kind;
 storeStatus.textContent=title;
 warning.hidden=!detail;
 $('saveMessage').textContent=detail;
 $('retrySave').hidden=conflict;
}
status('ok','Сервер подключён');
async function putStateChanges(changes,payment){
 const r=await fetch('/api/state',{method:'PUT',headers:requestHeaders,cache:'no-store',
  body:JSON.stringify({version,changes,payment}),signal:AbortSignal.timeout(10000)});
 if(r.status===409){
  conflict=true;
  status('error','Есть другая версия','Данные изменились в другой вкладке. Запомни несохранённые правки и обнови страницу.')
 }
 if(!r.ok)throw new Error(String(r.status));
 const result=await r.json();
 version=result.version;
 return result
}
function refreshSavedState(result){
 for(const o of actual){
  const cents=result.delivery[o.id];
  if(cents===undefined)delivery.delete(o);else delivery.set(o,cents)
 }
 refreshLogistics(false);
 status('ok','Сохранено на сервере');refreshStatement()
}
function persist(){
 const ticket=++sequence, edits={};
 for(const o of actual)edits[o.id]={...info(o)};
 pending=true;
 if(!conflict)status('wait','Сохраняю…');
 // Queue writes, so a quick second edit always uses the previous commit's version.
 queue=queue.then(async()=>{
  if(conflict)return false;
  const changes={};
  for(const [id,row] of Object.entries(edits)){
   if(JSON.stringify(row)!==JSON.stringify(confirmed[id]))changes[id]=row;
  }
  try{
   const result=await putStateChanges(changes);
   confirmed=edits;
   if(ticket===sequence){
    pending=false;
    refreshSavedState(result)
   }
   return true
  }catch(e){
   if(!conflict&&ticket===sequence)status('error','Не сохранено',e.message==='422'?'Проверь вес, получателя и параметры груза.':'Сервер не подтвердил запись. Не закрывай вкладку. Проверь подключение и повтори сохранение.');
   return false
  }
 });
 return queue
}
async function savedNotice(success){
 const done=persist(),ticket=sequence;
 const ok=await done;
 if(ok&&ticket===sequence)notify(success);
 return ok
}
$('retrySave').onclick=()=>savedNotice('Изменения сохранены');
$('reloadState').onclick=()=>location.reload();
window.addEventListener('beforeunload',event=>{
 if(pending){event.preventDefault();event.returnValue=true}
});
