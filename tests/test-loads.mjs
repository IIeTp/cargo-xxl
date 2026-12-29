// Exercise the built UI against an isolated C server, never the live database.
import {strict as assert} from 'node:assert';
import {checkArrivals} from './arrivals.mjs';
import {spawn,execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import {once} from 'node:events';
import vm from 'node:vm';
import {resolve,join} from 'node:path';
import {pathToFileURL} from 'node:url';
const {parseHTML}=await import(process.argv[2]?pathToFileURL(resolve(process.argv[2])).href:'linkedom');
const dir=fs.mkdtempSync(join(os.tmpdir(),'cargo-ui-'));
const db=join(dir,'test.sqlite3');
const port=execFileSync('python3',['-c',`
import socket,sqlite3,sys
with sqlite3.connect(sys.argv[1]) as db:
 db.executescript(open('schema.sql').read())
 db.execute("INSERT INTO shipment(id,gross,tare,charge,sample) VALUES(1,1000,0,500,'')")
with socket.socket() as sock:
 sock.bind(('127.0.0.1',0))
 print(sock.getsockname()[1])
`,db]).toString().trim();
const server=spawn('./build/cargo',[db,'public/index.html',port],{stdio:['ignore','pipe','inherit']});
try{
 const started=await once(server.stdout,'data');
 const base='http://127.0.0.1:'+port;
 assert.ok(started[0].toString().includes(base));
 const login=await fetch(base+'/api/setup',{method:'POST',headers:{'X-Cargo':'8777','Content-Type':'application/json'},body:JSON.stringify({login:'admin',password:'only-in-tests-123'})});
 assert.equal(login.status,200);
 const headers={'X-Cargo':'8777',Origin:base,Cookie:login.headers.get('set-cookie').split(';')[0]};
 const request=(path,options={})=>fetch(base+path,{...options,headers:{...headers,...options.headers}});
 const read=async()=>await (await request('/api/state')).json();
 const initial=await read();headers['X-Cargo-Space']=initial.account.space;
 const rows=['YT000001','YT000001','YT000002'].map((tracking,i)=>({
  id:'260403-'+(10000000000000+i),tracking,title:'Товар '+i,who:'Анна',original:'商品',sku:'',qty:1,
  stage:i===2?'transit':'waiting',goodsId:'12345678901234567',cny:1300,carrier:'ZTO',date:'2026-04-03 14:29:00',path:'products/'+i+'.png',paid:true
 }));
 async function post(url,data,method='POST'){
  const r=await request(url,{method,headers:{'Content-Type':'application/json'},body:JSON.stringify(data)});
  assert.equal(r.status,200);return r.json()
 }
 await post('/api/orders',{version:initial.version,rows});
 await post('/api/state',{version:(await read()).version,changes:Object.fromEntries(rows.map(o=>[o.id,{who:'Анна',grams:100,currency:'BYN',cost:500}]))},'PUT');
 const {document,window}=parseHTML(await (await request('/')).text());
 Object.defineProperty(document,'baseURI',{value:base+'/#freight'});
 const $=id=>document.getElementById(id);
 for(const d of document.querySelectorAll('dialog')){
  d.showModal=()=>{d.open=true};d.close=()=>{d.open=false}
 }
 window.scrollY=0;
 window.scrollTo=(_,y)=>{window.scrollY=y};
 const sandbox=vm.createContext({document,window,URL,Blob,AbortSignal,TextDecoder,TextEncoder,atob,console,innerWidth:1000,
  location:new URL(base+'/#freight'),setTimeout:()=>0,clearTimeout,fetch:request});
 for(const script of document.querySelectorAll('script'))await vm.runInContext(script.textContent,sandbox);
 const event={preventDefault(){}};
 const confirm=async()=>{
  assert.equal($('loadDialog').open,true);
  await $('loadForm').onsubmit(event);
  assert.equal($('loadError').textContent,'');assert.equal($('loadDialog').open,false)
 };
 const action=label=>[...$('loadActions').querySelectorAll('button')].find(x=>x.textContent===label);
 assert.equal($('freightPage').hidden,false);
 assert.equal($('unassignedOrders').textContent,'Без груза 2');
 $('newLoad').onclick();$('loadName').value='Первый';await confirm();
 $('manageLoad').onclick();assert.ok($('loadMenu').open);
 assert.ok($('viewLoadOrders').hidden&&$('checkLoadArrival').hidden);
 assert.ok(!action('Удалить груз').hidden&&action('Закрыть груз').hidden);
 $('dismissLoadMenu').onclick();
 $('collectParcels').onclick();
 assert.equal($('pickParcels').children.length,2);
 const list=$('pickParcels'),all=$('pickAllParcels'),search=$('parcelQuery');
 const checks=[...list.querySelectorAll('input[type=checkbox]')];
 assert.equal(list.querySelectorAll('img.thumbnail').length,3);
 assert.equal(list.firstElementChild.querySelectorAll('img').length,2);
 assert.ok($('saveLoad').disabled);
 const query=value=>{search.value=value;search.oninput()};
 const toggleAll=value=>{all.checked=value;all.onchange()};
 toggleAll(true);assert.ok(checks.every(c=>c.checked));
 assert.equal($('saveLoad').textContent,'Добавить в груз · 2');
 query('Товар 1');assert.equal(list.children[1].hidden,true);
 assert.equal(list.children[0].hidden,false);
 toggleAll(false);assert.deepEqual(checks.map(c=>c.checked),[false,true]);
 assert.equal($('saveLoad').textContent,'Добавить в груз · 1');
 query('нет такого');assert.ok(all.disabled);assert.equal($('pickEmpty').hidden,false);
 query('аННа');assert.equal(all.indeterminate,true);
 $('clearParcelPicks').onclick();assert.ok(checks.every(c=>!c.checked));
 assert.ok($('saveLoad').disabled);
 query('yt000001');toggleAll(true);
 assert.equal(all.indeterminate,false);assert.equal(all.checked,true);
 query('');assert.equal(all.indeterminate,true);
 assert.deepEqual(checks.map(c=>c.checked),[true,false]);
 await confirm();
 const contents=$('loadParcels');
 // Current receipts only contain the two assigned products. Contributions
 // and the debt are lifetime values, including the third, unassigned order.
 assert.equal($('peopleLoad').value,'current');
 assert.equal($('accountTotal').textContent,'10,00 BYN');
 assert.equal($('accountDebt').textContent,'15,00 BYN');
 assert.match($('accountRows').textContent,/Покупки · 2/);
 $('peopleLoad').querySelector('[value="1"]').selected=true;$('peopleLoad').onchange();
 await $('accountRows').querySelector('.account-page').onclick();
 assert.match($('openPreview').href,/\?load=1$/);
 assert.equal($('myItems').querySelectorAll('.my-item').length,2);
 $('closePreview').onclick();
 $('accountRows').querySelector('.link').onclick();
 $('personSummary').querySelector('button').onclick();
 assert.equal($('personView').querySelectorAll('.personalItem').length,2);
 $('personal').close();$('personDialog').close();
 $('peopleScope').querySelector('[data-scope="all"]').onclick();
 assert.equal($('accountTotal').textContent,'15,00 BYN');
 assert.equal(contents.children.length,2,'a shared track keeps a card per purchase');
 assert.equal(contents.querySelectorAll('.gallery-group').length,2);
 assert.match(contents.querySelector('.track-band').textContent,/Общая посылка.*YT000001/);
 assert.deepEqual([...contents.querySelectorAll('.item-name')].map(e=>e.textContent),['Товар 0','Товар 1']);
 $('contentsSearch').value='товар 1';$('contentsSearch').oninput();
 assert.equal(contents.querySelectorAll('.gallery-group').length,2,'a matching item keeps its entire parcel');
 $('contentsSearch').value='нет такого товара';$('contentsSearch').oninput();
 assert.equal(contents.querySelectorAll('.load-parcel').length,0);
 assert.match($('loadStats').textContent,/2 из 2/);
 $('contentsResetFilters').onclick();
 const linked=[...contents.querySelectorAll('.check input')];
 linked[1].checked=true;linked[1].onchange();
 assert.ok(linked.every(box=>box.checked));
 assert.equal($('moveLoadParcels').textContent,'Перенести · 1');
 $('moveLoadParcels').onclick();
 assert.match($('loadPrompt').textContent,/Посылок · 1.*Позиций · 2/);
 $('cancelLoad').onclick();
 $('clearLoadPicks').onclick();
 assert.ok(linked.every(box=>!box.checked));
 assert.match($('loadStats').textContent,/2 из 2/);
 // Actual payment may be known before the scale gives a packaging weight.
 assert.ok(!$('viewLoadOrders').hidden&&$('checkLoadArrival').hidden===false);
 // A shortcut inside one load must not limit the scanner to its members.
 $('manageLoad').onclick();$('checkLoadArrival').onclick();
 assert.equal($('arrivalScope'),null);
 assert.equal($('flowPanel').hidden,false);
 assert.equal($('arrivalCount').textContent,'Прибыло 0 из 2');
 const parcelTitles=()=>[...$('arrivalList').querySelectorAll('.item-name')].map(e=>e.textContent);
 const originalParcels=parcelTitles();
 assert.equal(originalParcels.length,2);
 $('arrivalSort').querySelector('[value="low"]').selected=true;$('arrivalSort').onchange();
 assert.deepEqual(parcelTitles(),[...originalParcels].reverse());
 $('arrivalResetFilters').onclick();
 assert.deepEqual(parcelTitles(),originalParcels,'sorting must not change the default order');
 for(const [text,n] of [['000001 аННа',1],['аннА zTo',2],['000002 анна sf',0]]){
  $('arrivalSearch').value=text;$('arrivalSearch').oninput();
  assert.equal(parcelTitles().length,n,text)
 }
 $('arrivalSearch').value='YT000001';$('arrivalSearch').oninput();
 assert.equal($('arrivalList').querySelectorAll('.arrival-card').length,1);
 const period=$('peopleLoad');
 period.querySelector('[value="parcel:arrived"]').selected=true;period.onchange();
 assert.equal($('accountTotal').textContent,'0,00 BYN');
 $('track').value='yt-000 002';await $('searchBox').onsubmit(event);
 assert.equal($('accountTotal').textContent,'5,00 BYN','the selected parcel state should follow the scan');
 assert.equal($('eventKind').textContent,'Посылка прибыла');
 assert.match($('eventDetail').textContent,/^Без груза · Товар 2/);
 assert.equal($('arrivalCount').textContent,'Прибыло 1 из 2');
 $('arrivalResetFilters').onclick();
 $('showReceived').onclick();
 const undoExternal=$('arrivalList').querySelector('.undo-arrival');
 await undoExternal.onclick();await undoExternal.onclick();
 assert.equal($('accountTotal').textContent,'0,00 BYN','undo must remove the purchase from the selected period');
 $('peopleScope').querySelector('[data-scope="all"]').onclick();
 assert.deepEqual((await read()).arrivals,{});
 $('weighMode').onclick();$('goFreight').onclick();
 assert.ok(!action('Удалить груз').hidden&&!action('Закрыть груз').hidden);
 const priorRemoval=await read();
 $('manageLoad').onclick();action('Удалить груз').onclick();
 assert.ok($('removeDialog').open&&!$('loadMenu').open);
 assert.match($('removeSubject').textContent,/Первый/);
 $('cancelRemoval').onclick();
 assert.deepEqual(await read(),priorRemoval);
 assert.equal($('shipmentCost').textContent,'Указать');
 $('editShipment').onclick();assert.ok($('deliveryDialog').open);
 assert.equal($('tare').hasAttribute('required'),false);
 $('gross').value='50800';$('tare').value='';$('charge').value='650,01';$('localCharge').value='0,00';
 $('shipment').oninput();
 assert.equal($('deliveryTotal').textContent,'650,01 BYN');
 assert.match($('reconcile').textContent,/вес упаковки/);
 await $('shipment').onsubmit(event);
 assert.equal($('paramsHint').textContent,'');
 assert.equal($('deliveryDialog').open,false);
 assert.equal($('shipmentCost').textContent,'650,01 BYN');
 assert.match($('shipmentSummary').textContent,/Упаковка не указана/);
 const unpriced=await read(),loadId=unpriced.membership[rows[0].id];
 assert.equal(unpriced.loads[loadId].tare,null);
 assert.equal(unpriced.loads[loadId].charge,65001);
 assert.deepEqual(unpriced.delivery,{});assert.deepEqual(unpriced.estimatedGrams,{});
 assert.equal($('accountTotal').textContent,'15,00 BYN');
 assert.equal($('tare').value,'');
 $('localCharge').value='2,50';await $('shipment').onsubmit(event);
 assert.equal($('deliveryTotal').textContent,'652,51 BYN');
 assert.equal($('accountTotal').textContent,'15,00 BYN');
 $('gross').value='200';$('charge').value='1,00';$('localCharge').value='0,50';$('tare').value='0';
 await $('shipment').onsubmit(event);
 assert.equal($('accountTotal').textContent,'16,50 BYN');
 assert.equal((await read()).loads[loadId].tare,0);
 assert.match($('shipmentSummary').textContent,/Упаковка 0 г/);
 $('tare').value='';await $('shipment').onsubmit(event);
 assert.equal($('accountTotal').textContent,'15,00 BYN');
 assert.deepEqual((await read()).delivery,{});
 assert.equal($('deliveryTotal').textContent,'1,50 BYN');
 console.log('PASS: save BYN with packaging unknown, explicit zero enables pricing, clearing removes delivery from balances.');
 $('gross').value='250';$('tare').value='50';$('charge').value='1,95';$('localCharge').value='';
 $('shipment').oninput();
 assert.equal($('deliveryTotal').textContent,'1,95 BYN');
 const beforeCharge=await read();
 for(const bad of ['-1','abc','0,123','9999999,99']){
  $('localCharge').value=bad;$('shipment').oninput();
  assert.equal($('deliveryTotal').textContent,'—');
  await $('shipment').onsubmit(event);
  assert.match($('paramsHint').textContent,/суммы в BYN/);
  assert.deepEqual(await read(),beforeCharge)
 }
 $('localCharge').value='0.55';$('shipment').oninput();
 assert.equal($('deliveryTotal').textContent,'2,50 BYN');
 assert.match($('rates').textContent,/12,5000 BYN/);
 assert.match($('rates').textContent,/Распределено2,50 BYN/);
 assert.equal($('accountTotal').textContent,'15,00 BYN');
 await $('shipment').onsubmit(event);
 assert.equal($('paramsHint').textContent,'');
 assert.equal($('accountTotal').textContent,'17,50 BYN');
 // Removing a measurement preserves the internal allocation but removes it from the bill.
 $('rows').querySelector('.openParcel').onclick();
 const editor=$('result').querySelector('.weigh');
 const input=editor.querySelector('input');input.select=()=>{};
 editor.onsubmit(event);input.value='';await editor.onsubmit(event);
 const provisional=await read();
 assert.equal(provisional.saved[rows[0].id].grams,undefined);
 assert.equal(provisional.estimatedGrams[rows[0].id],100);
 assert.equal(provisional.delivery[rows[0].id],125);
 assert.doesNotMatch($('loadParcels').textContent,/предварительн|≈/i);
 assert.deepEqual([...$('loadParcels').querySelectorAll('.item-foot')].map(e=>e.textContent),['Без веса','100 г']);
 assert.equal(input.value,'');
 assert.doesNotMatch(editor.textContent,/BYN|доставк|Доля упаковки/i);
 const firstCard=$('rows').firstElementChild;
 const cardCharges=firstCard.querySelector('.cardcost').lastElementChild;
 assert.ok(cardCharges.hidden);
 assert.ok(firstCard.querySelector('.finalPrice').hidden);
 assert.equal(firstCard.querySelector('.shipping'),null);
 assert.doesNotMatch(firstCard.querySelector('.cardcost').textContent,/6,25 BYN|С доставкой/);
 assert.match($('rates').textContent,/Распределено1,25 BYN/);
 assert.match($('reconcile').textContent,/Остаток 100 г/);
 assert.doesNotMatch($('accountRows').textContent,/Расчётный вес/);
 assert.match($('accountRows').textContent,/Взвешено · 200 г \(2 из 3\)/);
 assert.match($('people').textContent,/Взвешено · 100 г/);
 $('people').querySelector('button').onclick();
 const report=$('personView').textContent;
 assert.match(report,/Ещё не взвешено/);
 assert.match(report,/Фактический вес · 100 г/);
 assert.doesNotMatch(report,/расчётный вес|≈ [\d\s]+ г/i);
 assert.doesNotMatch(report,/Доставка ≈/);
 assert.match(report,/Итого за груз · 11,25 BYN/);
 const parts=[...$('personView').querySelectorAll('.personalItem')];
 assert.doesNotMatch(parts.find(p=>p.textContent.includes('Ещё не взвешено')).textContent,/доставк/i);
 const weighedPart=parts.find(p=>p.textContent.includes('Фактический вес'));
 assert.match(weighedPart.querySelector('.cardcost .shipped-price').textContent,/6,25 BYN/);
 weighedPart.click();
 assert.ok($('reportItem').open);
 assert.equal($('reportProductLink').getAttribute('href'),'https://mobile.yangkeduo.com/goods.html?goods_id=12345678901234567');
 assert.match($('reportBreakdown').textContent,/Товар 5,00 BYN.*Доставка 1,25 BYN/);
 $('leaveReportItem').click();
 assert.ok(!$('reportItem').open&&$('personal').open);
 $('personal').close();
 assert.equal($('accountTotal').textContent,'16,25 BYN');
 assert.equal($('accountDebt').textContent,'16,25 BYN');
 await $('accountRows').querySelector('.account-page').onclick();
 assert.match($('myBalance').textContent,/Доставка1,25 BYN/);
 assert.match($('myBalance').querySelector('summary').textContent,/К доплатеЗа всё время.*16,25 BYN/);
 $('closePreview').onclick();
 input.value='100';await editor.onsubmit(event);
 assert.equal(cardCharges.hidden,false);
 assert.match(cardCharges.textContent,/6,25 BYNС доставкой/);
 assert.equal(firstCard.querySelector('.finalPrice').hidden,false);
 assert.equal(firstCard.querySelector('.shipping').textContent,'+ 1,25 BYN');
 assert.match(editor.textContent,/С доставкой 6,25 BYN/);
 assert.match(editor.textContent,/Доля упаковки ≈ 25 г/);
 assert.match($('rates').textContent,/Распределено2,50 BYN/);
 assert.equal($('accountTotal').textContent,'17,50 BYN');
 $('result').querySelector('.scan-load').onclick();
 assert.deepEqual((await read()).estimatedGrams,{});
 assert.match($('accountRows').textContent,/Взвешено · 300 г/);
 assert.match($('people').textContent,/Взвешено · 200 г/);
 assert.doesNotMatch($('accountRows').textContent,/Расчётный вес/);
 assert.match($('reconcile').textContent,/Вес сходится/);
 const load=(await read()).loads['1'];
 assert.equal(load.charge,250);assert.equal(load.localCharge,55);
 const loadDay=new Date((load.delivered||load.closed||load.created).replace(' ','T')+'Z').toLocaleDateString('ru-RU');
 vm.runInContext(`
  const dateLabel=Date.prototype.toLocaleDateString;
  let dateLabels=0;
  Date.prototype.toLocaleDateString=function(...args){dateLabels++;return dateLabel.apply(this,args)}
 `,sandbox);
 $('backLoads').onclick();
 assert.ok(vm.runInContext('dateLabels',sandbox)<=1,'empty freight search formatted an extra date');
 assert.match($('loadRows').textContent,/2,50 BYN/);
 $('loadsSearch').value='31.12.1900';$('loadsSearch').oninput();
 assert.ok(!$('loadRows').querySelector('.load-row'));
 $('loadsSearch').value=loadDay;$('loadsSearch').oninput();
 assert.ok($('loadRows').querySelector('.load-row').textContent.includes(loadDay));
 $('loadsSearch').value='';$('loadsSearch').oninput();
 vm.runInContext('Date.prototype.toLocaleDateString=dateLabel',sandbox);
 assert.match($('loadRows').textContent,/2,50 BYN/);
 assert.equal($('backLoads').closest('.topline'),$('loadTitle').closest('.topline'));
 const firstRow=$('loadRows').querySelector('.load-row');
 const verifyTabs=archived=>{
  assert.equal($('currentLoads').getAttribute('aria-pressed'),String(!archived));
  assert.equal($('archivedLoads').getAttribute('aria-pressed'),String(archived));
  assert.equal($('currentList').hasAttribute('inert'),archived);
  assert.equal($('deliveredList').hasAttribute('inert'),!archived)
 };
 verifyTabs(false);
 $('archivedLoads').onclick();verifyTabs(true);
 assert.ok($('deliveredList').querySelector('.empty'));
 $('currentLoads').onclick();verifyTabs(false);
 assert.equal($('currentList').querySelector('.load-row'),firstRow);
 window.scrollY=120;
 firstRow.getBoundingClientRect=()=>({top:-120});
 firstRow.onclick();
 assert.equal(window.scrollY,0);
 $('backLoads').onclick();
 assert.equal(window.scrollY,120);
 assert.equal($('unassignedOrders').textContent,'Без груза 1','a shared track leaves a single free parcel');
 $('loadRows').querySelector('.load-row').onclick();
 assert.equal($('charge').value,'1,95');
 assert.equal($('localCharge').value,'0,55');
 assert.equal($('deliveryTotal').textContent,'2,50 BYN');
 $('people').querySelector('button').onclick();
 assert.equal($('personView').querySelectorAll('.personalItem').length,2);
 assert.match($('personView').textContent,/Итого за груз · 12,50 BYN/);
 $('personal').close();
 const badges=[...$('rows').querySelectorAll('button.tag')];
 const mark=async state=>{
  badges[0].onclick();
  assert.match($('parcelTarget').textContent,/Общий трек/);
  $('parcelOptions').querySelector('input[value="'+state+'"]').onchange();
  await $('parcelForm').onsubmit(event);
  assert.equal($('parcelError').textContent,'');
  assert.equal(badges[0].textContent,badges[1].textContent);
  assert.equal(badges[2].textContent,'В пути');
  assert.deepEqual((await read()).membership,membership);
  assert.equal($('accountTotal').textContent,['lost','cancelled','returned'].includes(state)?'5,00 BYN':'17,50 BYN')
 };
 const membership=(await read()).membership;
 const visible=()=>[...$('rows').children].filter(x=>!x.hidden);
 $('chinaFilter').querySelector('[value="pending"]').selected=true;$('chinaFilter').onchange();
 assert.equal(visible().length,3);
 await mark('arrived');assert.equal(visible().length,1);
 await mark('transit');assert.equal(visible().length,3);
 for(const state of ['cancelled','returned','lost']){
  await mark(state);
  assert.match($('accountRows').textContent,/Взвешено · 100 г/);
  assert.doesNotMatch($('accountRows').textContent,/Взвешено · 100 г \(/);
  assert.ok($('rows').children[0].hidden&&$('rows').children[1].hidden);
  $('people').querySelector('button').onclick();
  assert.match($('personView').textContent,/Итого за груз · 0,00 BYN/);
  $('personal').close();
  await mark('transit');
  assert.match($('accountRows').textContent,/Взвешено · 300 г/);
  assert.ok(!$('rows').children[0].hidden&&!$('rows').children[1].hidden)
 }
 await mark('delivered');assert.equal($('scannedCount').textContent,'Взвешено 1 из 1');
 assert.equal(visible().length,1);
 $('chinaFilter').querySelector('[value="all"]').selected=true;
 $('chinaFilter').dispatchEvent(new window.Event('change'));
 assert.equal(visible().length,1);
 $('orderSearch').value='Товар 1';
 $('orderSearch').dispatchEvent(new window.Event('input'));
 assert.equal(visible().length,0);
 await mark('transit');
 assert.equal(visible().length,1);
 assert.match(visible()[0].textContent,/Товар 1/);
 $('orderSearch').value='';
 $('orderSearch').dispatchEvent(new window.Event('input'));
 assert.equal(visible().length,3);
 console.log('PASS: shared parcel changes, per-load report, balances and restored charges.');
 $('manageLoad').onclick();action('Закрыть груз').onclick();assert.ok(!$('loadMenu').open);await confirm();
 assert.ok(action('Закрыть груз').hidden&&!action('Отметить доставленным').hidden);
 assert.equal($('collectParcels').hidden,true);
 assert.equal($('loadParcels').querySelectorAll('input').length,0);
 assert.ok($('loadBatch').hidden);
 action('Отметить доставленным').onclick();await confirm();
 assert.equal($('saveShipment').hidden,true);
 assert.ok(action('Переименовать').hidden&&action('Отметить доставленным').hidden&&!action('Открыть заново').hidden);
 assert.ok($('addLoadBill').hidden&&$('checkLoadArrival').hidden);
 const archived=await read();
 $('goScan').onclick();$('flowMode').onclick();
 assert.equal($('arrivalCount').textContent,'Прибыло 0 из 1','a delivered load must leave the receiving queue');
 $('track').value='YT000001';await $('searchBox').onsubmit(event);
 assert.equal($('eventKind').textContent,'Уже доставлена');
 assert.equal($('showUnknown').textContent,'Не найдены · 0');
 assert.deepEqual(await read(),archived);
 $('weighMode').onclick();$('goFreight').onclick();
 assert.equal($('shipmentCost').textContent,'2,50 BYN');
 $('backLoads').onclick();verifyTabs(true);
 assert.ok($('deliveredList').querySelector('.load-row'));
 $('currentLoads').onclick();verifyTabs(false);
 assert.ok($('currentList').querySelector('.empty'));
 $('archivedLoads').onclick();verifyTabs(true);
 $('deliveredList').querySelector('.load-row').onclick();
 assert.ok($('charge').readOnly&&$('localCharge').readOnly);
 assert.equal($('accountTotal').textContent,'17,50 BYN');
 assert.equal($('scannedCount').textContent,'Взвешено 1 из 1');
 $('accountRows').querySelector('.link').onclick();
 $('personSummary').querySelector('button').onclick();
 assert.equal($('personView').querySelectorAll('.personalItem').length,3);
 assert.match($('personView').textContent,/К доплате 17,50 BYN/);
 $('personal').close();$('personDialog').close();
 $('peopleScope').querySelector('[data-scope="current"]').onclick();
 assert.match($('accountRows').textContent,/Последний приход · /);
 assert.equal($('accountTotal').textContent,'12,50 BYN');
 await $('accountRows').querySelector('.account-page').onclick();
 assert.equal($('myItems').querySelectorAll('.my-item').length,2);
 assert.match($('myPeriod').textContent,/Последний приход · /);
 assert.doesNotMatch($('openPreview').href,/load=/);
 $('myScope').querySelector('[data-scope="all"]').onclick();
 assert.equal($('myItems').querySelectorAll('.my-item').length,3);
 assert.match($('openPreview').href,/\?load=all$/);
 $('closePreview').onclick();
 $('peopleScope').querySelector('[data-scope="all"]').onclick();
 assert.equal(visible().length,1);
 $('viewLoadOrders').onclick();
 assert.equal($('chinaFilter').value,'all');
 assert.equal(visible().length,2);
 assert.ok($('groupOrders').disabled);
 const selectGroup=()=>{$('checkShown').checked=true;$('checkShown').onchange();$('assignOwner').onclick()};
 selectGroup();
 assert.equal($('ownerList').inert,true);
 assert.match($('ownerLimit').textContent,/Без изменений · 2/);
 assert.ok($('saveOwner').disabled);
 $('ownerSheet').querySelector('.dismiss-owner').onclick();$('clearOrders').onclick();
 visible()[0].querySelector('.openParcel').onclick();
 assert.match($('result').textContent,/Повторная приёмка не нужна/);
 assert.equal($('result').querySelector('input'),null);
 $('result').querySelector('.scan-load').onclick();
 action('Открыть заново').onclick();await confirm();
 assert.ok(!$('charge').readOnly&&!$('localCharge').readOnly);
 assert.equal($('localCharge').value,'0,55');
 assert.equal($('scannedCount').textContent,'Взвешено 3 из 3');
 $('viewLoadOrders').onclick();
 assert.ok($('orderBatch').hidden);
 // Run the same bulk operation against the real revision and SQLite transaction.
 const beforeOwner=await read();
 const assign=async name=>{
  selectGroup();
  const options=[...$('ownerList').querySelectorAll('input[type=radio]')];
  const radio=options.find(node=>node.value===name)||options.at(-1);
  radio.checked=true;radio.onchange();
  if(!$('ownerName').hidden){$('ownerName').value=name;$('ownerName').oninput()}
  assert.equal($('saveOwner').disabled,false);
  await $('ownerForm').onsubmit(event);
  assert.equal($('ownerError').textContent,'');
  assert.equal($('orderBatch').hidden,true);
  return read()
 };
 const changedOwner=await assign('Новый получатель 2');
 assert.equal(changedOwner.version,beforeOwner.version+1);
 for(const {id} of rows.slice(0,2))assert.deepEqual(changedOwner.saved[id],{...beforeOwner.saved[id],who:'Новый получатель 2'});
 assert.deepEqual(changedOwner.saved[rows[2].id],beforeOwner.saved[rows[2].id]);
 assert.deepEqual(changedOwner.delivery,beforeOwner.delivery);
 assert.ok(changedOwner.recipients.includes('Новый получатель 2'));
 const detached=await assign('');
 for(const {id} of rows.slice(0,2))assert.equal(detached.saved[id].who,'');
 assert.deepEqual((await assign('Анна')).saved,beforeOwner.saved);
 $('checkShown').checked=true;$('checkShown').onchange();
 assert.ok(!$('orderBatch').hidden);
 $('groupOrders').onclick();
 $('loadTarget').querySelector('option[value="new"]').selected=true;
 $('loadTarget').onchange();$('loadName').value='Второй';await confirm();
 const end=await read();
 assert.equal(end.loads['2'].name,'Второй');
 assert.equal(end.membership[rows[0].id],2);assert.equal(end.membership[rows[1].id],2);
 assert.deepEqual(end.delivery,{});
 // Collect the free parcel, then move both tracks in one transaction.
 $('backLoads').onclick();$('loadRow-2').onclick();
 $('collectParcels').onclick();toggleAll(true);await confirm();
 const beforeMove=await read();
 const chooseParcels=()=>{
  const all=$('allLoadParcels');all.checked=true;all.onchange();
  assert.equal($('moveLoadParcels').textContent,'Перенести · 2');
  $('moveLoadParcels').onclick();
  assert.match($('loadPrompt').textContent,/Посылок · 2.*Позиций · 3/);
  assert.equal($('moveSummary').children.length,2)
 };
 const destination=value=>{
  $('loadTarget').querySelector('option[value="'+value+'"]').selected=true;
  $('loadTarget').onchange()
 };
 chooseParcels();
 assert.equal($('loadTarget').querySelector('option[value="2"]'),null);
 destination(1);await $('loadForm').onsubmit(event);
 assert.match($('loadError').textContent,/Вес посылок больше/);
 assert.deepEqual((await read()).membership,beforeMove.membership);
 destination('new');$('loadName').value='Третий';await confirm();
 const third=await read();
 assert.equal(third.version,beforeMove.version+1);
 for(const {id} of rows)assert.equal(third.membership[id],3);
 assert.ok($('loadBatch').hidden);
 $('backLoads').onclick();$('loadRow-3').onclick();
 chooseParcels();destination(2);await confirm();
 const moved=await read();
 assert.equal(moved.version,third.version+1);
 assert.deepEqual(moved.membership,beforeMove.membership);
 assert.deepEqual(moved.saved,beforeMove.saved);
 assert.ok($('loadBatch').hidden);
 await checkArrivals(parseHTML,base,request,read);
 console.log('PASS: web UI + real SQLite server, shared parcel, tariffs, report, balances, delivery, archive lookup, reopen and bulk move.');
}finally{
 server.kill();if(server.exitCode===null&&server.signalCode===null)await once(server,'exit');
 fs.rmSync(dir,{recursive:true})
}
