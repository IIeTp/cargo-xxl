// SQLite is authoritative. Keep only the working set of the current tab in memory.
let version=initialState.version;
const storeStatus=$('storeStatus'), warning=$('saveWarning');
// Prices, weights, recipients and the save queue share the same mutable row.
const info=o=>o.savedRow;
function validShipment(s){
 if(!s)return false;
 const tare=s.tare===null?0:s.tare;
 return [s.gross,tare,s.charge].every(n=>Number.isSafeInteger(n)&&n>=0&&n<=999999999)&&s.gross>tare
}
const requestHeaders={...authHeaders};
if(initialState.account)requestHeaders['X-Cargo-Space']=initialState.account.space;
// A row holds flat price, weight and recipient fields. Remember its last
// confirmed values only while an edit is pending, including across retries.
const beforeEdit=new Map();
function editInfo(o){
 const row=info(o);
 if(!beforeEdit.has(o))beforeEdit.set(o,{...row});
 return row
}
let sequence=0,queue=Promise.resolve(),pending=false,conflict=false,deliveryPending=false;
function status(kind,title,detail=''){
 storeStatus.dataset.state=kind;
 storeStatus.textContent=title;
 warning.hidden=!detail;
 $('saveMessage').textContent=detail;
 $('retrySave').hidden=conflict;
}
status('ok','Сервер подключён');
async function putStateChanges(changes,payment,{pricesOnly,deliveryLoad}={}){
 const r=await fetch('/api/state',{method:'PUT',headers:requestHeaders,cache:'no-store',
  body:JSON.stringify({version,changes,payment,pricesOnly,deliveryLoad}),signal:AbortSignal.timeout(10000)});
 if(r.status===409){
  conflict=true;
  status('error','Есть другая версия','Данные изменились в другой вкладке. Запомни несохранённые правки и обнови страницу.')
 }
 if(!r.ok)throw new Error(String(r.status));
 const result=await r.json();
 version=result.version;
 return result
}
function refreshSavedState(result,{rendered=false}={}){
 let changed=false;
 if(!rendered)recalculate(result.delivery);
 const items=!rendered||result.deliveryUnchanged?[]:result.deliveryLoad?members(result.deliveryLoad):actual;
 for(const o of items){
  const cents=result.delivery[o.id];
  if(cents===o.delivery)continue;
  changed=true;
  o.delivery=cents
 }
 // Queued edits are already shown. Recipient batches wait for confirmation.
 if(!rendered||changed)refreshLogistics(false);
 status('ok','Сохранено на сервере');refreshStatement()
}
function persist(){
 const ticket=++sequence,edits=new Map();
 for(const o of beforeEdit.keys())edits.set(o,{...info(o)});
 pending=true;
 if(!conflict)status('wait','Сохраняю…');
 // Queue writes, so a quick second edit always uses the previous commit's version.
 queue=queue.then(async()=>{
  if(conflict)return false;
  const changes={},canScope=!deliveryPending&&edits.size===1;
  let deliveryLoad;
  for(const [o,row] of edits){
   const before=beforeEdit.get(o);
   if(JSON.stringify(row)===JSON.stringify(before))continue;
   changes[o.id]=row;
   // A later price edit can supersede an earlier weight or recipient
   // acknowledgement. Keep asking for delivery until we apply that result.
   if(row.grams!==before.grams||row.who!==before.who){
    deliveryPending=true;
    if(canScope)deliveryLoad=o.load?.id||0
   }
  }
  try{
   const result=await putStateChanges(changes,undefined,deliveryPending?{deliveryLoad}:{pricesOnly:true});
   if(ticket===sequence){
    beforeEdit.clear();
    pending=deliveryPending=false;
    refreshSavedState(result,{rendered:true})
   }else for(const [o,row] of edits)beforeEdit.set(o,row);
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
