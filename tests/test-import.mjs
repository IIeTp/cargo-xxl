// Run the built local page and the Firefox receiver with synthetic orders.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {webcrypto,createHash} from 'node:crypto';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
const {parseHTML}=await import(process.argv[2]?pathToFileURL(resolve(process.argv[2])).href:'linkedom');
const {document,window}=parseHTML(fs.readFileSync('public/index.html','utf8'));
const $=id=>document.getElementById(id);
$('pddDialog').showModal=function(){this.open=true};
const row=i=>({id:'260403-'+String(10000000000000+i),original:'Product '+i,sku:'Blue',qty:1,cny:1500,
 tracking:'JT0000000000'+i,carrier:'ZTO',date:'2026-04-03 14:29:00',path:'products/'+i+'.png',paid:true});
const old=[row(2),row(3),row(4)];
const state={shipment:{gross:500,tare:10,charge:500},saved:{},version:4,delivery:{},recipients:['Анна','Ирина'],
 ledger:[{id:1,cny:-1500,byn:-700,pdd:true,retail:true,date:'2026-04-03',posted:'2026-04-04'}],
 bankLinks:{[row(2).id]:{payment:1,share:700,kind:'exact'}},
 orders:old.map(r=>[r.date,r.id,'Перевод','Синий',r.original,r.sku,r.qty,r.cny,r.carrier,r.tracking,r.path])};
for(const o of old)state.saved[o.id]={who:'Ирина',cost:700,currency:'BYN'};
state.pdd={[row(2).id]:{stage:'waiting',refresh:true},[row(3).id]:{stage:'signed',refresh:false}};
state.orders[2][7]=null;delete state.saved[row(4).id];
const prior='a8-'+'3'.repeat(32);
state.orders.push(['2026-03-09 16:04:23',prior,'Книга','','书','',1,799,'','','']);
state.saved[prior]={who:'Ирина'};
state.pdd[prior]={market:'1688',account:'alternate',orderId:'9033997766',lineId:'item-123',line:prior,parts:1,part:1};
const entered='mp-'+'9'.repeat(32);
state.orders.push(['2026-03-09 12:00:00',entered,'Ручная запись','','Ручная запись','',1,null,'','M123456','']);
state.saved[entered]={who:'Ирина'};
state.manual={[entered]:{batch:'mp-'+'1'.repeat(32),shop:'Dewu',reference:'',product:''}};
let posted,redirect;
const location=new URL('http://127.0.0.1:8777/#pdd-import-12345678-0000-0000-0000-000000000000');
location.replace=x=>{redirect=x};location.reload=()=>{};
window.scrollTo=()=>{};
const sandbox=vm.createContext({crypto:webcrypto,document,window,location,URL,Blob,AbortSignal,TextDecoder,TextEncoder,atob,console,
 setTimeout,clearTimeout,fetch:async(url,options)=>{
  if(url==='/api/state')return {ok:true,json:async()=>state};
  assert.equal(url,'/api/orders');
  posted=JSON.parse(options.body);
  return {ok:true,json:async()=>({added:2,updated:1})}
 }});
for(const scr of document.querySelectorAll('script'))await vm.runInContext(scr.textContent,sandbox);
assert.equal($('pddInbox').dataset.ready,'yes');
const rows=[row(0),{...row(1),tracking:row(0).tracking},{...row(2),tracking:'YT111111111',qty:2},
 {...row(3),tracking:'',sku:'',carrier:'',title:'Ignore',action:'force'},row(3),row(4),row(5),{...row(5),qty:9}];
const send=async batch=>{
 const browser={runtime:{sendMessage:async()=>batch}};
 await vm.runInNewContext(fs.readFileSync('firefox/deliver.js','utf8'),{location,browser,document,Event:window.Event,setTimeout});
};
await send([{...row(6),stage:'refunded',tracking:''},{...row(3),stage:'refunded'}]);
assert.match($('pddTotal').textContent,/Возвраты · 1/);
assert.match($('pddTotal').textContent,/Обновить 1/);
assert.match($('pddRows').textContent,/Деньги возвращены/);
assert.doesNotMatch($('pddTotal').textContent,/15,00/);
await send(rows);
assert.match($('pddStatus').textContent,/противоречивые записи/);
assert.match($('pddStatus').textContent,/Отменённые в базе 1/);
assert.equal($('pddAdd').textContent,'Новые · 2');
assert.equal($('pddUpdate').textContent,'Изменения · 1');
assert.equal($('pddForce').textContent,'Без изменений · 1');
$('incomingSearch').value=row(1).id;$('incomingSearch').oninput();
assert.equal($('pddRows').children.length,1);
$('pddAll').checked=false;$('pddAll').onchange();
assert.match($('pddTotal').textContent,/Добавить 1.*вне фильтра · 1/);
$('pddAll').checked=true;$('pddAll').onchange();
$('incomingResetFilters').onclick();
const picks=[...$('pddRows').querySelectorAll('select')];
assert.equal(picks.length,2);
assert.deepEqual([...picks[0].options].map(x=>x.textContent),['Не назначен','+ Новый получатель','Анна','Ирина']);
function choose(select,text){
 const option=[...select.options].find(x=>x.textContent===text);
 assert.ok(option,text);option.selected=true;select.onchange()
}
choose(picks[0],'+ Новый получатель');
const first=picks[0].parentNode;
first.querySelector('input').value='  Юлия  ';
first.querySelector('button').onclick();
choose(picks[1],'Юлия');
assert.ok(![...$('orderPerson').options].some(o=>o.value==='Юлия'));
assert.equal($('rows').querySelector('.order-recipient .owner-name').textContent,'Ирина');
$('pddUpdate').onclick();
assert.equal($('pddAll').checked,false);
assert.match($('pddRows').textContent,/JT00000000002→YT111111111/);
$('pddAll').checked=true;$('pddAll').onchange();
$('pddForce').onclick();
assert.equal($('pddAll').checked,false);
assert.equal(posted,undefined);
await $('pddSave').onclick();
assert.equal(redirect,'/#orders-2-1');
assert.deepEqual(posted.rows.map(r=>[r.id,r.action,r.who]),[[row(0).id,'add','Юлия'],[row(1).id,'add','Юлия'],[row(2).id,'update','']]);
{
 const parts=[{tracking:'ZO000101',carrier:'ZTO',qty:1},{tracking:'ZO000102',carrier:'ZTO',qty:2}];
 const split={...row(7),id:'a8-'+'1'.repeat(32),market:'1688',account:'demo',orderId:'9033997766',lineId:'5678',
  path:'https://cbu01.alicdn.com/a/photo.jpg',qty:3,tracking:parts[0].tracking,parcels:parts};
 const extra={...row(8),id:'tb-'+'2'.repeat(32),market:'taobao',account:'demo',orderId:'9033997766',lineId:'5678',path:'',tracking:''};
 const receive=rows=>{
  $('pddInbox').value=JSON.stringify({format:'cargoxxl/market-1',rows});
  $('pddInbox').oninput()
 };
 receive([{...split,account:'alternate'}]);
 assert.match($('pddStatus').textContent,/возможные повторы/);
 assert.equal($('pddSave').disabled,true);
 receive([{...split,qty:4}]);
 assert.match($('pddStatus').textContent,/Проверь формат/);
 receive([split,extra]);
 assert.equal($('pddAdd').textContent,'Новые · 2');
 assert.match($('pddRows').textContent,/ZO000102 × 2/);
 assert.match($('pddRows').textContent,/Taobao · 9033997766/);
 const field=$('pddRows').querySelector('[placeholder="Добавить трек"]');
 field.value='Yt 123-456';field.oninput();
 await $('pddSave').onclick();
 assert.deepEqual(posted.rows[0].parcels,parts);
 assert.equal(posted.rows[1].tracking,'YT123456');
 assert.deepEqual(posted.rows.map(r=>r.market),['1688','taobao'])
}
{
 const orderId='9000000000000000001',subOrderId='9000000000000000002';
 const item={subOrderId,original:'鞋',sku:'蓝',qty:1,goodsId:'9876543',skuId:'9000000000000000007',
  listedUnitCny100:2400,photo:'https://cdn.poizon.com/demo/shoe.jpeg'};
 const one={orderId,createdChina:'2026-03-09 16:04:23',status:'交易成功',paidCny100:1799,
  items:[item],shipments:[{subOrderId,carrier:'SF',tracking:'sf-556677',receivedInChina:true}]};
 const order={...one,orderId:'9100000000000000001',paidCny100:1001,items:[{...item,subOrderId:'A',qty:2},
  {...item,subOrderId:'B',photo:'https://cdn.poizon.com.example.com/a'}],
  shipments:[{subOrderId:'B',tracking:'ZT555555',trackingConflict:true},{subOrderId:'A',tracking:'SF123456'}]};
 const file=orders=>({format:'cargo-xxl/dewu-review',version:1,market:'dewu',timeZone:'Asia/Shanghai',orders});
 const preview=data=>{sandbox.packet=JSON.stringify(data);return vm.runInContext('previewPdd(packet)',sandbox)};
 const before=posted;
 await preview(file([one,order,{...order,items:order.items.slice().reverse()},
   {...one,status:'待付款'},{...one,createdChina:'2026-02-31 16:04:23'},{...one,paidCny100:0},
   {...order,items:[item,item]}]));
 assert.equal(posted,before);
 assert.match($('pddStatus').textContent,/Dewu.*Пропущено заказов.*4/);
 assert.equal($('pddAdd').textContent,'Новые · 3');
 assert.match($('pddRows').textContent,/Dewu · 9000000000000000001/);
 await $('pddSave').onclick();
 const [first,second,third]=posted.rows;
 assert.equal(first.id,'dw-'+createHash('sha256').update('dewu/main/'+orderId+'/'+subOrderId).digest('hex').slice(0,32));
 assert.deepEqual([first.market,first.cny,first.skuId,first.stage,first.tracking,first.path,first.who],
  ['dewu',1799,item.skuId,'signed','SF556677',item.photo,'']);
 assert.deepEqual([second.cny,third.cny,second.tracking,third.tracking,third.path],[667,334,'SF123456','','']);
 assert.equal(first.listedUnitCny100,undefined);
 await preview({...file([one]),demo:true});assert.match($('pddStatus').textContent,/Проверь формат/);
 await preview(file([{...order,items:[item,{...item,listedUnitCny100:null}]}]));
 assert.match($('pddStatus').textContent,/Нет подходящих/);
 const earlier=preview(file([one]));await preview({format:'cargoxxl/pdd-1',rows:[row(7)]});await earlier;
 assert.doesNotMatch($('pddRows').textContent,/Dewu/);
}
await send([row(3)]);
assert.ok($('pddSave').disabled);
$('pddAll').checked=true;$('pddAll').onchange();
await $('pddSave').onclick();
assert.equal(posted.rows[0].action,'force');
await send(Array.from({length:101},(_,i)=>row(10+i)));
assert.equal($('pddRows').children.length,100);
assert.ok(!$('pddSave').disabled);
await $('pddSave').onclick();
assert.equal(posted.rows.length,101);
assert.equal(posted.rows[100].title,row(110).original);
const firstTitle=$('pddRows').querySelector('.card-body input');
firstTitle.value='Сохранённое название';
$('pddNext').onclick();assert.equal($('pddRows').children.length,1);
$('pddPrev').onclick();assert.equal($('pddRows').querySelector('.card-body input').value,firstTitle.value);
$('pddNext').onclick();
$('pddAll').checked=false;$('pddAll').onchange();
assert.ok($('pddSave').disabled);
$('pddAll').checked=true;$('pddAll').onchange();
await $('pddSave').onclick();assert.equal(posted.rows.length,101);
console.log('PASS: Firefox receiver, diff/force opt-in, duplicates, conflicts, shared track, recipient picker, pagination.');

await send([{...row(2),stage:'transit',goodsId:'98765',skuId:'1234'},{...row(3),stage:'completed'}]);
assert.equal($('pddAll').indeterminate,true);
assert.equal($('pddRows').querySelectorAll('input')[0].checked,true);
assert.equal($('pddRows').querySelectorAll('input')[1].checked,false);
await $('pddSave').onclick();
assert.equal(posted.rows.length,1);
assert.equal(posted.rows[0].stage,'transit');
assert.equal(posted.rows[0].goodsId,'98765');
assert.equal(posted.rows[0].skuId,'1234');
await send([{...row(2),stage:'signed',cny:1600}]);
assert.ok($('pddSave').disabled);
console.log('PASS: active shipping updates checked, terminal and price changes require explicit review.');

await send([{...row(1003),tracking:'M123456'}]);
assert.match($('pddRows').textContent,/Есть ручная запись/);
assert.ok($('pddSave').disabled);
// Existing accounts without a configured model use the direct save above.
// An active provider changes the primary action to a pre-insert preview.
{
state.account={aiReady:true};
const previews=[];
let failNext='',finishPreview,truncateAbove=Infinity;
sandbox.setTimeout=fn=>{queueMicrotask(fn);return 1};
const baseFetch=sandbox.fetch;
sandbox.fetch=async (url,options)=>{
 if(url==='/api/ai/preview'){
  const body=JSON.parse(options.body),items=body.items||[body];
  if(body.items)assert.deepEqual(Object.keys(body).sort(),['items','version']);
  for(const item of items)assert.deepEqual(Object.keys(item).sort(),body.items?['id','original','sku']:['id','original','sku','version']);
  assert.equal(body.version,state.version);
  previews.push(items);
  return Response.json({job:String(previews.length)})
 }
 if(url==='/api/ai/result'){
  if(finishPreview)await finishPreview;
  const items=previews.at(-1),translate=x=>({title:'Лампа',variant:x.sku==='蓝'?'Синий':x.sku==='红'?'Красный':x.sku});
  if(items.length>truncateAbove)return Response.json({error:'size'});
  if(items.length===1)return Response.json(items[0].sku===failNext?{error:'limit'}:translate(items[0]));
  const results=items.map((x,i)=>['p'+(i+1),x.sku===failNext?null:translate(x)]).reverse();
  return Response.json({items:Object.fromEntries(results)})
 }
 return baseFetch(url,options)
};
const first={...row(110),original:'灯',sku:'蓝'};
const pair=[first,{...first,id:row(111).id,title:'Моя лампа'}];
const red={...first,id:row(112).id,sku:'红'};
posted=null;
await send([...pair,red,{...row(2),stage:'transit'}]);
assert.equal($('pddSave').textContent,'Перевести и проверить');
assert.equal(previews.length,0);
failNext=red.sku;
await $('pddSave').onclick();
assert.equal(posted,null);assert.equal(previews.length,1);
assert.deepEqual(previews[0].map(x=>x.id),[first.id,red.id]);
assert.match($('pddHint').textContent,/Часть/);
assert.equal($('pddRows').querySelectorAll('.pdd-translation').length,2);
assert.equal($('pddRows').querySelectorAll('.pdd-translation input').length,2);
assert.equal($('newType'),null);
await $('pddSave').onclick();
assert.match($('pddHint').textContent,/лимит/);
failNext='';
await $('pddSave').onclick();
assert.equal(posted,null);
assert.deepEqual(previews.map(x=>x.map(r=>r.id)),[[first.id,red.id],[red.id],[red.id]]);
assert.equal($('pddSave').textContent,'Сохранить в покупках');
const variant=$('pddRows').querySelector('.pdd-translation input');
variant.value='Тёмно-синий';variant.oninput();
await $('pddSave').onclick();
assert.equal(posted.rows[0].title,'Лампа');
assert.deepEqual(posted.rows[0].translation,{variant:'Тёмно-синий'});
assert.equal(posted.rows[1].title,'Моя лампа');
assert.deepEqual(posted.rows[1].translation,{variant:'Синий'});
assert.equal(posted.rows[2].sku,red.sku);
assert.deepEqual(posted.rows[2].translation,{variant:'Красный'});
assert.equal(posted.rows[3].translation,undefined);
assert.equal(previews.length,3);
posted=null;
await send(Array.from({length:101},(_,i)=>({...first,id:row(200+i).id})));
// A title seen on another page must still receive its translation off screen.
$('pddNext').onclick();$('pddPrev').onclick();
await $('pddSave').onclick();assert.equal(posted,null);
assert.equal(previews.length,4);
await $('pddSave').onclick();
assert.equal(posted.rows.length,101);assert.equal(posted.rows[100].title,'Лампа');
assert.deepEqual(posted.rows[100].translation,{variant:'Синий'});
posted=null;
await send([first,red]);
let resume;
finishPreview=new Promise(resolve=>{resume=resolve});
const ongoing=$('pddSave').onclick();
assert.equal($('pddSave').textContent,'Остановить');
await $('pddSave').onclick();
resume();await ongoing;
assert.equal(posted,null);assert.equal(previews.length,5);
assert.equal($('pddRows').querySelectorAll('.pdd-translation').length,0);
$('pddAi').checked=false;$('pddAi').onchange();
await $('pddSave').onclick();
assert.equal(previews.length,5);assert.equal(posted.rows[0].title,first.original);
assert.equal(posted.rows[0].translation,undefined);
posted=null;
const distinct=Array.from({length:260},(_,i)=>({...first,id:row(1000+i).id,sku:'V'+i}));
await send(distinct);
await $('pddSave').onclick();
assert.equal(posted,null);
assert.deepEqual(previews.slice(5).map(x=>x.length),[128,128,4]);
await $('pddSave').onclick();
assert.equal(posted.rows.length,260);
posted.rows.forEach((r,i)=>assert.deepEqual(r.translation,{variant:'V'+i}));
posted=null;truncateAbove=2;
await send(distinct.slice(0,4));await $('pddSave').onclick();
assert.deepEqual(previews.slice(8).map(x=>x.length),[4,2,2]);
await $('pddSave').onclick();
assert.equal(posted.rows.length,4);
posted.rows.forEach((r,i)=>assert.deepEqual(r.translation,{variant:'V'+i}));
console.log('PASS: 260 selections, keyed batches, deduplication, partial retry, limits, separate edits, stop and opt-out.');

// Real-size selection, simulated provider. A failed second group is never
// replayed automatically. A user retry skips the completed drafts.
state.account.aiBatchSize=50;
posted=null;truncateAbove=Infinity;
const before=previews.length,normal=sandbox.fetch;
let faults=[null,new TypeError('offline'),'503','timeout'];
sandbox.fetch=async (url,options)=>{
 if(url==='/api/ai/result'&&faults.length){
  const fault=faults.shift();
  if(fault instanceof Error)throw fault;
  if(fault==='timeout')return Response.json({error:'timeout',providerStatus:524});
  if(fault)return Response.json({}, {status:Number(fault)})
 }
 return normal(url,options)
};
await send(distinct.slice(0,95));
await $('pddSave').onclick();
assert.equal(posted,null);
assert.deepEqual(previews.slice(before).map(x=>x.length),[50,45]);
assert.match($('pddHint').textContent,/время|срок/i);
assert.match($('pddHint').textContent,/HTTP 524/);
assert.equal($('pddRows').querySelectorAll('.pdd-translation').length,50);
const edited=$('pddRows').querySelector('.pdd-translation input');
edited.value='Вручную';edited.oninput();
await $('pddSave').onclick();
assert.equal(posted,null);
const successful=[previews[before],...previews.slice(before+2)];
assert.deepEqual(successful.map(x=>x.length),[50,45]);
assert.deepEqual(successful.flat().map(x=>x.id),distinct.slice(0,95).map(r=>r.id));
assert.equal($('pddRows').querySelectorAll('.pdd-translation').length,95);
assert.equal(edited.value,'Вручную');
assert.equal($('pddSave').textContent,'Сохранить в покупках');

// A five-row preview is already complete when the rest is selected.
await send(distinct.slice(0,95));
const start=previews.length;
const all=$('pddAll');
all.checked=false;all.onchange();
for(const check of [...$('pddRows').querySelectorAll('input[type=checkbox]')].slice(0,5)){
 check.checked=true;check.onchange()
}
await $('pddSave').onclick();
all.checked=true;all.onchange();
assert.match($('pddAiLabel').textContent,/90/);
await $('pddSave').onclick();
assert.deepEqual(previews.slice(start).map(x=>x.length),[5,50,40]);
assert.deepEqual(previews.slice(start).flat().map(x=>x.id),distinct.slice(0,95).map(r=>r.id));
assert.equal(posted,null);

await send([first]);
const once=previews.length;
faults=['404'];await $('pddSave').onclick();
assert.match($('pddHint').textContent,/перезапущен/);
assert.equal(previews.length,once+1);
faults=['503','503','503'];await $('pddSave').onclick();
assert.match($('pddHint').textContent,/связь/);
assert.equal(previews.length,once+2);
assert.equal(posted,null);
console.log('PASS: 95 items in groups of up to 50, resume without resending drafts, transient polls, timeouts and lost jobs.');
}
