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
 account:{space:'a'.repeat(24),login:'owner',aiReady:false},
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
const packed={...row(50),market:'1688',account:'demo',id:'a8-'+'7'.repeat(32),orderId:'9033997788',lineId:'777',
 path:'',tracking:'PACK001',qty:3,parcels:[{tracking:'PACK001',carrier:'ZTO',qty:1},{tracking:'PACK002',carrier:'ZTO',qty:2}]};
for(const i of [1,0]){
 const id=i?'a8-'+'8'.repeat(32):packed.id,box=packed.parcels[i];
 state.orders.push([packed.date,id,'Товар','Синий',packed.original,packed.sku,box.qty,500*box.qty,box.carrier,box.tracking,'']);
 state.pdd[id]={market:packed.market,account:packed.account,orderId:packed.orderId,lineId:packed.lineId,line:packed.id,parts:2,part:i+1}
}
// readOrders maps the response to an array of the same species. Count
// full passes over that history only during a repeat preview.
let historyScans=0;
class OrderHistory extends Array{
 map(...args){historyScans++;return super.map(...args)}
 [Symbol.iterator](){if(this[0]?.id)historyScans++;return super[Symbol.iterator]()}
}
state.orders=new OrderHistory(...state.orders);
let posted,redirect,submitted;
const location=new URL('http://127.0.0.1:8777/#pdd-import-12345678-0000-0000-0000-000000000000');
location.replace=x=>{redirect=x};location.reload=()=>{};
window.scrollTo=()=>{};
const sandbox=vm.createContext({crypto:webcrypto,document,window,location,URL,Blob,AbortSignal,TextDecoder,TextEncoder,atob,console,
 setTimeout,clearTimeout,fetch:async(url,options)=>{
  if(url==='/api/state')return {ok:true,json:async()=>state};
  assert.equal(url,'/api/orders');
  assert.equal(options.headers['X-Cargo-Space'],state.account.space);
  assert.equal(options.headers['Content-Type'],'application/json');
  submitted=options.body;
  posted=JSON.parse(await submitted.text());
  return {ok:true,json:async()=>({added:2,updated:1})}
 }});
for(const scr of document.querySelectorAll('script'))await vm.runInContext(scr.textContent,sandbox);
assert.equal($('pddInbox').dataset.ready,'yes');
assert.equal($('pddInbox').dataset.transfer,'event');
const inbox=$('pddInbox');
const pushText=detail=>inbox.dispatchEvent(new window.CustomEvent('cargo-xxl-import',{detail,cancelable:true}));
assert.equal(pushText({format:'cargoxxl/pdd-1',rows:[row(0)]}),true);
assert.equal(pushText(JSON.stringify({format:'cargoxxl/pdd-1',rows:[row(0)]})),false);
assert.equal($('pddAdd').textContent,'Новые · 1');
assert.equal(inbox.value,'');
assert.equal(posted,undefined);
assert.equal(pushText('{'),false);
assert.match($('pddStatus').textContent,/Не удалось/);
const rows=[row(0),{...row(1),tracking:row(0).tracking},{...row(2),tracking:'YT111111111',qty:2},
 {...row(3),tracking:'',sku:'',carrier:'',title:'Ignore',action:'force'},row(3),row(4),row(5),{...row(5),qty:9}];
const send=async batch=>{
 const browser={runtime:{sendMessage:async()=>batch}};
 await vm.runInNewContext(fs.readFileSync('firefox/deliver.js','utf8'),{location,browser,document,
  Event:window.Event,CustomEvent:window.CustomEvent,setTimeout});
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
 receive([packed]);
 assert.equal($('pddForce').textContent,'Без изменений · 1');
 assert.equal($('pddSave').disabled,true);
 const reordered={...packed,parcels:packed.parcels.map(({qty,tracking,carrier})=>({qty,carrier,tracking}))};
 receive([reordered]);
 assert.equal($('pddForce').textContent,'Без изменений · 1','box field order has no effect on a replay');
 receive([packed,reordered]);
 assert.match($('pddStatus').textContent,/Повторы 1/);
 assert.doesNotMatch($('pddStatus').textContent,/противоречивые записи/);
 assert.equal($('pddForce').textContent,'Без изменений · 1');
 const alternative={...reordered,parcels:[reordered.parcels[0],{...reordered.parcels[1],carrier:'SF'}]};
 receive([alternative]);
 assert.equal($('pddUpdate').textContent,'Изменения · 1');
 assert.equal($('pddSave').disabled,true);
 receive([packed,alternative]);
 assert.match($('pddStatus').textContent,/противоречивые записи/);
 const parcels=[{tracking:'PACK003',carrier:'SF',qty:2},{tracking:'PACK004',carrier:'SF',qty:2}];
 receive([{...packed,stage:'transit',parcels,goodsId:'99',skuId:'55',tracking:'PACK003',carrier:'SF',
  qty:4,cny:1700,date:'2026-04-04 15:10:00',original:'Bag',sku:'Pink',path:split.path}]);
 assert.deepEqual([...$('pddRows').querySelectorAll('.pdd-diff small')].map(e=>e.textContent),
  ['Статус в Китае','Состав посылок','ID товара','ID варианта','Трек','Перевозчик',
   'Цена','Количество','Оформлен','Название','Вариант','Фото']);
 assert.match($('pddRows').textContent,/PACK001 × 1 · PACK002 × 2→PACK003 × 2 · PACK004 × 2/);
 assert.match($('pddRows').textContent,/Цена.*15,00.*17,00/);
 assert.match($('pddRows').textContent,/Количество3→4/);
 assert.match($('pddRows').textContent,/ВариантBlue→Pink/);
 assert.equal($('pddSave').disabled,true);
 receive([{...split,account:'alternate'}]);
 assert.match($('pddStatus').textContent,/возможные повторы/);
 assert.equal($('pddSave').disabled,true);
 receive([{...split,orderId:packed.orderId,lineId:'item-5678'}]);
 assert.match($('pddStatus').textContent,/возможные повторы/);
 assert.equal($('pddSave').disabled,true);
 receive([{...split,orderId:packed.orderId,lineId:'5678'}]);
 assert.doesNotMatch($('pddStatus').textContent,/возможные повторы/);
 assert.equal($('pddSave').disabled,false);
 // With stable native line IDs on both sides, the ID already identifies
 // the purchase. Don't construct one secondary key per saved order.
 const stopKeys=vm.runInContext(`(()=>{
  const add=Set.prototype.add;
  let copies=0;
  Set.prototype.add=function(key){
   if(key==='1688/demo/9033997788')copies++;
   return add.call(this,key)
  };
  return ()=>{Set.prototype.add=add;return copies}
 })()`,sandbox);
 receive([packed]);
 assert.equal(stopKeys(),0);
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
 assert.deepEqual(posted.rows.map(r=>r.market),['1688','taobao']);
 const batch=[split,...Array.from({length:128},(_,i)=>({...extra,id:'tb-'+String(i).padStart(32,'0'),lineId:String(i+100)}))];
 receive(batch);
 const track=$('pddRows').querySelector('[placeholder="Добавить трек"]');
 track.value='test';track.oninput();
 const previous=posted;
 await $('pddSave').onclick();
 assert.equal(posted,previous);
 assert.match($('pddHint').textContent,/Проверь трек/);
 track.value='Yt 123-456';track.oninput();
 await $('pddSave').onclick();
 assert.equal(posted.rowFormat,'market-v1');
 assert.equal(posted.rows.length,129);
 batch.forEach((r,i)=>assert.deepEqual(posted.rows[i],[r.date,r.id,r.original,r.original,r.sku,r.carrier,
  i===1?'YT123456':r.tracking,r.path,'',r.qty,r.cny,true,'add',null,null,null,null,
  r.market,r.account,r.orderId,r.lineId,r.parcels??null]))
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
 const preview=data=>{$('pddInbox').value=JSON.stringify(data);return $('pddInbox').oninput()};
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

const large=Array.from({length:128},(_,i)=>row(400+i));
Object.assign(large[0],{stage:'signed',goodsId:'1234',skuId:'5678'});
for(const bad of [
 {tracking:'AB123'}, {tracking:'A'.repeat(49)}, {tracking:'AB1234\n'}, {tracking:['AB1234']},
 {id:row(410).id+'\0'}, {id:'260403-'+'0'.repeat(25)}, {id:[row(410).id]},
 {date:'2026-04-03\t14:29:00'}, {date:[row(410).date]},
 {path:'img/../test.png'}, {path:'img//test.png'}, {path:'a'.repeat(513)}, {path:['img/test.png']},
 {goodsId:123}, {goodsId:'1'.repeat(33)}, {skuId:null}, {skuId:'a'}, {stage:'cancelled'},
 {sku:'\u007f'}, {carrier:'A\nB'}, {original:'   '}
]){
 await send([{...row(410),...bad}]);
 assert.match($('pddStatus').textContent,/Проверь формат/,JSON.stringify(bad));
 assert.ok($('pddCommit').hidden)
}
// Each field with an explicit ASCII alphabet needs one validation pass.
// Matching a tracking number to a manual entry also calls normal().
const stopFieldCount=vm.runInContext(`(values=>{
 const test=RegExp.prototype.test;
 const seen=Object.fromEntries(values.map(v=>[v,0]));
 RegExp.prototype.test=function(value){
  if(typeof value==='string'&&Object.hasOwn(seen,value))seen[value]++;
  return test.call(this,value)
 };
 return ()=>{RegExp.prototype.test=test;return Object.values(seen)}
})`,sandbox)(['id','date','tracking','path'].map(k=>large[0][k]));
await send(large);
assert.deepEqual([...stopFieldCount()],[1,large.length,2,1]);
// A single click must not allocate selections spanning the other pages.
const stopCounting=vm.runInContext(`(()=>{
 const filter=Array.prototype.filter;
 let scans=0;
 Array.prototype.filter=function(...args){
  if(this.length>100)scans++;
  return filter.apply(this,args)
 };
 return ()=>{Array.prototype.filter=filter;return scans}
})()`,sandbox);
const pick=$('pddRows').querySelector('input[type=checkbox]');
const fullTotal=$('pddTotal').textContent;
pick.checked=false;pick.onchange();
assert.match($('pddTotal').textContent,/Добавить 127 /);
assert.ok($('pddAll').indeterminate);
pick.onchange();
assert.match($('pddTotal').textContent,/Добавить 127 /);
pick.checked=true;pick.onchange();
assert.equal($('pddTotal').textContent,fullTotal);
assert.equal(stopCounting(),0);
await $('pddSave').onclick();
assert.equal(posted.rowFormat,'pdd-v1');
assert.equal(posted.version,state.version);
assert.ok(submitted instanceof Blob,'reuse the UTF-8 bytes checked against the import limit');
assert.equal(submitted.type,'application/json');
assert.equal(submitted.size,Buffer.byteLength(JSON.stringify(posted)));
assert.equal(posted.rows.length,128);
large.forEach((r,i)=>assert.deepEqual(posted.rows[i],[r.date,r.id,r.original,r.original,r.sku,r.carrier,r.tracking,
 r.path,'',r.qty,r.cny,true,'add',r.stage??null,r.goodsId??null,r.skuId??null,null]));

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
assert.match($('pddRows').querySelector('.pdd-changes').textContent,/Цена.*15,00.*16,00/);
const paymentEdit=$('pddRows').querySelector('input[type=checkbox]');
paymentEdit.checked=true;paymentEdit.onchange();
assert.match($('pddHint').textContent,/Сумма банка/);
paymentEdit.checked=false;paymentEdit.onchange();
assert.doesNotMatch($('pddHint').textContent,/Сумма банка/);
{
 const purchases=[row(604),{...row(605),cny:2333},{...row(606),stage:'refunded'},row(3)];
 await send(purchases);
 const original=$('pddTotal').textContent;
 assert.match(original,/Добавить 2.*38,33.*Возвраты · 1/);
 const firstId=()=>$('pddRows').querySelector('input[type=checkbox]').getAttribute('aria-label');
 const setSort=value=>{
  const field=$('incomingSort');
  const choice=[...field.options].find(opt=>opt.value===value);
  choice.selected=true;
  assert.equal(field.value,value);
  field.onchange()
 };
 setSort('price');assert.ok(firstId().endsWith(row(605).id));
 setSort('default');assert.ok(firstId().endsWith(row(604).id));
 $('incomingSearch').value=row(606).id;$('incomingSearch').oninput();
 const one=$('pddRows').querySelector('input[type=checkbox]');
 one.checked=false;one.onchange();
 assert.match($('pddTotal').textContent,/Добавить 2.*38,33.*вне фильтра · 2/);
 assert.doesNotMatch($('pddHint').textContent,/Возвраты/);
 one.checked=true;one.onchange();
 $('incomingResetFilters').onclick();
 assert.equal($('pddTotal').textContent,original);
 $('pddForce').onclick();$('pddAll').checked=true;$('pddAll').onchange();
 assert.match($('pddTotal').textContent,/Принудительно 1/);
 $('pddAdd').onclick();$('pddAll').checked=false;$('pddAll').onchange();
 assert.equal($('pddTotal').textContent,'Принудительно 1');
 assert.equal($('pddSave').disabled,false)
}
// A repeat preview needs no copies of unchanged orders. Count only the
// old field snapshots built inside the application's own JS realm.
vm.runInContext(`
 globalThis.copiedOrders=0;
 const nativeEntries=Object.fromEntries;
 Object.fromEntries=entries=>{
  const record=nativeEntries(entries);
  if(Object.hasOwn(record,'stage')&&Object.hasOwn(record,'cny'))copiedOrders++;
  return record
 }
`,sandbox);
historyScans=0;
await send([row(2),row(3)]);
assert.equal($('pddForce').textContent,'Без изменений · 2');
assert.equal(historyScans,1,'one pass to index saved, cancelled, manual and split purchases');
assert.equal(sandbox.copiedOrders,0);
vm.runInContext('Object.fromEntries=nativeEntries',sandbox);
console.log('PASS: active shipping updates checked, terminal and price changes require explicit review.');

await send([{...row(1003),tracking:'M123456'}]);
assert.match($('pddRows').textContent,/Есть ручная запись/);
assert.ok($('pddSave').disabled);
// Existing accounts without a configured model use the direct save above.
// An active provider changes the primary action to a pre-insert preview.
{
// Saving provider settings updates the active account in place.
state.account.aiReady=true;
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
const previewChecks=$('pddRows').querySelectorAll('input[type=checkbox]');
previewChecks[0].checked=false;previewChecks[0].onchange();
assert.match($('pddAiLabel').textContent,/оставшиеся · 1/);
previewChecks[2].checked=false;previewChecks[2].onchange();
assert.equal($('pddAiChoice').hidden,true);
previewChecks[0].checked=true;previewChecks[0].onchange();
previewChecks[2].checked=true;previewChecks[2].onchange();
assert.equal($('pddAiChoice').hidden,false);
assert.match($('pddHint').textContent,/Переведено · 2 из 3/);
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
assert.equal(posted.rowFormat,'pdd-v1');
posted.rows.forEach((r,i)=>assert.deepEqual(r[16],{variant:'V'+i}));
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
