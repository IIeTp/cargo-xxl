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
const state={
 version:4,delivery:{},recipients:[],payments:[],
 saved:{0:{who:'Олег',currency:'BYN',cost:700},1:{who:''},2:{who:'',cost:1000,currency:'USD'}},
 orders:[1500,1000,2000].map((amount,i)=>[day+' 14:29:00',String(i),'Товар '+i,'','PDD','',1,amount,'','TRACK'+i,'demo.png']),
 ledger:[[-1500,-700],[-3000,-1400],[200,90]].map(([cny,byn],id)=>({id:id+1,date:day,posted:day,cny,byn,pdd:true,retail:true})),
 bankLinks:{0:{payment:1,share:700,kind:'exact'}}
};
let posted;
const sandbox=vm.createContext({document,window,URL,Blob,AbortSignal,TextDecoder,TextEncoder,atob,console,
 location:new URL('http://127.0.0.1:8777/#statement'),setTimeout:()=>0,clearTimeout,fetch:async(url,options)=>{
  assert.equal(url,'/api/state');
  if(options.method!=='PUT')return Response.json(state);
  posted=JSON.parse(options.body);
  return Response.json({version:5,delivery:{}})
 }});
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
assert.deepEqual(amounts('#statementRows .ledger-amount b'),['−7,00 BYN','−14,00 BYN','+0,90 BYN']);
assert.deepEqual(amounts('#statementRows .ledger-cny'),['−15,00 ¥','−30,00 ¥','+2,00 ¥']);
assert.doesNotMatch($('statementStats').textContent,/¥|CNY|USD|RUB/);
$('filterOther').onclick();
$('statementRows').querySelector('button').onclick();
assert.equal($('charged').value,'14,00');
assert.match($('paymentSource').textContent,/03.04.2026/);
assert.match($('paymentSource').textContent,/30,00 ¥/);
assert.match($('paymentSource').textContent,/14,00 BYN/);
assert.deepEqual(amounts('#picks .choice-cny'),['15,00 ¥','10,00 ¥','20,00 ¥']);
assert.deepEqual(amounts('#picks strong'),['7,00 BYN','—','—']);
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
{
 const {window,document}=parseHTML(fs.readFileSync('public/index.html','utf8'));
 const get=id=>document.getElementById(id);
 const returned={...state,orders:state.orders.slice(0,2),recipients:['Олег'],
  pdd:{0:{stage:'refunded',refresh:false}},ledger:[state.ledger[0],{...state.ledger[0],id:2,byn:680,cny:1500,refundOf:1,date:'2026-04-04'}],
  saved:{0:{who:'Олег',cost:700,currency:'BYN'},1:{who:'Олег',cost:400,currency:'BYN'}}};
 returned.orders[1][9]=returned.orders[0][9];
 const context=vm.createContext({document,window,URL,Blob,AbortSignal,TextDecoder,TextEncoder,atob,console,
  location:new URL('http://127.0.0.1:8777/#statement'),setTimeout:()=>0,clearTimeout,fetch:async()=>Response.json(returned)});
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
 const context=vm.createContext({document,window,URL,Blob,AbortSignal,TextDecoder,TextEncoder,atob,console,
  location:new URL('http://127.0.0.1:8777/#statement'),setTimeout:()=>0,clearTimeout,fetch:async()=>Response.json(grouped)});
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
 console.log('PASS: shared payments wrap inline and search keeps every share with one total.');
}
{
 const {window,document}=parseHTML(fs.readFileSync('public/index.html','utf8'));
 const get=id=>document.getElementById(id);
 const paid={...state,ledger:[{...state.ledger[0],baseCny:1500,cny:-1545},
  {...state.ledger[1],cny:-1030}]};
 const context=vm.createContext({document,window,URL,Blob,AbortSignal,TextDecoder,TextEncoder,atob,console,
  location:new URL('http://127.0.0.1:8777/#statement'),setTimeout:()=>0,clearTimeout,fetch:async()=>Response.json(paid)});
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
{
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
   if(opt.method!=='PUT')return Response.json(fixture);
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
{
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
  location:new URL('http://127.0.0.1:8777/#statement-refunds'),setTimeout:()=>0,clearTimeout,fetch:async()=>Response.json(batch)});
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
