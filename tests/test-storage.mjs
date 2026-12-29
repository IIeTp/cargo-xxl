// Real price controls, local state and controlled acknowledgements for the save queue.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {setImmediate as flush} from 'node:timers/promises';
import {parseHTML} from 'linkedom';
import {fixture} from './test-virtual-gallery.cjs';

const state=fixture(6);
const [a,b,c,unused]=state.orders.map(row=>row[1]);
const measured=state.orders.at(-1)[1];
state.saved[measured].grams=100;
state.saved[state.orders[4][1]].who='Илья';
delete state.saved[unused];
const {document,window}=parseHTML(fs.readFileSync('public/index.html','utf8'));
window.scrollY=0;
window.scrollTo=(_,y)=>{window.scrollY=y};
const sent=[],replies=[];
// Count lookups of the working rows across all balance and filter passes.
let lookups=0;
const initial=structuredClone(state);
// Here every debit has one purchase. Growing a fresh empty array for each
// payment leaves a large backing store behind even after the first render.
let emptyGroups=0;
for(const payment of initial.ledger){
 let items;
 Object.defineProperty(payment,'items',{get(){return items},set(value){
  if(value?.length===0)emptyGroups++;
  items=value
 }})
}
initial.saved=new Proxy(initial.saved,{get(target,key){
 if(typeof key==='string'&&key.startsWith('261105-'))lookups++;
 return target[key]
}});
initial.creditLinks={};
initial.manual={};
const reads={membership:0,bankLinks:0,creditLinks:0,manual:0,delivery:0};
for(const name of Object.keys(reads)){
 initial[name]=new Proxy(initial[name],{get(target,key){
  if(typeof key==='string'&&key.startsWith('261105-'))reads[name]++;
  return target[key]
 }})
}
const sandbox=vm.createContext({document,window,URL,Blob,AbortSignal,TextDecoder,TextEncoder,atob,console,
 location:new URL('http://127.0.0.1:8777/#orders'),innerWidth:1440,setTimeout:()=>0,clearTimeout,fetch:async(url,options)=>{
  assert.equal(url,'/api/state');
  if(!options.method)return {ok:true,json:async()=>initial};
  assert.equal(options.method,'PUT');
  sent.push(JSON.parse(options.body));
  return new Promise(resolve=>replies.push(resolve))
 }});
const paymentReads=[];
sandbox.notePayment=key=>paymentReads.push(key);
vm.runInContext(`
 const paymentMaps=new WeakSet(),setEntry=Map.prototype.set,getEntry=Map.prototype.get;
 Map.prototype.set=function(key,value){
  if(value?.retail&&key===value.id&&value.byn!=null)paymentMaps.add(this);
  return setEntry.call(this,key,value)
 };
 Map.prototype.get=function(key){
  if(paymentMaps.has(this))notePayment(key);
  return getEntry.call(this,key)
 }
`,sandbox);
for(const script of document.querySelectorAll('script'))await vm.runInContext(script.textContent,sandbox);
const status=()=>document.getElementById('storeStatus').dataset.state;
const inputs=document.querySelectorAll('#rows .price-edit input');
assert.equal(inputs.length,state.orders.length);
assert.deepEqual(initial.ledger.map(p=>p.items[0].id),state.orders.map(row=>row[1]));
assert.equal(emptyGroups,0,'build single-purchase payment groups at their final size');
assert.equal(lookups,state.orders.length);
// Empty indexes need no per-order lookups, even for long tracking lists.
const expected={membership:state.orders.length,bankLinks:state.orders.length,creditLinks:0,manual:0,delivery:state.orders.length};
assert.deepEqual(reads,expected);
const price=(index,value)=>{const input=inputs[index];input.value=value;input.onchange()};
const row=cost=>({who:'Тест',cost,currency:'BYN'});
async function reply(version,status=200,delivery={}){
 assert.equal(replies.length,1);
 replies.shift()(Response.json({version,delivery},{status}));
 await flush()
}

// Keep distinct snapshots even when the last input restores the original price.
document.getElementById('goBank').onclick();
const ledger=document.getElementById('statementRows');
assert.doesNotMatch(ledger.textContent,/Вручную указано/);
document.getElementById('goOrders').onclick();
const untouched=document.querySelectorAll('#rows .price-edit .payment-value strong')[2];
const loadRow=document.getElementById('loadRow-1');
assert.ok(untouched&&loadRow);
const checkShown=document.getElementById('checkShown');
checkShown.checked=true;checkShown.onchange();
const visibleCount=document.getElementById('allOrders').querySelector('span').firstChild;
const accountRow=name=>[...document.querySelectorAll('#accountRows .account-row')].find(row=>
 row.querySelector('.account-edit').textContent===name);
const otherAccount=accountRow('Илья');
assert.ok(otherAccount);
const peopleSearch=document.getElementById('peopleSearch');
peopleSearch.value='Илья';peopleSearch.oninput();
assert.ok(!accountRow('Тест'));
price(0,'20');price(1,'21');price(0,'18,16');
assert.ok(!accountRow('Тест'),'editing a hidden account should not undo the name filter');
peopleSearch.value='';peopleSearch.oninput();
assert.ok(accountRow('Илья')===otherAccount,'keep the account row for a recipient without price changes');
assert.equal(document.getElementById('accountTotal').textContent,'93,64 BYN');
assert.ok(visibleCount.isConnected,'a price cannot change the all-orders filter');
assert.match(document.getElementById('batchAmount').textContent,/93,64 BYN/);
checkShown.checked=false;checkShown.onchange();
assert.ok(untouched.isConnected,'changing another price must preserve the untouched card');
assert.ok(loadRow.isConnected,'changing a price must not replace the shipment overview');
assert.equal(document.getElementById('sumBYN').textContent,'93,64 BYN');
await flush();
assert.deepEqual(sent,[{version:1,pricesOnly:true,changes:{[a]:row(2000)}}]);
await reply(2);
assert.deepEqual(sent[1],{version:2,pricesOnly:true,changes:{[b]:row(2100)}});
await reply(3);
assert.deepEqual(sent[2],{version:3,pricesOnly:true,changes:{[a]:row(1816)}});
const account=()=>accountRow('Тест');
const rendered=account();
assert.ok(rendered);
replies.shift()(Response.json({version:4,deliveryUnchanged:true}));
await flush();
assert.equal(status(),'ok');
assert.ok(account()===rendered,'unchanged delivery must preserve the rendered balances');
document.getElementById('goBank').onclick();
assert.match(ledger.textContent,/Вручную указано 21,00 BYN/,'refresh hidden payments after price changes');
document.getElementById('goOrders').onclick();

// The load's missing-price filter still reacts to edits.
document.getElementById('goFreight').onclick();
document.getElementById('loadRow-1').onclick();
const filter=document.getElementById('contentsStatus');
filter.querySelector('[value="missingOnly"]').selected=true;
filter.onchange();
const count=()=>document.getElementById('contentsCount').textContent;
assert.equal(count(),'1 из 6');
document.getElementById('goOrders').onclick();
// A rejected edit remains in the next snapshot. Retrying includes both rows.
const missing=document.getElementById('missingOnly');
missing.onclick();
assert.equal(missing.querySelector('span').textContent,'1');
price(1,'');price(2,'23');await flush();
assert.equal(missing.querySelector('span').textContent,'2');
assert.equal([...document.getElementById('rows').children].filter(card=>!card.hidden).length,2);
missing.onclick();
assert.equal(count(),'2 из 6');
assert.deepEqual(sent[3],{version:4,pricesOnly:true,changes:{[b]:{who:'Тест'}}});
await reply(4,422);
const failed={version:4,pricesOnly:true,changes:{[b]:{who:'Тест'},[c]:row(2300)}};
assert.deepEqual(sent[4],failed);
await reply(4,503);
assert.equal(status(),'error');
document.getElementById('retrySave').onclick();await flush();
assert.deepEqual(sent[5],failed);
const total=()=>document.getElementById('sumBYN').textContent;
assert.equal(total(),'77,48 BYN');
await reply(5,200,{[measured]:50});
assert.equal(status(),'ok');
assert.equal(total(),'77,98 BYN','server correction must update prices and balances');
assert.equal(document.getElementById('accountTotal').textContent,'77,98 BYN');

// Do not lose a weight correction when a newer price is already queued.
document.getElementById('goScan').onclick();
document.getElementById('track').value='TRACK0';
document.getElementById('searchBox').onsubmit({preventDefault(){}});
const weight=document.getElementById('weight-'+a);
const independent=accountRow('Илья');
weight.value='120';
weight.closest('form').onsubmit({preventDefault(){}});
assert.ok(independent===accountRow('Илья'),'unaffected recipient retained during weighing');
assert.equal(document.getElementById('scannedCount').textContent,'Взвешено 2 из 6');
assert.match(account().textContent,/Взвешено · 220 г/);
document.getElementById('goOrders').onclick();
price(2,'24');await flush();
assert.deepEqual(sent[6],{version:5,deliveryLoad:1,changes:{[a]:{...row(1816),grams:120}}});
replies.shift()(Response.json({version:6,deliveryLoad:1,delivery:{[measured]:50,[a]:120}}));
await flush();
assert.deepEqual(sent[7],{version:6,changes:{[c]:row(2400)}});
await reply(7,200,{[measured]:50,[a]:120});
assert.equal(total(),'80,18 BYN');

// An order without a saved row is sent only after its own first edit.
price(3,'10');price(0,'21');await flush();
assert.equal(missing.querySelector('span').textContent,'1');
assert.deepEqual(sent[8],{version:7,pricesOnly:true,changes:{[unused]:{who:'',cost:1000,currency:'BYN'}}});
await reply(7,409);
assert.equal(status(),'error');
assert.equal(document.getElementById('retrySave').hidden,true);
assert.equal(await document.getElementById('retrySave').onclick(),false);
assert.equal(sent.length,9);
assert.deepEqual(reads,expected,'edits should reuse load and payment references');
assert.deepEqual(paymentReads,state.ledger.map(entry=>entry.id),'resolve each debit once across balances, statement and edits');
console.log('PASS isolated edits, ordered saves, reverts, retries and conflict handling');

// A partial delivery snapshot is authoritative for the charges present,
// including zero. Only the missing share uses the local rate.
{
 const state=fixture(3),ids=state.orders.map(r=>r[1]);
 const {document,window}=parseHTML(fs.readFileSync('public/index.html','utf8'));
 Object.assign(state.loads[1],{gross:300,tare:0,charge:300});
 for(const id of ids)state.saved[id].grams=100;
 state.delivery={[ids[0]]:0,[ids[2]]:101};
 const context=vm.createContext({document,window,URL,Blob,AbortSignal,TextDecoder,TextEncoder,atob,console,
  location:{hash:'#orders'},setTimeout:()=>0,clearTimeout,fetch:async()=>Response.json(state)});
 for(const script of document.querySelectorAll('script'))await vm.runInContext(script.textContent,context);
 assert.equal(document.getElementById('sumBYN').textContent,'56,49 BYN');
}

// The last weight switches from a measured subtotal to per-recipient
// rounding. A different recipient loses one kopeck. A second load stays put.
{
 const state=fixture(4),ids=state.orders.map(r=>r[1]);
 const {document,window}=parseHTML(fs.readFileSync('public/index.html','utf8'));
 window.scrollY=0;window.scrollTo=()=>{};
 Object.assign(state.loads[1],{gross:300,tare:0,charge:1});
 Object.assign(state.loads[2],{gross:100,tare:0,charge:100});
 state.membership[ids[3]]=2;
 ids.forEach((id,i)=>{
  state.saved[id].who=state.recipients[i];
  if(i!==2)state.saved[id].grams=100;
  state.delivery[id]=[1,0,0,100][i]
 });
 const writes=[],deliveryReads=[];
 const snapshot=structuredClone(state);
 snapshot.delivery=new Proxy(snapshot.delivery,{get(target,key){
  if(ids.includes(key))deliveryReads.push(key);
  return target[key]
 }});
 const sandbox=vm.createContext({document,window,URL,Blob,AbortSignal,TextDecoder,TextEncoder,atob,console,
  location:new URL('http://127.0.0.1:8777/#orders'),innerWidth:1440,setTimeout:()=>0,clearTimeout,fetch:async(url,options)=>{
   if(!options.method)return {ok:true,json:async()=>snapshot};
   writes.push(JSON.parse(options.body));
   return Response.json({version:2,deliveryLoad:1,delivery:{[ids[0]]:0,[ids[1]]:0,[ids[2]]:0}})
  }});
 for(const script of document.querySelectorAll('script'))await vm.runInContext(script.textContent,sandbox);
 assert.deepEqual(deliveryReads.sort(),[...ids].sort(),'resolve each delivery share once, including zero');
 const get=id=>document.getElementById(id);
 const row=i=>[...get('accountRows').querySelectorAll('.account-row')].find(r=>r.querySelector('.account-edit').textContent===state.recipients[i]);
 const other=row(3),unchanged=row(1);
 assert.equal(get('sumBYN').textContent,'73,65 BYN');
 assert.match(row(0).querySelector('.account-shipping').textContent,/0,01 BYN/);
 get('goScan').onclick();get('track').value='TRACK2';get('searchBox').onsubmit({preventDefault(){}});
 const weight=get('weight-'+ids[2]);
 weight.value='100';
 await weight.closest('form').onsubmit({preventDefault(){}});
 assert.equal(writes[0].deliveryLoad,1);
 assert.equal(get('storeStatus').dataset.state,'ok');
 assert.equal(get('scannedCount').textContent,'Взвешено 4 из 4');
 assert.equal(get('sumBYN').textContent,'73,64 BYN');
 assert.match(row(0).querySelector('.account-shipping').textContent,/0,00 BYN/);
 assert.match(row(2).querySelector('.account-shipping').textContent,/100 г/);
 assert.ok(row(1)===unchanged&&row(3)===other,'preserve unaffected rows and the second load');
 assert.match(other.querySelector('.account-shipping').textContent,/1,00 BYN/);
 console.log('PASS weighing changes another recipient’s rounding and preserves unrelated loads')
}
