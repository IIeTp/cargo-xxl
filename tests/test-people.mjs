// Test the production page with an isolated state and a recording API.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
const {parseHTML}=await import(process.argv[2]?pathToFileURL(resolve(process.argv[2])).href:'linkedom');
const {document,window}=parseHTML(fs.readFileSync('public/index.html','utf8'));
const $=id=>document.getElementById(id);
const saved={};
const state={shipment:{gross:1000,tare:0,charge:500},saved,version:4,profiles:{},delivery:{},recipients:['Анна','Ирина','Лена'],
 payments:[{name:'Анна',amount:750,day:'2026-01-15',note:'Аванс'},{name:'Лена',amount:2000,day:'2026-03-01',note:''}],
 orders:['Анна','Ирина','',null].map((name,i)=>{
  if(name!==null)saved[i]={who:name,grams:100,...(i===1?{}:{currency:'BYN',cost:1200})};
  return ['2026-01-01 09:00:00',String(i),'Товар '+i,'Белый','PDD','',i===0?2:1,name===null?null:2600,'','ABC000000'+i,'demo.png']
 })};
state.loads={1:{id:1,name:'Груз 1',status:'open',created:'2026-01-02 00:00:00',...state.shipment}};
state.membership={0:1,1:1,2:1};
state.pdd={0:{stage:'transit'},1:{stage:'signed'},2:{stage:'completed'}};
// Interleaved orders must retain every open load, or the most recent
// closed load by date and id. Explicit selections still have priority.
for(const open of [false,true]){
 const {window,document}=parseHTML(fs.readFileSync('public/index.html','utf8'));
 const get=id=>document.getElementById(id);
 const fixture={...state,recipients:['Анна'],payments:[],orders:[],membership:{},loads:{},saved:{},pdd:{}};
 for(const id of [1,2,3,4]){
  const status=open&&id%2?'open':'closed';
  fixture.loads[id]={id,status,name:'Груз '+id,created:'2026-01-02 00:00:00',
   closed:status==='open'?null:(id===4?'2026-01-03':'2026-01-04')+' 10:00:00'}
 }
 for(const [i,load] of [2,3,1,4,0,3,2,1].entries()){
  const row=state.orders[0].slice();
  row[1]=String(i);row[2]='Товар '+i;row[9]='TRACK0000'+i;
  fixture.orders.push(row);
  fixture.saved[i]={who:'Анна',currency:'BYN',cost:(i+1)*100};
  if(load)fixture.membership[i]=load
 }
 const context=vm.createContext({document,window,Event:window.Event,URL,Blob,AbortSignal,TextDecoder,TextEncoder,atob,console,
  location:new URL('http://127.0.0.1:8777/#people'),setTimeout:()=>0,clearTimeout,fetch:async()=>Response.json(fixture)});
 for(const script of document.querySelectorAll('script'))await vm.runInContext(script.textContent,context);
 assert.equal(get('accountRows').querySelector('.account-period').textContent,open?'Открытые грузы · 2':'Последний приход · Груз 3');
 const total=()=>get('accountTotal').textContent;
 assert.equal(total(),open?'19,00 BYN':'8,00 BYN');
 const select=get('peopleLoad');
 for(const [key,expected] of [['2','8,00 BYN'],['all','36,00 BYN'],['free','5,00 BYN']]){
  select.querySelector('[value="'+key+'"]').selected=true;select.onchange();
  assert.equal(total(),expected)
 }
}
state.account={space:'a'.repeat(24),login:'owner',super:true};
Object.defineProperty(document,'baseURI',{value:'http://127.0.0.1:8777/#people'});
for(const dialog of [$('personDialog'),$('reportDialog'),$('orderView'),$('photoView'),$('reportItem'),$('reportMagnified')]){
 dialog.showModal=function(){this.open=true};
 dialog.close=function(){this.open=false;this.onclose?.()}
}
window.scrollTo=()=>{};
let last;
const sandbox=vm.createContext({document,window,Event:window.Event,URL,Blob,AbortSignal,TextDecoder,TextEncoder,atob,console,
 location:new URL('http://127.0.0.1:8777/#people'),setTimeout:()=>0,clearTimeout,fetch:async(url,options)=>{
  if(url==='/api/state')return Response.json(state);
  if(url==='/api/link')return Response.json({token:JSON.parse(options.body).name==='Анна'?'a':'b'});
  if(url==='/api/report'){
   const first=JSON.parse(options.body).token==='a';
   const items=first?[
    {title:'Лампа',qty:1,cost:1500,refund:300,cny:2600,delivery:50,grams:420,status:'transit'},
    {title:'Кружка',qty:1,cost:400,cny:800,delivery:90,grams:null,status:'signed'},
    {title:'Шарф',qty:1,cost:300,cny:600,delivery:null,grams:85,status:'waiting'},
    {title:'Серьги',qty:1,cost:950,refund:910,fullRefund:true,cny:1900,delivery:150,grams:60,status:'returned'}
   ]:[];
   return Response.json({name:first?'Аня':'Ира',paid:0,items})
  }
  assert.equal(url,'/api/people');
  last=JSON.parse(options.body);assert.equal(last.version,state.version);
  state.version++;
  if(last.action==='payment')state.payments.unshift(last);
  if(last.action==='rename'){
   delete state.profiles[last.name];
   state.profiles[last.newName]=last.display;
   state.recipients=state.recipients.map(n=>n===last.name?last.newName:n);
   for(const p of state.payments)if(p.name===last.name)p.name=last.newName
  }
  return Response.json(state)
 }});
for(const scr of document.querySelectorAll('script'))await vm.runInContext(scr.textContent,sandbox);
const row=()=>document.querySelector('.account-row');
const submit=()=>$('personForm').onsubmit({preventDefault(){}});
assert.equal($('peoplePage').hidden,false);
await row().querySelector('.account-page').onclick();
assert.equal($('reportDialog').open,true);
assert.equal($('myName').textContent,'Мои покупки');
assert.equal($('myRecipient').textContent,'Аня');
assert.match($('myItems').textContent,/Лампа/);
const [lamp,cup,scarf]=$('myItems').querySelectorAll('.my-item');
assert.match(lamp.textContent,/Фактический вес · 420 г/);
assert.match(lamp.textContent,/Доставка 0,50 BYN/);
lamp.click();
assert.ok($('reportItem').open);
assert.equal($('reportTitle').textContent,'Лампа');
assert.match($('reportPrice').textContent,/12,50 BYN/);
assert.equal($('reportWeight').textContent,'420 г');
assert.match($('reportBreakdown').textContent,/Возвращено 3,00 BYN/);
assert.match($('myItems').textContent,/Возвращено 9,10 BYN/);
$('reportNext').click();
assert.equal($('reportTitle').textContent,'Кружка');
assert.equal($('reportBreakdown').textContent,'Цена не окончательная');
assert.doesNotMatch($('reportPrice').textContent,/4,90 BYN/);
$('reportNext').click();
assert.equal($('reportBreakdown').textContent,'Доставка ещё не рассчитана');
$('leaveReportItem').click();
assert.ok(!$('reportItem').open&&$('reportDialog').open);
assert.match(cup.textContent,/Ещё не взвешено/);
assert.doesNotMatch(cup.textContent,/вес|\d г/i);
// Even a stale server response with a forecast must not add it to the bill.
assert.doesNotMatch(cup.textContent,/Доставка|0,90 BYN/);
assert.match(scarf.textContent,/Фактический вес · 85 г/);
assert.match(scarf.textContent,/Доставка уточняется/);
assert.match($('myBalance').textContent,/Предварительный баланс/);
assert.match($('myBalance').textContent,/Доставка0,50 BYN/);
assert.match($('myBalance').querySelector('summary').textContent,/К доплатеЗа всё время19,50 BYNПредварительно/);
assert.equal($('openPreview').href,'http://127.0.0.1:8777/#recipient-a');
$('closePreview').onclick();
await document.querySelectorAll('.account-page')[1].onclick();
assert.equal($('myRecipient').textContent,'Ира');
assert.equal($('myItems').querySelectorAll('.my-item').length,0);
assert.equal($('myBalance').querySelectorAll('.account-totals').length,1);
$('closePreview').onclick();
const firstRows=[...$('accountRows').querySelectorAll('.account-row')];
$('peopleSearch').value='нет такого имени';$('peopleSearch').oninput();
assert.equal($('accountRows').querySelectorAll('.account-row').length,0);
$('peopleResetFilters').onclick();
assert.ok(firstRows.length&&firstRows.every((node,i)=>node===$('accountRows').children[i]),
 'a search must not rebuild unchanged balances');
assert.equal($('accountTotal').textContent,'13,00 BYN');
assert.equal($('accountPaid').textContent,'27,50 BYN');
assert.equal($('accountDebt').textContent,'5,50 BYN');
assert.equal($('accountCredit').textContent,'20,00 BYN');
assert.match($('accountHint').textContent,/без получателя · 1/);
assert.match($('accountRows').textContent,/Предварительно/);
assert.match(row().textContent,/К доплате 5,00 BYN/);
row().querySelector('.link').onclick();
assert.match($('personHistory').textContent,/Аванс/);
$('paymentAmount').value='5,23';$('paymentAmount').oninput();
assert.match($('paymentResult').textContent,/Переплата 0,23 BYN/);
await submit();assert.equal(last.amount,523);assert.equal($('accountCredit').textContent,'20,23 BYN');
row().querySelector('.link').onclick();$('payOut').onclick();
$('paymentAmount').value='100';await submit();assert.equal(last.amount,523);
$('paymentAmount').value='0,23';await submit();assert.equal(last.amount,-23);assert.match(row().textContent,/Всё оплачено/);
$('newPerson').onclick();
assert.equal($('clientName').hidden,false);assert.equal($('displayName').value,'');
$('closePerson').onclick();
row().querySelector('.account-edit').onclick();
assert.equal($('clientName').hidden,false);assert.equal($('displayName').value,'Анна');
assert.equal($('linkBlock').hidden,false);
$('displayName').value='Аня';await submit();
assert.equal(last.name,'Анна');assert.equal(last.newName,'Анна');assert.equal(last.display,'Аня');
assert.match(row().querySelector('.account-display').textContent,/Аня/);
row().querySelector('.account-edit').onclick();
assert.equal($('personName').value,'Анна');assert.equal($('displayName').value,'Аня');
$('personName').value='Алла';await submit();
assert.equal(last.display,'Аня');
assert.match(row().textContent,/Алла/);assert.match(row().textContent,/Всё оплачено/);
row().querySelector('.account-orders').onclick();
assert.equal($('rows').querySelector('.order-recipient .owner-name').textContent,'Алла');
assert.equal([...$('rows').children].filter(e=>!e.hidden).length,1);
$('orderSearch').value='ABC0000001';$('orderSearch').oninput();assert.equal($('noOrders').hidden,false);
$('resetOrders').onclick();assert.equal($('noOrders').hidden,true);
assert.equal($('ordersPage').querySelectorAll('button.photo').length,4);
const [first,missing,,cancelled]=$('rows').children;
assert.deepEqual([...$('rows').querySelectorAll('.card-china b')].map(b=>b.textContent),['В пути','Вручено','Сделка закрыта','Нет данных']);
first.querySelector('.photo img').click();
assert.equal($('orderView').open,true);
assert.ok(!$('photoView').open);
assert.equal($('detailTitle').textContent,'Товар 0');
assert.equal($('shopStatus').textContent,'В пути по Китаю');
$('syncSingle').onclick();
assert.equal($('pddInbox').dataset.order,'0');
assert.equal($('shopFeedback').hidden,false);
assert.equal($('shopStatus').textContent,'В пути по Китаю');
$('detailZoom').click();
assert.equal($('photoView').open,true);
assert.equal($('photoTitle').textContent,'Товар 0');
$('photoView').close();
assert.equal($('orderView').open,true);
$('nextOrder').onclick();
assert.equal($('shopFeedback').hidden,true);
assert.equal($('shopStatus').textContent,'Вручено в Китае');
$('nextOrder').onclick();
assert.match($('shopStatus').textContent,/нет отметки о вручении/);
$('closeOrder').onclick();
const cost=first.querySelector('.cost');
assert.equal(cost.querySelector('strong').textContent,'12,00 BYN');
assert.equal(cost.querySelector('.yuan').textContent,'26,00 ¥');
assert.match(cost.textContent,/6,00 BYN \/ шт\./);
assert.match(cost.textContent,/13,00 ¥ \/ шт\./);
assert.match(cost.textContent,/1 ¥ ≈ 0,4615 BYN/);
assert.ok(cost.querySelector('details input'));
assert.equal(first.querySelector('.finalPrice strong').textContent,'12,50 BYN');
assert.equal(first.querySelector('.shipping').textContent,'+ 0,50 BYN');
assert.equal(missing.querySelector('.cost .unknown').textContent,'Нет цены в BYN');
assert.equal(missing.querySelector('.cost .yuan').textContent,'26,00 ¥');
assert.equal(cancelled.querySelector('.cost').textContent,'—');
assert.equal(cancelled.querySelector('.order .cancel').textContent,'Отменён');
assert.equal($('sumBYN').textContent,'25,00 BYN');
assert.equal($('sum').textContent,'78,00 ¥');
$('missingOnly').onclick();
assert.equal([...$('rows').children].filter(e=>!e.hidden).length,1);
assert.ok(!missing.hidden);
assert.equal($('sumBYN').textContent,'—');
assert.equal($('sum').textContent,'26,00 ¥');
$('missingOnly').onclick();
for(const id of ['csv','copy','urls','ledgerCsv'])assert.equal($(id),null);
console.log('PASS: contributions, refunds, renaming, filtering, photos, combined BYN/CNY prices, unit costs, shipping and partial totals.');
assert.equal($('orderBatch').hidden,true);
const china=$('chinaFilter');
const visibleNames=()=>[...$('rows').children].filter(r=>!r.hidden).map(r=>r.querySelector('.card-name').textContent);
function chooseChina(value){
 // The test DOM only clears selection within the same optgroup.
 china.querySelector('option[selected]').selected=false;
 [...china.options].find(option=>option.value===value).selected=true;
 china.onchange()
}
chooseChina('pending');
assert.deepEqual(visibleNames(),['Товар 0']);
assert.equal($('allOrders').querySelector('span').textContent,'1');
assert.equal($('sumBYN').textContent,'12,50 BYN');
assert.equal($('sum').textContent,'26,00 ¥');
$('checkShown').checked=true;$('checkShown').onchange();
assert.equal($('hint').textContent,'Выбрано · 1');
assert.equal(first.querySelector('.check input').checked,true);
$('clearOrders').onclick();
chooseChina('signed');assert.deepEqual(visibleNames(),['Товар 1']);
chooseChina('completed');assert.deepEqual(visibleNames(),['Товар 2']);
chooseChina('transit');assert.deepEqual(visibleNames(),['Товар 0']);
$('orderSearch').value='ABC0000001';$('orderSearch').oninput();
assert.equal($('noOrders').hidden,false);
$('resetOrders').onclick();
assert.equal(china.value,'all');
assert.deepEqual(visibleNames(),['Товар 0','Товар 1','Товар 2']);
console.log('PASS: China delivery filter, totals, visible selection, search and reset.');
const firstPick=first.querySelector('.check input');
assert.equal(firstPick.checked,false);
firstPick.checked=true;firstPick.onchange();
assert.equal($('orderBatch').hidden,false);
assert.ok($('rows').classList.contains('selecting'));
assert.equal(first.querySelector('.card-content').inert,true);
assert.equal(missing.querySelector('button.photo').inert,true);
assert.equal($('batchAmount').textContent,'12,50 BYN · 26,00 ¥');
assert.equal($('checkShown').indeterminate,true);
$('missingOnly').onclick();
assert.equal(first.hidden,true);
assert.equal($('checkShown').checked,false);
assert.equal($('checkShown').indeterminate,false);
$('checkShown').checked=true;$('checkShown').onchange();
assert.equal($('hint').textContent,'Выбрано · 2');
assert.equal($('batchAmount').textContent,'12,50 BYN за 1 из 2 · 52,00 ¥');
const requests=[];
document.addEventListener('cargo-xxl-refresh',()=>requests.push($('pddInbox').dataset.order));
assert.equal($('syncSelected').hidden,false);
assert.equal($('syncSelected').disabled,false);
$('syncSelected').onclick();
assert.deepEqual(requests,['0,1']); // Includes the checked card hidden by the filter.
$('clearOrders').onclick();
$('syncSelected').onclick();
assert.deepEqual(requests,['0,1']);
$('missingOnly').onclick();
const cancelledPick=cancelled.querySelector('.check input');
cancelledPick.checked=true;cancelledPick.onchange();
assert.equal($('syncSelected').disabled,true);
firstPick.checked=true;firstPick.onchange();
$('syncSelected').onclick();
$('syncPdd').onclick();
assert.deepEqual(requests,['0,1','0','']);
$('clearOrders').onclick();
assert.equal($('orderBatch').hidden,true);
assert.equal(firstPick.checked,false);
assert.equal(missing.querySelector('button.photo').inert,false);
assert.equal($('rows').classList.contains('selecting'),false);
console.log('PASS: gallery starts unselected, keeps picks across filters, restores actions when cleared.');
