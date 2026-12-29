// Exercise the built UI without connecting to a real account or database.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
const {parseHTML}=await import(process.argv[2]?pathToFileURL(resolve(process.argv[2])).href:'linkedom');
const {document,window}=parseHTML(fs.readFileSync('public/index.html','utf8'));
const $=id=>document.getElementById(id);
const day='2026-04-03';
function rowsResponse(state){
 const {orders,saved,bankLinks,pdd={},...rest}=state;
 const marketDetails=[];
 const rows=orders.map(row=>{
  const id=row[1],s=saved[id],b=bankLinks[id],m=pdd[id];
  if(m?.market)marketDetails.push([id,m.market,'demo','12345678',id,[null]]);
  return [...row,s.who,s.grams,s.cost,s.currency,b?.payment,b?.kind,b?.share,
   m?.stage||'transit','1000','1001',1,1,0,null]
 });
 const bankChannels={1:['pdd','CNY'],2:['taobao','CNY'],4:['1688','USD']};
 const ledger=state.ledger.map(r=>[r.id,r.date,r.posted,r.pdd?1:r.market==='taobao'?2:4,
  r.usd??r.cny,r.byn,r.fee??0,Number(r.retail),r.refundOf,r.baseCny]);
 return {...rest,rowFormat:1,orders:rows,marketDetails,ledger,bankChannels}
}
const state={
 version:4,delivery:{},recipients:[],payments:[],
 saved:{0:{who:'Олег',currency:'BYN',cost:700},1:{who:''},2:{who:'',cost:1000,currency:'USD'}},
 orders:[1500,1000,2000].map((amount,i)=>[day+' 14:29:00',String(i),'Товар '+i,'','PDD','',1,amount,'','TRACK'+i,'demo.png']),
 ledger:[[-1500,-700],[-3000,-1400],[200,90]].map(([cny,byn],id)=>({id:id+1,date:day,posted:day,cny,byn,pdd:true,retail:true})),
 bankLinks:{0:{payment:1,share:700,kind:'exact'}}
};
for(const compact of [false,true]){
 const {window,document}=parseHTML(fs.readFileSync('public/index.html','utf8'));
 const get=id=>document.getElementById(id);
 const ledger=state.ledger.map((entry,i)=>({...entry,date:['2026-04-03','2026-06-07','2026-01-02'][i]}));
 const snapshot=compact?rowsResponse({...state,ledger}):{...state,ledger};
 let iterations=0;
 // Fixed columns from read-ledger.sql need no iterator per row or channel.
 if(compact)for(const row of [...snapshot.ledger,...Object.values(snapshot.bankChannels)]){
  row[Symbol.iterator]=function(){iterations++;return Array.prototype[Symbol.iterator].call(this)}
 }
 const context=vm.createContext({document,window,URL,Blob,AbortSignal,TextDecoder,TextEncoder,atob,console,
  location:{hash:'#orders'},setTimeout:()=>0,clearTimeout,
  fetch:async()=>compact?{ok:true,json:async()=>snapshot}:Response.json(snapshot)});
 for(const scr of document.querySelectorAll('script'))await vm.runInContext(scr.textContent,context);
 assert.equal(iterations,0,'avoid iterating over fixed bank columns');
 const first=get('statementStats').firstElementChild;
 assert.ok(first);
 get('goBank').onclick();
 assert.match(get('pdfPeriod').textContent,/2 января.*7 июня.*2026/);
 assert.match(get('statementStats').textContent,/Списания · 2.*21,00 BYN.*Зачисления · 1.*0,90 BYN/);
 assert.equal(get('netSpent').textContent,'20,10 BYN');
 get('goOrders').onclick();
 get('goBank').onclick();
 assert.equal(get('statementStats').firstElementChild,first);
}
// Badge counts and status filters must agree even in the full history.
{
 const {window,document}=parseHTML(fs.readFileSync('public/index.html','utf8'));
 const get=id=>document.getElementById(id);
 const snapshot=rowsResponse(state);
 snapshot.parcelStatuses={TRACK0:'delivered',TRACK1:'arrived',TRACK2:'lost'};
 const context=vm.createContext({document,window,URL,Blob,AbortSignal,TextDecoder,TextEncoder,atob,console,
  location:{hash:'#orders'},setTimeout:()=>0,clearTimeout,fetch:async()=>({ok:true,json:async()=>snapshot})});
 for(const scr of document.querySelectorAll('script'))await vm.runInContext(scr.textContent,context);
 const keys=['allOrders','receivedOrders','onTheWay','missingOnly'];
 const counts=()=>keys.map(id=>get(id).querySelector('span').textContent);
 assert.deepEqual(counts(),['1','1','0','1']);
 get('loadFilter').querySelector('[value="all"]').selected=true;
 get('loadFilter').onchange();
 const history=['3','2','0','1'];
 assert.deepEqual(counts(),history);
 for(const [i,id] of keys.entries()){
  get(id).onclick();
  assert.equal(get('orderCount').textContent,'Pinduoduo · '+history[i]+' из 3');
  assert.deepEqual(counts(),history)
 }
 assert.match([...get('rows').children].find(row=>!row.hidden).textContent,/Товар 1/)
}
// The compact response lists commercial lines separately. Box positions
// come from the line, even when the purchases arrived in a different order.
for(const reversed of [false,true]){
 const {window,document}=parseHTML(fs.readFileSync('public/index.html','utf8'));
 const snapshot=rowsResponse(state);
 if(!reversed)[snapshot.orders[0],snapshot.orders[1]]=[snapshot.orders[1],snapshot.orders[0]];
 const split=['1','1688','demo','12345678','item',[null,'0']];
 const extra=['2','taobao','other','87654321','other',[null]];
 snapshot.marketDetails=[split,extra];
 snapshot.manual={2:{batch:'mp-12345678',shop:'Dewu',reference:'ABCDE',product:''}};
 let iterations=0,indexed=0,converted;
 class TrackIndexes extends Map{
  set(key,value){
   if(value?.id===key&&value.qty&&value.tracking)indexed++;
   return super.set(key,value)
  }
 }
 for(const line of snapshot.marketDetails){
  line[Symbol.iterator]=function(){iterations++;return Array.prototype[Symbol.iterator].call(this)}
 }
 snapshot.orders.map=function(fn){return converted=Array.prototype.map.call(this,fn)};
 const context=vm.createContext({document,window,URL,Blob,AbortSignal,TextDecoder,TextEncoder,atob,console,Map:TrackIndexes,
  location:{hash:'#orders'},setTimeout:()=>0,clearTimeout,fetch:async()=>({ok:true,json:async()=>snapshot})});
 for(const scr of document.querySelectorAll('script'))await vm.runInContext(scr.textContent,context);
 if(!reversed)[converted[0],converted[1]]=[converted[1],converted[0]];
 assert.equal(indexed,reversed?3:0,'build at most one lookup table, only when box order differs');
 assert.deepEqual(converted.map(o=>[o.market,o.account,o.orderId,o.line,o.part,o.parts]),[
  ['1688','demo','12345678','1',2,2],['1688','demo','12345678','1',1,2],
  ['manual:Dewu',undefined,'ABCDE',undefined,undefined,undefined]
 ]);
 assert.deepEqual(converted.map(o=>[o.stage,o.titleRu,o.variantRu]),[
  ['transit',true,false],['transit',true,false],[undefined,undefined,undefined]
 ]);
 assert.equal(iterations,0,'fixed market columns need no iterator per commercial line')
}
// The bank accepts both the Chinese date and the local date in Minsk.
for(const compact of [false,true]){
 const {window,document}=parseHTML(fs.readFileSync('public/index.html','utf8'));
 const cases=[
  [day+' 01:00:00',1500,false],
  ['2026-04-04 04:59:59',1500,false],
  ['2026-04-04 05:00:00',1500,true],
  ['invalid',1500,true],
  [day+' 16:00:00',1499,true]
 ];
 const paid={...state,orders:[],bankLinks:{},saved:{},ledger:[]};
 for(const [i,[date,amount]] of cases.entries()){
  paid.orders.push([date,String(i),'Товар '+i,'','PDD','',1,amount,'','TRACK'+i,'demo.png']);
  paid.bankLinks[i]={...state.bankLinks[0],payment:i+1};
  paid.saved[i]={...state.saved[0]};
  paid.ledger.push({...state.ledger[0],id:i+1})
 }
 const context=vm.createContext({document,window,URL,Blob,AbortSignal,TextDecoder,TextEncoder,atob,console,
  location:new URL('http://127.0.0.1:8777/#statement'),setTimeout:()=>0,clearTimeout,
  fetch:async()=>Response.json(compact?rowsResponse(paid):paid)});
 for(const scr of document.querySelectorAll('script'))await vm.runInContext(scr.textContent,context);
 const items=[...document.querySelectorAll('#statementRows .ledger-item')];
 assert.equal(items.length,cases.length);
 for(const [i,[date,amount,review]] of cases.entries()){
  const item=items.find(node=>node.textContent.includes('Товар '+i));
  assert.equal(item.textContent.includes('Проверь сумму и дату'),review,date+' '+amount)
 }
}
for(const unchanged of [false,true]){
 const {window,document}=parseHTML(fs.readFileSync('public/index.html','utf8'));
 const get=id=>document.getElementById(id);
 const nav=[];
 const context=vm.createContext({document,window,URL,Blob,AbortSignal,TextDecoder,TextEncoder,atob,console,
  location:{hash:'#statement',replace:to=>nav.push(to),reload:()=>nav.push('reload')},
  setTimeout:()=>0,clearTimeout,fetch:async url=>url==='/api/bank'?
   Response.json({added:0},{headers:unchanged?{'X-Cargo-Unchanged':'1'}:{}}):Response.json(state)});
 for(const scr of document.querySelectorAll('script'))await vm.runInContext(scr.textContent,context);
 get('ledgerSearch').value='TRACK0';get('ledgerSearch').oninput();
 const row=get('statementRows').firstElementChild;
 assert.ok(row);
 const input=get('statementFile');
 let clicks=0;
 input.addEventListener('click',()=>++clicks);
 get('ledgerAdd').onclick();
 assert.equal(clicks,1);
 // Cancelling a native picker does not trigger a change event. Leave
 // the current statement and its filters in place while it is open.
 assert.equal(get('statement').hidden,false);
 assert.equal(get('manualBank').hidden,true);
 assert.equal(get('pickAll').querySelector('span').textContent,'0');
 assert.equal(get('statementRows').firstElementChild,row);
 assert.equal(get('pdfStatus').closest('[hidden]'),null);
 Object.defineProperty(input,'files',{value:[{size:4194305}],configurable:true});
 await input.onchange();
 assert.match(get('pdfStatus').textContent,/4 МБ/);
 assert.equal(get('statementRows').firstElementChild,row);
 Object.defineProperty(input,'files',{value:[new Blob(['sample'])]});
 await input.onchange();
 assert.equal(document.querySelector('main').inert,false);
 assert.deepEqual(nav,unchanged?[]:['/#statement-0','reload']);
 if(unchanged){
  assert.equal(get('statement').hidden,false);
  assert.equal(get('manualBank').hidden,true);
  assert.equal(get('pdfStatus').textContent,'');
  assert.match(get('notice').textContent,/Новых операций нет/);
  assert.equal(get('ledgerSearch').value,'TRACK0');
  assert.equal(get('statementRows').firstElementChild,row);
 }
}
let posted;
let token=0;
const idle=new Map();
const sandbox=vm.createContext({document,window,URL,Blob,AbortSignal,TextDecoder,TextEncoder,atob,console,
 performance,requestIdleCallback:fn=>{idle.set(++token,fn);return token},cancelIdleCallback:id=>idle.delete(id),
 location:new URL('http://127.0.0.1:8777/#statement'),setTimeout:()=>0,clearTimeout,fetch:async(url,options)=>{
  assert.equal(url,'/api/state');
  if(options.method!=='PUT')return Response.json(state);
  posted=JSON.parse(options.body);
  return Response.json({version:5,delivery:{}})
 }});
function idleStep(budget){
 const [id,run]=idle.entries().next().value;
 idle.delete(id);
 run({timeRemaining:()=>budget})
}
// The imported labels are already uppercase ASCII. Neither building the
// index nor reading the same statuses should require Unicode normalization.
const normalized=[],indexed=[],dates=[],trackLookups=[];
const fixed=[];
sandbox.noteFixed=value=>fixed.push(value);
sandbox.noteLookup=key=>trackLookups.push(key);
sandbox.noteDate=value=>{if(value===day)dates.push(value)};
sandbox.noteTrack=value=>{if(/^TRACK\d+$/.test(value))normalized.push(value)};
sandbox.noteIndex=value=>{
 if(value.startsWith('Pinduoduo '+day+' '))indexed.push('payment');
 else if(value.startsWith('Товар ')&&value.includes('TRACK'))indexed.push('product')
};
vm.runInContext(`
 const toFixed=Number.prototype.toFixed;
 Number.prototype.toFixed=function(digits){
  if(digits===2)noteFixed(Number(this));
  return toFixed.call(this,digits)
 };
 const getMapEntry=Map.prototype.get;
 Map.prototype.get=function(key){
  if(typeof key==='string'&&key.startsWith('TRACK'))noteLookup(key);
  return getMapEntry.call(this,key)
 };
 const normalizeString=String.prototype.normalize;
 const splitString=String.prototype.split;
 String.prototype.split=function(separator,limit){
  if(separator==='-')noteDate(String(this));
  return splitString.call(this,separator,limit)
 };
 String.prototype.normalize=function(form){
  if(form==='NFKC')noteTrack(String(this));
  return normalizeString.call(this,form)
 };
 for(const name of ['toLocaleLowerCase','toLowerCase']){
  const lowerString=String.prototype[name];
  String.prototype[name]=function(...args){
   noteIndex(String(this));
   return lowerString.apply(this,args)
  };
 }
`,sandbox);
for(const scr of document.querySelectorAll('script'))await vm.runInContext(scr.textContent,sandbox);
assert.equal($('bankPage').hidden,false);
assert.equal($('bankPage').querySelector('.amountRow select,textarea'),null);
assert.ok([...$('bankPage').querySelectorAll('select')].every(node=>node.closest('.list-filters')));
for(const id of ['currency','sms','parse','parseHint'])assert.equal($(id),null);
assert.equal(document.querySelector('[for="charged"]').textContent,'Сумма списания, BYN');
assert.doesNotMatch($('bankPage').textContent,/SMS|Валюта/i);
const amounts=selector=>[...document.querySelectorAll(selector)].map(e=>e.textContent);
assert.deepEqual(amounts('#statementStats strong'),['21,00 BYN','0,90 BYN']);
assert.equal($('netSpent').textContent,'20,10 BYN');
assert.match($('pdfPeriod').textContent,/3 апреля 2026/);
$('filterAll').onclick();
assert.deepEqual(normalized,[],'canonical labels went through Unicode normalization');
const beforeFilter=trackLookups.length;
const badges=['allOrders','receivedOrders','onTheWay','missingOnly'].map(id=>$(id).querySelector('span').firstChild);
assert.deepEqual(badges.map(n=>n.textContent),['3','0','3','2']);
$('onTheWay').onclick();
$('receivedOrders').onclick();
assert.match($('orderCount').textContent,/· 0 из 3$/);
$('missingOnly').onclick();
assert.match($('orderCount').textContent,/· 2 из 3$/);
$('allOrders').onclick();
assert.match($('orderCount').textContent,/· 3 из 3$/);
assert.ok(badges.every(n=>n.isConnected),'switching status must reuse the same counts');
assert.equal(trackLookups.length,beforeFilter,'unchanged status filters should reuse the resolved parcel state');
assert.deepEqual(amounts('#statementRows .ledger-amount b'),['−7,00 BYN','−14,00 BYN','+0,90 BYN']);
assert.deepEqual(amounts('#statementRows .ledger-cny'),['−15,00 ¥','−30,00 ¥','+2,00 ¥']);
assert.doesNotMatch($('statementStats').textContent,/¥|CNY|USD|RUB/);
// Opening and switching tabs need no search index. Subsequent queries reuse
// the same projection, including the decimal separator accepted by the UI.
assert.deepEqual(indexed,[]);
const ledgerQuery=value=>{$('ledgerSearch').value=value;$('ledgerSearch').oninput()};
$('ledgerSearch').focus();
assert.equal(idle.size,1);
idleStep(0);
assert.deepEqual(indexed,[]);
$('ledgerSearch').blur();
assert.equal(idle.size,0);
$('ledgerSearch').focus();
const beforeDates=dates.length;
const beforeFixed=fixed.length;
while(idle.size)idleStep(10);
assert.equal(indexed.filter(kind=>kind==='payment').length,state.ledger.length);
assert.equal(dates.length,beforeDates,'reuse formatted payment dates while indexing');
assert.equal(fixed.length,beforeFixed,'index integer amounts without floating-point formatting');
const allPayments=[...$('statementRows').children];
ledgerQuery('03.04.2026');
assert.equal(amounts('#statementRows .ledger-amount b').length,3);
assert.ok(allPayments.every((node,i)=>node===$('statementRows').children[i]),'reuse the same payment rows after filtering');
ledgerQuery('Товар 0');
assert.deepEqual(amounts('#statementRows .ledger-amount b'),['−7,00 BYN']);
const solePayment=$('statementRows').firstElementChild;
ledgerQuery('тОвАР 0');
assert.ok(solePayment===$('statementRows').firstElementChild,'keep the row for an equivalent query');
assert.deepEqual(amounts('#statementRows .ledger-amount b'),['−7,00 BYN']);
ledgerQuery('14.00');
assert.deepEqual(amounts('#statementRows .ledger-amount b'),['−14,00 BYN']);
ledgerQuery('15,00 ¥ ТОВАР 0');
assert.deepEqual(amounts('#statementRows .ledger-amount b'),['−7,00 BYN']);
// Returning to the statement with an active query preserves the selection
// and the index until the purchases or their parcel data change.
const visiblePayment=$('statementRows').firstElementChild;
$('goOrders').onclick();
$('goBank').onclick();
assert.deepEqual(amounts('#statementRows .ledger-amount b'),['−7,00 BYN']);
assert.ok(visiblePayment===$('statementRows').firstElementChild,'keep the unchanged payment card');
$('showManual').onclick();
$('returnStatement').onclick();
assert.ok(visiblePayment===$('statementRows').firstElementChild,'manual pairing did not change the payment');
ledgerQuery('');
assert.equal(indexed.filter(kind=>kind==='payment').length,state.ledger.length);
assert.equal(indexed.filter(kind=>kind==='product').length,1);
$('ledgerSearch').blur();
$('filterOther').onclick();
$('statementRows').querySelector('button').onclick();
assert.equal($('charged').value,'14,00');
assert.match($('paymentSource').textContent,/03.04.2026/);
assert.match($('paymentSource').textContent,/30,00 ¥/);
assert.match($('paymentSource').textContent,/14,00 BYN/);
assert.deepEqual(amounts('#picks .choice-cny'),['15,00 ¥','10,00 ¥','20,00 ¥']);
assert.deepEqual(amounts('#picks strong'),['7,00 BYN','—','—']);
assert.equal(indexed.filter(kind=>kind==='product').length,1);
$('pickSearch').focus();
assert.equal(idle.size,1);
$('pickSearch').blur();
assert.equal(idle.size,0);
const visible=()=>[...$('picks').children].filter(row=>!row.hidden).map(row=>row.querySelector('.card-name').textContent);
const search=value=>{$('pickSearch').value=value;$('pickSearch').oninput()};
assert.deepEqual(amounts('#pickStatus span'),['3','2','1']);
$('manualPerson').querySelector('[value="Олег"]').selected=true;$('manualPerson').onchange();
assert.deepEqual(visible(),['Товар 0']);
$('manualResetFilters').onclick();
assert.equal(visible().length,3);
$('pickPaid').onclick();
assert.deepEqual(visible(),['Товар 0']);
search('олег');
assert.equal(indexed.filter(kind=>kind==='product').length,state.orders.length);
assert.deepEqual(amounts('#pickStatus span'),['1','0','1']);
$('pickMissing').onclick();
assert.equal($('noPicks').hidden,false);
assert.deepEqual(visible(),[]);
$('pickReset').onclick();
assert.equal($('noPicks').hidden,true);
assert.equal(visible().length,3);
$('pickMissing').onclick();
assert.deepEqual(visible(),['Товар 1','Товар 2']);
for(const value of ['10,00','10.00','10 ¥','¥10.00']){
 search(value);assert.deepEqual(visible(),['Товар 1'])
}
search('track1');
assert.deepEqual(visible(),['Товар 1']);
search('');
for(const checkbox of [...$('picks').querySelectorAll('input')].slice(1)){
 checkbox.checked=true;checkbox.onchange()
}
assert.deepEqual(amounts('#preview b'),['4,67 BYN','9,33 BYN']);
assert.match($('sums').textContent,/30,00 ¥/);
assert.match($('sums').textContent,/совпадает/);
search('ТОВАР 2');
assert.match($('sums').textContent,/скрыто фильтром · 1/);
$('pickPaid').onclick();
assert.equal($('noPicks').hidden,false);
assert.deepEqual(amounts('#preview b'),['4,67 BYN','9,33 BYN']);
$('pickReset').onclick();
assert.deepEqual([...$('picks').querySelectorAll('input')].map(e=>e.checked),[false,true,true]);
for(const value of ['','0','-1','1,234','12 USD','12 CNY','0,01']){
 $('charged').value=value;$('charged').oninput();
 assert.equal($('commit').disabled,true);
 $('commit').onclick();
 assert.equal(posted,undefined)
}
$('charged').value='14,02';$('charged').oninput();
assert.equal($('commit').disabled,false);
assert.match($('paymentSource').textContent,/14,00 BYN/);
assert.match($('preview').textContent,/Итого 14,02 BYN/);
assert.doesNotMatch($('bankPage').textContent,/USD|RUB/);
$('commit').onclick();
await new Promise(resolve=>setImmediate(resolve));
assert.deepEqual(posted.changes,{1:{who:'',currency:'BYN',cost:467},2:{who:'',currency:'BYN',cost:935}});
$('goBank').onclick();
assert.equal($('paymentSource').textContent,'');
assert.deepEqual(amounts('#pickStatus span'),['3','0','3']);
$('pickMissing').onclick();
assert.equal($('noPicks').hidden,false);
$('pickPaid').onclick();
assert.deepEqual(amounts('#picks strong'),['7,00 BYN','4,67 BYN','9,35 BYN']);
console.log('PASS: BYN ledger, manual pairing, payment filters, search, hidden selections, validation and split rounding.');
for(const compact of [false,true]){
 const {window,document}=parseHTML(fs.readFileSync('public/index.html','utf8'));
 const get=id=>document.getElementById(id);
 const returned={...state,orders:state.orders.slice(0,2).map(row=>[...row]),recipients:['Олег'],
  pdd:{0:{stage:'refunded',refresh:false}},ledger:[state.ledger[0],{...state.ledger[0],id:2,byn:680,cny:1500,refundOf:1,date:'2026-04-04'}],
  saved:{0:{who:'Олег',cost:700,currency:'BYN'},1:{who:'Олег',cost:400,currency:'BYN'}}};
 returned.orders[1][9]=returned.orders[0][9];
 const context=vm.createContext({document,window,URL,Blob,AbortSignal,TextDecoder,TextEncoder,atob,console,
  location:new URL('http://127.0.0.1:8777/#statement'),setTimeout:()=>0,clearTimeout,fetch:async()=>Response.json(compact?rowsResponse(returned):returned)});
 for(const scr of document.querySelectorAll('script'))await vm.runInContext(scr.textContent,context);
 assert.equal(get('filterOther').textContent,'Без пары 0');
 assert.equal(get('filterRefund').textContent,'Возвраты 1');
 assert.equal(get('filterCredit').hidden,true);
 assert.match(get('statementRows').textContent,/Возвращено 04.04.2026/);
 assert.match(get('statementRows').textContent,/\+6,80 BYN · \+15,00 ¥/);
 get('filterRefund').onclick();
 assert.match(get('statementRows').textContent,/Товар 0/);
 assert.match(get('statementRows').textContent,/Разница −0,20 BYN/);
 assert.equal(get('netSpent').textContent,'0,20 BYN');
 assert.equal(get('filterAll').textContent,'Все 2');
 get('filterOther').onclick();
 assert.equal(get('statementRows').children.length,0);
 const cards=get('rows').children;
 assert.equal(cards[0].hidden,true);
 assert.equal(cards[1].hidden,false);
 assert.equal(cards[0].querySelector('.tag').textContent,'Возврат');
 assert.equal(cards[1].querySelector('.tag').textContent,'В пути');
 assert.match(cards[0].querySelector('.refund-price').textContent,/6,80 BYN/);
 assert.equal(get('unassignedOrders').querySelector('.tab-count').textContent,'1');
 assert.equal(get('accountDebt').textContent,'4,00 BYN');
 assert.equal(get('accountTotal').textContent,'4,00 BYN');
 console.log('PASS: refund history, credited amount, net difference and unaffected second order on the same track.');
}
{
 const {window,document}=parseHTML(fs.readFileSync('public/index.html','utf8'));
 const get=id=>document.getElementById(id);
 const grouped={...state,bankLinks:{...state.bankLinks,1:{payment:2,share:467,kind:'split'},2:{payment:2,share:933,kind:'split'}}};
 const context=vm.createContext({document,window,URL,Blob,AbortSignal,TextDecoder,TextEncoder,atob,console,innerWidth:1200,
  location:new URL('http://127.0.0.1:8777/#statement'),setTimeout:()=>0,clearTimeout,
  fetch:async(url,opt)=>Response.json(opt.method==='PUT'?{version:5,delivery:{}}:grouped)});
 for(const scr of document.querySelectorAll('script'))await vm.runInContext(scr.textContent,context);
 const grid=get('statementRows');
 assert.equal(grid.children.length,3,'Every paid item occupies one regular gallery cell');
 assert.equal(grid.querySelectorAll('.gallery-group').length,2);
 assert.equal(grid.querySelectorAll('.ledger-batch').length,2,'A payment can wrap around a two-column grid');
 assert.equal(grid.textContent.split('14,00 BYN').length,2,'Show the total only once');
 get('ledgerSearch').value='TRACK2';get('ledgerSearch').oninput();
 assert.equal(grid.children.length,2);
 assert.equal(grid.querySelectorAll('.ledger-batch').length,1);
 assert.match(grid.querySelector('.ledger-batch').textContent,/Общий платёж.*14,00 BYN · 30,00 ¥/);
 assert.equal(get('ledgerStatus').querySelector('span').textContent,'Списаний · 1 · Позиций · 2');
 assert.equal(get('ledgerStatus').querySelector('strong').textContent,'14,00 BYN');
 get('ledgerSearch').value='Олег';get('ledgerSearch').oninput();
 assert.equal(grid.children.length,1);
 get('goScan').onclick();
 get('track').value='TRACK0';
 get('searchBox').onsubmit({preventDefault(){}});
 const recipient=get('rec-0');
 recipient.querySelector('option').selected=true;
 recipient.onchange();
 get('goBank').onclick();
 assert.equal(grid.children.length,0,'Changing the owner while scanning invalidates the statement index');
 get('ledgerSearch').value='TRACK0';get('ledgerSearch').oninput();
 assert.equal(grid.children.length,1);
 console.log('PASS: shared payments wrap inline and search keeps every share with one total.');
}
for(const compact of [false,true]){
 const {window,document}=parseHTML(fs.readFileSync('public/index.html','utf8'));
 const get=id=>document.getElementById(id);
 const paid={...state,ledger:[{...state.ledger[0],baseCny:1500,cny:-1545},
  {...state.ledger[1],cny:-1030}]};
 const context=vm.createContext({document,window,URL,Blob,AbortSignal,TextDecoder,TextEncoder,atob,console,
  location:new URL('http://127.0.0.1:8777/#statement'),setTimeout:()=>0,clearTimeout,fetch:async()=>Response.json(compact?rowsResponse(paid):paid)});
 for(const scr of document.querySelectorAll('script'))await vm.runInContext(scr.textContent,context);
 const grid=get('statementRows');
 assert.match(grid.textContent,/3%.*0,45 ¥/);
 assert.doesNotMatch(grid.textContent,/Проверь сумму/);
 get('ledgerSearch').value='15,00';get('ledgerSearch').oninput();
 assert.match(grid.textContent,/15,45 ¥/);
 get('ledgerSearch').value='';get('filterOther').onclick();
 grid.querySelector('button').onclick();
 assert.match(get('paymentSource').textContent,/3%/);
 get('pickSearch').value='10,30';get('pickSearch').oninput();
 const item=[...get('picks').children].find(row=>!row.hidden);
 assert.match(item.textContent,/Товар 1/);
 const input=item.querySelector('input');input.checked=true;input.onchange();
 assert.match(get('sums').textContent,/3%.*0,30 ¥/);
 console.log('PASS: show inferred fee, search net and gross CNY, manual matching.')
}
for(const compact of [false,true]){
 const {window,document}=parseHTML(fs.readFileSync('public/index.html','utf8'));
 const get=id=>document.getElementById(id);
 const dollar={id:1,date:day,posted:day,usd:-820,byn:-2400,market:'1688',retail:true,pdd:false};
 const fixture={...state,orders:state.orders,saved:{0:{who:'',currency:'BYN',cost:2400},1:{who:''},2:{who:''}},
  pdd:{0:{market:'1688'},1:{market:'1688'},2:{market:'taobao'}},
  bankLinks:{0:{payment:1,kind:'exact',share:2400}},
  ledger:[dollar,{...dollar,id:2,usd:-740,byn:-2150},{...state.ledger[1],id:3,pdd:false,market:'taobao'}]};
 let body;
 const context=vm.createContext({document,window,URL,Blob,AbortSignal,TextDecoder,TextEncoder,atob,console,
  location:{hash:'#statement',replace(){},reload(){}},setTimeout:()=>0,clearTimeout,fetch:async(url,opt)=>{
   if(opt.method!=='PUT')return Response.json(compact?rowsResponse(fixture):fixture);
   body=JSON.parse(opt.body);return Response.json({version:5})
  }});
 for(const scr of document.querySelectorAll('script'))await vm.runInContext(scr.textContent,context);
 const grid=get('statementRows');
 assert.match(grid.textContent,/8,20 USD/);
 assert.doesNotMatch(grid.textContent,/NaN|Проверь сумму|8,20 ¥/);
 get('filterOther').onclick();
 assert.match(grid.textContent,/Taobao/);
 get('ledgerSearch').value='usd';get('ledgerSearch').oninput();
 assert.match(grid.textContent,/7,40 USD/);
 assert.doesNotMatch(grid.textContent,/Taobao/);
 grid.querySelector('button').onclick();
 assert.match(get('paymentSource').textContent,/21,50 BYN · 7,40 USD/);
 get('pickMissing').onclick();
 const visible=[...get('picks').children].filter(e=>!e.hidden);
 assert.equal(visible.length,1);
 const input=visible[0].querySelector('input');input.checked=true;input.onchange();
 assert.doesNotMatch(get('sums').textContent,/NaN|совпадает|комиссия/);
 await get('commit').onclick();
 assert.equal(body.payment,2);
 assert.deepEqual(body.changes,{'1':{who:'',cost:2150,currency:'BYN'}});
 console.log('PASS: 1688 USD labels and search, isolated store choices and linking to a statement debit.')
}
for(const compact of [false,true]){
 const {window,document}=parseHTML(fs.readFileSync('public/index.html','utf8'));
 const get=id=>document.getElementById(id);
 // A full refund applies to just one product on a shared track. The other
 // keeps its measured delivery and both of its partial credits.
 const ledger=[
  {...state.ledger[0],byn:-2500,cny:-5500},
  {...state.ledger[2],id:2,byn:1200,cny:2600},
  {...state.ledger[2],id:3,byn:150,cny:300}
 ];
 const batch={...state,recipients:['Олег'],orders:state.orders.slice(0,2).map(row=>[...row.slice(0,9),'COMMON',row[10]]),
  saved:{0:{who:'Олег',cost:700,currency:'BYN',grams:100},1:{who:'Олег',cost:1800,currency:'BYN',grams:200}},
  membership:{0:1,1:1},loads:{1:{id:1,name:'Груз',status:'open',created:'2026-03-01 00:00:00',gross:300,tare:0,charge:600,localCharge:0}},
  bankLinks:{0:{payment:1,share:700,kind:'split'},1:{payment:1,share:1800,kind:'split'}},ledger,
  creditLinks:{0:[{credit:2,share:680,full:true}],1:[{credit:2,share:320,full:false},{credit:3,share:150,full:false}]}};
 const context=vm.createContext({document,window,URL,Blob,AbortSignal,TextDecoder,TextEncoder,atob,console,
  location:new URL('http://127.0.0.1:8777/#statement-refunds'),setTimeout:()=>0,clearTimeout,
  fetch:async()=>Response.json(compact?rowsResponse(batch):batch)});
 for(const scr of document.querySelectorAll('script'))await vm.runInContext(scr.textContent,context);
 assert.equal(get('filterCredit').textContent,'Зачисления 1');
 assert.equal(get('filterRefund').textContent,'Возвраты 2');
 assert.equal(get('filterAll').textContent,'Все 3');
 assert.equal(get('netSpent').textContent,'11,50 BYN');
 assert.equal(get('accountDebt').textContent,'17,30 BYN');
 assert.equal(get('accountTotal').textContent,'17,30 BYN');
 assert.deepEqual([...get('statementRows').querySelectorAll('.ledger-item .ledger-amount b')].map(e=>e.textContent),
  ['+6,80 BYN','+3,20 BYN','+1,50 BYN']);
 get('filterCredit').onclick();
 assert.equal(get('statementRows').children.length,1);
 assert.match(get('ledgerStatus').textContent,/2,00 BYN/);
 console.log('PASS: shared track and split debit, balances with full and partial refunds, remaining credit and bank totals.');
}
