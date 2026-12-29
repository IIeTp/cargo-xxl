// The UI ships as one HTML file. The profiler must follow the actual bundle.
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path');
const root=path.resolve(__dirname,'..');
const html=fs.readFileSync(path.join(root,'public/index.html'),'utf8');
const map=JSON.parse(fs.readFileSync(path.join(root,'build/page-sources.json'),'utf8'));
const {sourceFor,summarize,heapSummary,rendering,profileState,probeStartup}=require('./profile-app.cjs');
const {resourcePhases,headerPhases,trackTransfer}=require('./profile-timing.cjs');
{
 const connection={},a={stream:1},b={stream:3},empty={stream:5};
 const first=trackTransfer(connection,a,2),second=trackTransfer(connection,b,3);
 second(4,17);
 first(6,12);
 second(7,21);
 trackTransfer({},{stream:3},8)(9,4096);
 first(11,31);
 first(14,32);
 second(15,9);
 assert.deepEqual(a.transfer,{readStartMs:2,firstChunkMs:6,lastChunkMs:14,chunks:3,bytes:75,maxChunkBytes:32,
  peerBytes:21,largestGap:{startMs:6,endMs:11,ms:5,peerBytes:21,lastPeerStream:3}});
 assert.equal(b.transfer.peerBytes,75);
 assert.equal(b.transfer.largestGap.peerBytes,63);
 first(22,4);
 assert.deepEqual(a.transfer.largestGap,{startMs:14,endMs:22,ms:8,peerBytes:9,lastPeerStream:3});
 first(33,8);
 assert.deepEqual(a.transfer.largestGap,{startMs:22,endMs:33,ms:11,peerBytes:0});
 trackTransfer(connection,empty,34);
 assert.deepEqual(empty.transfer,{readStartMs:34,chunks:0,bytes:0,maxChunkBytes:0,peerBytes:0});
}
const timings=[
 {name:'outer',duration:8,description:'src/server.c:1 route mutex=0 cpu=2.3 at=0 worker=writer'},
 {name:'inner',duration:5,description:'src/store.c:2 outer calls=5 pages=14/1/2/0 mutex=1 rows=0 vm=180/11/2/0 worker=writer'},
 {name:'queue',duration:1,description:'src/server.c:3 run_request backlog=read/1/1/3/128/0 jobs=6/3/5/0 reason=snapshot waited=5 work=120.3/125.6/1.2 worker=reader1'}
];
const parsed=resourcePhases(timings);
assert.deepEqual(parsed,headerPhases(timings.map(t=>t.name+';dur='+t.duration+';desc="'+t.description+'"')));
assert.equal(parsed[0].selfMs,3);
assert.equal(parsed[0].selfCpuMs,undefined,'missing child CPU time');
assert.equal(parsed[2].selfCpuMs,undefined,'queue delay is not worker time');
const spans=resourcePhases([
 {name:'outer',duration:8,description:'src/server.c:1 route cpu=3.5 worker=reader1'},
 {name:'inner',duration:5,description:'src/store.c:2 outer cpu=2 worker=reader1'},
 {name:'query',duration:2,description:'src/store.c:3 inner cpu=0 worker=reader1'}
]);
assert.deepEqual(spans.map(p=>[p.selfMs,p.selfCpuMs,p.selfOffCpuMs]),[[3,1.5,1.5],[3,2,1],[2,0,2]]);
const streamed=headerPhases([
 'outer;dur=12;desc="src/server.c:2 route cpu=8 worker=reader1"',
 'select_pdd;dur=7;desc="src/store.c:3 outer rows=100 worker=reader1"',
 'build_pdd;dur=3;desc="src/store.c:3 outer rows=100 cursor=select_pdd/1/6 worker=reader1"'
]);
assert.deepEqual(streamed[2].cursor,{selection:'select_pdd',startMs:1,cpuMs:6,ms:10});
assert.deepEqual([streamed[0].selfMs,streamed[0].selfCpuMs,streamed[0].selfOffCpuMs],[2,2,0]);
assert.ok(streamed.slice(1).every(p=>p.startMs===undefined&&p.selfCpuMs===undefined));
const repeat=resourcePhases([
 {name:'outer',duration:8,description:'src/server.c:1 route cpu=5 worker=reader1'},
 {name:'inner',duration:2,description:'src/store.c:2 outer cpu=1 worker=reader1'},
 {name:'inner',duration:3,description:'src/store.c:3 outer cpu=2 worker=reader1'}
]);
assert.equal(repeat[0].selfMs,3);
assert.equal(repeat[0].selfCpuMs,2);
assert.equal(parsed[0].connectionMutex,false);
assert.equal(parsed[1].connectionMutex,true);
assert.equal(parsed[2].connectionMutex,undefined);
assert.equal(parsed[0].startMs,0);
assert.equal(parsed[1].startMs,undefined);
assert.equal(parsed[1].pages.misses,1);
assert.deepEqual(parsed[1].sqlite,{vmSteps:180,fullScanSteps:11,sorts:2,autoIndexRows:0});
assert.equal(parsed[0].sqlite,undefined);
assert.equal(parsed[1].calls,5);
const grouped=headerPhases([
 'match_ranks;dur=10;desc="src/reconcile.sql:20 match_payments calls=3 cpu=9 vm=40/0/1/0 longest=26/11/7/6.5 worker=writer"',
 'match_payments;dur=20;desc="src/store.c:12 import_orders cpu=17 at=5 worker=writer"'
]);
assert.deepEqual(grouped[0].longestStatement,{line:26,startMs:11,ms:7,cpuMs:6.5});
assert.equal(grouped[0].startMs,undefined);
assert.deepEqual(grouped.map(p=>[p.selfMs,p.selfCpuMs]),[[10,9],[10,8]]);
assert.equal(parsed[1].rows,0);
assert.equal(parsed[0].rows,undefined);
assert.equal(parsed[2].backlog.waitedFor,5);
assert.deepEqual(parsed[2].work,{startMs:120.3,endMs:125.6,cpuMs:1.2});
assert.deepEqual(parsed[2].backlog.active,{writer:3,reader1:5,reader2:null});
const varied=profileState(500,true);
assert.ok(new Set(varied.ledger.map(r=>r.byn)).size>300);
assert.ok(new Set(varied.ledger.map(r=>r.date)).size>300);
assert.equal(new Set(Object.values(varied.saved).map(o=>o.who)).size,varied.recipients.length);
for(const [i,row] of varied.orders.entries()){
 const id=row[1],payment=varied.ledger[i];
 assert.equal(row[0].slice(0,10),payment.date);
 assert.equal(row[7],-payment.cny);
 assert.equal(varied.saved[id].cost,-payment.byn);
 assert.equal(varied.bankLinks[id].share,-payment.byn)
 assert.equal(varied.pdd[id].day,payment.date);
 assert.equal(varied.pdd[id].refresh,varied.pdd[id].stage==='transit');
}
assert.deepEqual(profileState(500,true),varied);
const packed=profileState(500,true,true);
const stores=profileState(500,false,true,true);
const unlinked=profileState(500,false,true,true,true);
assert.equal(unlinked.ledger.length,500);
assert.equal(Object.keys(unlinked.bankLinks).length,100);
for(const [i,row] of unlinked.orders.entries()){
 const id=row[1],saved=unlinked.saved[id];
 assert.equal(id,stores.orders[i][1]);
 assert.equal(!!unlinked.bankLinks[id],i%5===0);
 assert.equal(saved.cost,i%5?null:-unlinked.ledger[i].byn);
 assert.equal(saved.currency,i%5?null:'BYN');
 assert.equal(saved.grams,stores.saved[id].grams)
}
assert.deepEqual(profileState(500,true,true,true),stores);
const goods=Object.values(stores.pdd).filter(o=>o.market);
assert.equal(goods.length,400);
assert.equal(goods.filter(o=>o.part===2).length,100);
assert.deepEqual(new Set(goods.map(o=>o.market)),new Set(['taobao','1688','dewu']));
assert.deepEqual(new Set(goods.map(o=>o.account)),new Set(['first','second']));
for(const [i,row] of stores.orders.entries()){
 const id=row[1],info=stores.pdd[id];
 assert.ok(stores.saved[id]&&stores.bankLinks[id]);
 assert.equal(stores.membership[id],packed.membership[packed.orders[i][1]]);
 assert.equal(stores.delivery[id],packed.delivery[packed.orders[i][1]]);
 if(!info.market)continue;
 assert.equal(id,info.line+(info.part===2?'-2':''));
 assert.equal(info.market,stores.ledger[i].market);
 if(info.part===2)assert.equal(stores.pdd[info.line].parts,2)
}
assert.deepEqual(profileState(500,true,true),packed);
assert.ok(packed.recipients.length>=40);
assert.deepEqual(new Set(Object.values(packed.loads).map(l=>l.status)),new Set(['open','closed','delivered']));
assert.equal(Object.keys(packed.membership).length,400);
assert.ok(Object.keys(packed.arrivals).length>200);
assert.ok(Object.keys(packed.parcelStatuses).length>100);
assert.ok(Object.values(packed.saved).some(row=>row.grams>0));
for(const l of Object.values(packed.loads)){
 const ids=Object.keys(packed.membership).filter(id=>packed.membership[id]===l.id);
 assert.equal(ids.length,80);
 assert.equal(ids.reduce((sum,id)=>sum+packed.delivery[id],0),l.charge);
 assert.equal(l.charge,l.gross-l.tare);
 for(const id of ids)assert.equal(packed.delivery[id],packed.saved[id].grams??200)
}
for(const row of packed.orders){
 const id=row[1],tracking=row[9],l=packed.loads[packed.membership[id]];
 if(packed.arrivals[tracking]||l?.status==='delivered')assert.equal(packed.pdd[id].refresh,false)
}
const lookup=sourceFor(html,map);
const bundleLines=html.split('\n');
const marker=(file,needle)=>{
 const source=fs.readFileSync(path.join(root,file),'utf8').split('\n');
 const i=source.findIndex(line=>line.includes(needle));
 const row=bundleLines.indexOf(source[i]);
 assert.ok(i>=0&&row>=0,file);
 assert.deepEqual(lookup(row),{file,line:i+1});
 return row
};
const cssRow=marker('app/orders.css','#ordersPage .topline{');
marker('app/access.html','id="gateTitle"');
marker('app/parcel.svg','fill="#682D17"');
marker('app/statement.html','id="statement" hidden');
marker('app/bank.html','id="manualBank"');
assert.throws(()=>sourceFor(html+'\n',map),/rebuild/);
const probed=probeStartup(html,map);
const light=probeStartup(html,map,{sectionsOnly:true});
for(const instrumented of [light,probed]){
 const {installStartupClock}=require('./profile-app.cjs');
 const sandbox={window:{},document:{querySelectorAll:()=>[]},performance,actual:[{id:'secret'},{id:'other'}]};
 const {runInNewContext}=require('node:vm');
 runInNewContext('('+installStartupClock+')()',sandbox);
 const clock=sandbox.window.__cargoStartup;
 const attach=instrumented.match(/function attachMarketDetails\(lines\)\{[\s\S]*?\n\}/)[0];
 clock.section({file:'app/orders.js',line:1});
 runInNewContext(attach+'\nattachMarketDetails([])',sandbox);
 assert.equal(clock.finish().sections[0].steps,undefined);
 clock.section({file:'app/orders.js',line:2});
 runInNewContext("attachMarketDetails([['secret','dewu','hidden','private','key',[null,'other']]])",sandbox);
 assert.equal(sandbox.actual[1].part,2);
 const steps=clock.finish().sections[1].steps;
 assert.deepEqual(Array.from(steps,s=>[s.name,s.items]),[['lines',1]]);
 assert.equal(steps[0].steps,undefined);
 assert.ok(steps.every(s=>s.file==='app/orders.js'&&s.caller==='attachMarketDetails'&&s.ms>=0));
 assert.ok(!/secret|hidden|private/.test(JSON.stringify(steps)))
 clock.section({file:'app/orders.js',line:3});
 runInNewContext("attachMarketDetails([['secret','dewu','hidden','private','key',['other',null,'missing']]])",sandbox);
 assert.equal(sandbox.actual[0].part,2);
 const fallback=clock.finish().sections[2].steps[0];
 assert.deepEqual(Array.from(fallback.steps,s=>[s.name,s.items]),[['actualById',2]]);
 assert.ok(fallback.ms>=fallback.steps[0].ms);
 // With one box per purchase there is no room to skip the first
 // purchase. A reversed list should switch to the index immediately.
 let probes=0;
 sandbox.actual=Array.from({length:100},(_,i)=>({get id(){probes++;return String(i)}}));
 sandbox.lines=sandbox.actual.map((_,i)=>[String(99-i),'dewu','hidden','private','key',[null]]);
 clock.section({file:'app/orders.js',line:4});
 runInNewContext('attachMarketDetails(lines)',sandbox);
 assert.equal(sandbox.actual[0].line,'0');
 assert.equal(sandbox.actual[99].line,'99');
 assert.ok(probes<=101,'scanned the entire reversed history before indexing it');
 clock.finish();
}
assert.ok(probed.includes('__cargoStartup.watchLedger(')&&!light.includes('__cargoStartup.watchLedger('));
assert.ok(probed.includes('__cargoStartup.paymentPass(')&&!light.includes('__cargoStartup.paymentPass('));
assert.ok(probed.includes('wrap(availableDebit,')&&!light.includes('wrap(availableDebit,'));
assert.ok(probed.includes('__cargoStartup.paymentPass(others,'));
assert.ok(probed.includes('wrap(paymentDayChanged,')&&!light.includes('wrap(paymentDayChanged,'));
{
 const sandbox={window:{},document:{querySelectorAll:()=>[]},performance};
 const {installStartupClock}=require('./profile-app.cjs');
 require('node:vm').runInNewContext('('+installStartupClock+')()',sandbox);
 const clock=sandbox.window.__cargoStartup;
 const rows=[[1,'тайна"🛒',null],[22,'тайна"🛒',0],[333,'\n',1]];
 const columns=clock.columns('ledger',rows,true,new TextEncoder());
 assert.equal(columns[0].bytes,6);
 assert.deepEqual([columns[1].name,columns[1].index,columns[1].strings,columns[1].distinct],['day',1,3,2]);
 const bytes=Buffer.byteLength(JSON.stringify(rows[0][1]));
 assert.equal(columns[1].repeatedBytes,bytes);
 assert.equal(columns[1].bytes,bytes*2+4);
 assert.equal(columns[2].nulls,1);
 assert.equal(columns[2].bytes,6);
 assert.equal(columns[3].items,0);
 assert.equal(clock.columns('ledger',[],false,new TextEncoder()),undefined);
 assert.equal(clock.columns('orders',[],false,new TextEncoder()).length,11);
 assert.ok(!JSON.stringify(columns).includes('тайна'));
 const def={name:'balanceFor',file:'app/people.js',line:60};
 const first=clock.wrap((name,items)=>items.length,def,{file:'app/people.js',line:120});
 const second=clock.wrap((name,items)=>items.length,def,{file:'app/people.js',line:122});
 clock.section({file:'app/people.js',line:1});
 assert.equal(first('private',[1,2]),2);
 first('private',[3]);second('private',[2]);
 const row=clock.finish().calls[0];
 assert.deepEqual([row.calls,row.items,row.maxItems],[3,4,2]);
 assert.deepEqual(Array.from(row.sites,s=>[s.line,s.calls,s.items,s.maxItems]),[[120,2,3,2],[122,1,1,1]]);
 assert.ok(!JSON.stringify(row).includes('private'));
 clock.mark('edit','start');
 second('private',[3]);clock.mark('edit','end');
 assert.equal(clock.actions.edit[0].sites[0].calls,1);
 assert.equal(clock.actions.edit[0].sites.length,1)
}
{
 const sandbox={window:{},document:{querySelectorAll:()=>[]},performance};
 const {installStartupClock}=require('./profile-app.cjs');
 require('node:vm').runInNewContext('('+installStartupClock+')()',sandbox);
 const clock=sandbox.window.__cargoStartup;
 const site={method:'some',file:'app/freight.js',line:15};
 assert.equal(clock.paymentPass(['private'],site,x=>x==='private'),true);
 assert.equal(clock.paymentPass([0,2,3],site,Boolean),true);
 assert.equal(clock.paymentPass([],site,Boolean),false);
 const sum={...site,method:'reduce',line:16};
 assert.equal(clock.paymentPass([1,2],sum,(n,x)=>n+x,5),8);
 let reads=0;
 clock.watchLedger(()=>{
  reads++;
  return [{items:[],available:17},{items:['private']},{items:[1,2],needsReview:true},{items:[3,4,5],available:3}]
 });
 assert.equal(reads,0);
 const result=clock.finish();
 assert.equal(reads,1);
 assert.deepEqual(JSON.parse(JSON.stringify(result.paymentPasses)),[
  {...site,calls:3,empty:1,single:1,items:4,visited:3},{...sum,calls:1,empty:0,single:0,items:2,visited:2}
 ]);
 assert.deepEqual(JSON.parse(JSON.stringify(result.paymentLinks)),
  {empty:1,single:1,multiple:2,items:6,maxItems:3,review:1,available:2});
 assert.ok(!JSON.stringify(result).includes('private'))
}
assert.ok(!light.includes('__cargoStartup.wrap(')&&!light.includes('__cargoStartup.read('),'time sections without per-call probes');
const markers=page=>page.match(/__cargoStartup\.section\(\{[^}]+\}\)/g);
assert.deepEqual(markers(light),markers(probed));
for(const name of ['valueOfOrder','netCost','totalOf','chargedTotal','matchesBank']){
 assert.ok(probed.includes('"name":"'+name+'"'),'missing price calculation '+name);
 assert.ok(!light.includes('"name":"'+name+'"'))
}
for(const name of ['activeParcel','parcelState','parcelKey','receiptOf','billable','matchesScope','weightOf','weighed','freight','loadFor']){
 assert.ok(probed.includes('"name":"'+name+'"'),'missing parcel calculation '+name);
 assert.ok(!light.includes('"name":"'+name+'"'))
}
for(const page of [light,probed])for(const name of ['recipientNames','users'])
 assert.ok(page.includes('"name":"'+name+'","caller":"renderPeople"'),'missing recipient loop '+name);
for(const page of [light,probed])for(const name of ['actual','byLoad'])
 assert.ok(page.includes('"name":"'+name+'","caller":"recalculate"'),'missing shipment loop '+name);
const logistics=['invalidateStatement','refreshProgress','refreshCards','refreshOrderPeople','update','renderPeople','refreshLoads','renderArrivals'];
const startupOrderSteps={
 update:['refreshOrderFilters','filterOrders','filtered','displayOrders'],
 displayOrders:['updateOrderTotals','orderGallery.set','updateOrderSelection']
};
for(const [caller,names] of Object.entries(startupOrderSteps))for(const name of names)for(const page of [light,probed]){
 assert.ok(page.includes('"name":"'+name+'","caller":"'+caller+'"'),'missing '+caller+' step '+name)
}
for(const name of logistics)for(const page of [light,probed]){
 assert.ok(page.includes('"name":"'+name+'","caller":"refreshLogistics"'),'missing refresh step '+name)
}
assert.ok(light.split('\n').some(line=>line.includes('section({"file":"app/view.html"')&&line.includes('const orders=readOrders(')),
 'measure converting orders independently of setup');
const earlyStartup=[
 ['request','app/view.html','stateRequest=fetch('],
 ['font','app/view.html','document.fonts?.load('],
 ['channel','app/gate.js','const loginChannel='],
 ['locale','app/gate.js','const gramFormat='],
 ['wasm','web/delivery.js','const cargoCore ='],
 ['headers','app/view.html','const response=await stateRequest'],
 ['body','app/view.html','const initialState=await response.json()']
];
for(const [name,file,needle] of earlyStartup){
 const line=probed.split('\n').find(row=>row.includes(needle));
 assert.ok(line.includes('__cargoStartup.early(')&&line.includes('"name":"'+name+'"')&&
           line.includes('"file":"'+file+'"')&&line.includes('__cargoStartup.endEarly()'),name)
}
assert.ok(probed.includes('wrap(grams,'),'attribute weight formatting to its caller');
assert.ok(probed.includes('wrap(drawStatementSummary,'),'attribute statement totals to their caller');
assert.ok(probed.split('\n').some(line=>line.includes('section({"file":"app/statement.js"')&&line.includes('for(const r of ledger)')),
 'separate classifications from rendering the statement');
assert.ok(probed.includes('wrap(history.replaceState.bind(history),'),'attribute synchronous URL changes to the call site');
assert.ok(probed.split('\n').some(line=>line.includes('section({"file":"app/scan.js"')&&line.includes('for(const o of orders)')),
 'separate tracking key normalization from scanner setup');
for(const [file,markers] of [['arrivals',['arrivals','receiptOf']],['parcels',['parcelStatuses','parcelKey']]]){
 for(const name of markers)assert.ok(probed.split('\n').some(line=>line.includes('section({"file":"app/'+file+'.js"')&&
  line.includes(' '+name+'=')),'isolate parcel lookup setup at '+name)
}
assert.ok(probed.split('\n').some(line=>line.includes('buildTrackIndex=window.__cargoStartup.wrap(')),
 'missing timing of the first scan index build');
assert.ok(probed.includes('orderCaption=window.__cargoStartup.wrap('),'attribute order labels to the requesting view');
for(const code of ['for(const o of orders)if(!cancelledImport','if(initialState.marketDetails)','const shopFilter=']){
 assert.ok(probed.split('\n').some(line=>line.includes('section({"file":"app/orders.js"')&&line.includes(code)),code)
}
assert.equal(probed.split('\n').length,html.split('\n').length,'preserve all source lines');
assert.ok(!html.includes('__cargoStartup')&&probed.includes('__cargoStartup'));
assert.throws(()=>probeStartup(html+'\n',map),/rebuild/);

function assertOrderLoops(profile,count,groups,visible){
 const indexes=profile.find(row=>row.steps?.some(step=>step.caller==='recalculate'));
 assert.equal(indexes.file,'app/freight.js');
 assert.deepEqual(indexes.steps.map(s=>[s.name,s.items]),[['actual',count],['byLoad',groups]]);
 const badges=profile.flatMap(s=>s.steps||[]).find(s=>s.name==='update').steps.find(s=>s.name==='filtered');
 assert.equal(badges.items,visible);
 for(const step of [...indexes.steps,badges]){
  assert.ok(step.ms>=0&&step.ms===step.selfMs);
  const source=fs.readFileSync(path.join(root,step.file),'utf8').split('\n')[step.line-1];
  assert.ok(source.includes(' of '+step.name+')'),source)
 }
}
function assertBalanceSites(calls,n){
 const row=calls.find(r=>r.name==='balanceFor'&&r.caller==='renderPeople');
 assert.equal(row.sites.length,2);
 assert.equal(row.sites[0].items,n);
 assert.ok(row.sites[1].items>0&&row.sites[1].items<n);
 for(const field of ['calls','items','ms','selfMs']){
  assert.ok(Math.abs(row[field]-row.sites.reduce((sum,s)=>sum+s[field],0))<.001)
 }
 for(const site of row.sites){
  assert.equal(site.file,'app/people.js');
  assert.ok(fs.readFileSync(path.join(root,site.file),'utf8').split('\n')[site.line-1].includes('balanceFor('));
  assert.ok(site.ms>=site.selfMs&&site.selfMs>=0)
 }
 return row
}
function assertStartup(summary,n){
 const {heap}=summary.startup;
 assert.ok(heap.beforeGC.usedSize>0&&heap.afterGC.usedSize>0);
 assert.ok(heap.liveState.includes('loads'),'current loads still back editable rows');
 assert.ok(!heap.liveState.includes('state'),'the raw JSON response is still reachable');
 assert.ok(!heap.liveState.includes('orders')&&!heap.liveState.includes('ledger'),'raw row arrays are still reachable');
 assert.ok(heap.interval>0&&heap.sampledBytes>0);
 assert.equal(heap.sampledBytes,heap.sites.reduce((sum,row)=>sum+row.bytes,0));
 assert.ok(heap.sites.some(row=>row.owner.startsWith('app/')&&row.bytes>0));
 for(const name of ['beforeRead','readingState','afterRead']){
  const phase=heap.phases[name];
  assert.ok(phase.samples>0&&phase.bytes>0,name);
  for(const field of ['samples','bytes']){
   assert.equal(heap.sites.reduce((sum,row)=>sum+(row.phases?.[name]?.[field]||0),0),phase[field])
  }
 }
 assert.equal(heap.phases.unknown,undefined);
 assert.ok(!JSON.stringify(heap).includes('261105-'));
 const {decode}=summary.startup;
 assert.ok(decode&&decode.parseMs>=0&&decode.textMs>=0,'separate JSON parse and reading the response body');
 assert.equal(decode.fields.orders.items,n);
 assert.equal(decode.fields.ledger.items,n);
 for(const name of ['orders','ledger']){
  const {columns,bytes}=decode.fields[name];
  if(name==='ledger'&&!decode.fields.rowFormat){assert.equal(columns,undefined);continue}
  assert.equal(columns.length,name==='ledger'?10:decode.fields.rowFormat?25:11);
  assert.ok(columns.every((col,i)=>col.items===n&&col.index===i&&col.bytes>0&&col.repeatedBytes<=col.bytes));
  // Brackets around the table and each row, plus commas between cells and rows.
  assert.equal(columns.reduce((sum,c)=>sum+c.bytes,0)+n*(columns.length+2)+1,bytes)
 }
 assert.equal(decode.fields.orders.columns[1].distinct,n);
 assert.ok(decode.fields.orders.columns[0].repeatedBytes>0);
 if(decode.fields.rowFormat){
  assert.ok(!decode.fields.saved&&!decode.fields.bankLinks&&!decode.fields.pdd)
 }else assert.equal(decode.fields.saved.items,n);
 for(const field of Object.values(decode.fields)){
  assert.ok(field.bytes>0&&field.parseMs>=0);
  assert.ok(!('value' in field))
 }
 assert.ok(decode.bytes>=decode.fields.orders.bytes+decode.fields.ledger.bytes+(decode.fields.saved?.bytes||0));
 assert.ok(!JSON.stringify(decode).includes('261105-'),'the profile must not include order identifiers');
 assert.ok(summary.savePrice.decode.fields.deliveryUnchanged);
 assert.ok(!summary.orderSearch.decode);
 const {sections,calls,early}=summary.startup.setup;
 assert.deepEqual(summary.startup.setup.paymentLinks,{empty:0,single:n,multiple:0,items:n,maxItems:1,review:0,available:0});
 assert.deepEqual(summary.startup.setup.paymentPasses,[],'single debits need no array callbacks');
 const dayCheck=calls.find(row=>row.name==='paymentDayChanged');
 assert.equal(dayCheck.caller,'app/freight.js');
 assert.equal(dayCheck.calls,n);
 const sites=rows=>rows.map(({file,line})=>[file,line]);
 assert.deepEqual(sites(summary.startup.sections),sites(sections));
 for(const profile of [summary.startup.sections,sections]){
  assertOrderLoops(profile,n,2,n);
  const parent=profile.find(row=>row.steps?.some(step=>step.caller==='refreshLogistics'));
  assert.ok(parent&&parent.file==='app/freight.js');
  assert.deepEqual(parent.steps.map(step=>step.name),logistics);
  const people=parent.steps.find(step=>step.name==='renderPeople');
  assert.deepEqual(people.steps.map(item=>item.name),['recipientNames','users']);
  for(const item of people.steps){
   assert.equal(item.file,'app/people.js');
   assert.equal(item.caller,'renderPeople');
   assert.ok(fs.readFileSync(path.join(root,item.file),'utf8').split('\n')[item.line-1].includes(item.name))
  }
  assert.ok(people.selfMs>=0&&Math.abs(people.ms-people.selfMs-people.steps.reduce((sum,s)=>sum+s.ms,0))<.001);
  const nested=parent.steps.find(step=>step.name==='update');
  for(const item of [nested,nested.steps.find(step=>step.name==='displayOrders')]){
   assert.deepEqual(item.steps.map(step=>step.name),startupOrderSteps[item.name]);
   assert.ok(item.selfMs>=0&&Math.abs(item.ms-item.selfMs-item.steps.reduce((sum,s)=>sum+s.ms,0))<.001);
   for(const step of item.steps){
    assert.equal(step.file,'app/orders.js');
    assert.equal(step.caller,item.name);
    assert.ok(step.ms>=0&&step.selfMs>=0);
    const site=step.name==='filtered'?'of filtered)':step.name+'(';
    assert.ok(fs.readFileSync(path.join(root,step.file),'utf8').split('\n')[step.line-1].includes(site))
   }
  }
  assert.ok(parent.steps.reduce((sum,step)=>sum+step.ms,0)<=parent.ms+.001);
  for(const step of parent.steps){
   assert.ok(step.ms>=0&&step.file===parent.file&&step.caller==='refreshLogistics');
   assert.ok(fs.readFileSync(path.join(root,step.file),'utf8').split('\n')[step.line-1].includes(step.name+'('))
  }
 }
 assert.ok(summary.startup.sections.every(row=>row.ms>=0)&&summary.startup.sections.some(row=>row.ms>0));
 assert.deepEqual(early.map(row=>row.name),earlyStartup.map(([name])=>name));
 for(const [i,row] of early.entries()){
  const [name,file,needle]=earlyStartup[i];
  assert.equal(row.file,file);
  assert.ok(fs.readFileSync(path.join(root,file),'utf8').split('\n')[row.line-1].includes(needle),name);
  assert.equal(row.caller,i<2?'document':'start');
  assert.ok(row.ms>=0&&row.startMs>=0);
  if(i)assert.ok(early[i-1].startMs+early[i-1].ms<=row.startMs+.001)
 }
 assert.ok(!JSON.stringify(early).includes('261105-'));
 assert.equal(calls.find(row=>row.name==='drawStatementSummary')?.calls,1);
 const mapper=calls.find(row=>row.name==='readOrders');
 assert.equal(mapper?.items,n,'attribute the conversion of all server rows');
 assert.equal(mapper.file,'app/view.html');
 assert.equal(mapper.calls,1);
 assert.ok(!calls.some(row=>row.name==='orderCaption'&&row.caller==='readOrders'));
 const view=fs.readFileSync(path.join(root,mapper.file),'utf8').split('\n');
 const conversion=sections.find(s=>s.file===mapper.file&&view[s.line-1].startsWith('const orders=readOrders('));
 assert.ok(conversion&&mapper.ms<=conversion.ms+0.001);
 const {cards,nodes,editors}=summary.startup.setup.orders;
 assert.ok(cards>0&&nodes>cards&&editors>=0&&editors<=cards);
 const built=calls.find(row=>row.name==='orderCard');
 assert.equal(built.calls,cards);
 const gallery=calls.filter(r=>r.grid==='rows'&&r.file==='app/gallery.js');
 assert.equal(calls.find(r=>r.name==='displayOrders'&&r.caller==='update').items,n);
 assert.equal(gallery.find(r=>r.name==='set'&&r.caller==='displayOrders').items,n);
 const layout=gallery.find(r=>r.name==='layout'&&r.caller==='set');
 assert.ok(layout.reads.some(r=>r.property==='clientWidth'));
 const lines=fs.readFileSync(path.join(root,layout.file),'utf8').split('\n');
 for(const read of layout.reads){
  assert.ok(lines[read.line-1].includes(read.property),read);
  assert.ok(read.calls>=1&&read.ms>=0&&read.ms<=layout.selfMs+0.001)
  assert.notEqual(read.target,'cell','forced a layout immediately after mounting cards')
 }
 assert.equal(gallery.find(r=>r.name==='reconcile'&&r.caller==='layout').items,cards);
 assert.equal(built.caller,'reconcile');
 const photos=calls.filter(row=>row.name==='shopPhoto').reduce((n,row)=>n+row.calls,0);
 assert.ok(photos>0&&photos<cards*5,'prepared '+photos+' URLs for '+cards+' visible cards');
 assert.ok(summary.openOrder.medianMs>0);
 for(const name of ['app/view.html','app/freight.js','app/orders.js','app/scan.js']){
  assert.ok(sections.some(row=>row.file===name&&row.ms>=0),name)
 }
 const freight=fs.readFileSync(path.join(root,'app/freight.js'),'utf8').split('\n');
 const loops=sections.filter(s=>s.file==='app/freight.js'&&freight[s.line-1]?.startsWith('for('));
 assert.ok(loops.length>=2,'missing initialization loop locations');
 const scan=fs.readFileSync(path.join(root,'app/scan.js'),'utf8').split('\n');
 const index=sections.findIndex(s=>s.file==='app/scan.js'&&scan[s.line-1].startsWith('for(const o of orders)'));
 assert.ok(index>=0&&scan[sections[index+1].line-1].startsWith('const matches='));
 const orderLines=fs.readFileSync(path.join(root,'app/orders.js'),'utf8').split('\n');
 const orderSteps=sections.filter(s=>s.file==='app/orders.js').map(s=>orderLines[s.line-1]);
 assert.ok(orderSteps.some(line=>line.startsWith('if(initialState.marketDetails)')));
 assert.ok(orderSteps.some(line=>line.startsWith('const shopFilter=')));
 const update=calls.find(row=>row.name==='update'&&row.caller==='refreshLogistics');
 const filter=calls.find(row=>row.name==='filterOrders'&&row.caller==='update');
 const weight=calls.find(row=>row.name==='grams'&&row.caller==='refreshProgress');
 assert.equal(weight?.file,'app/gate.js');
 assert.equal(weight.calls,1);
 const first=calls.find(row=>row.name==='parcelState'&&row.caller==='activeParcel');
 assert.equal(first?.file,'app/parcels.js');
 assert.equal(calls.find(r=>r.name==='activeParcel'&&r.caller==='refreshProgress')?.calls,n);
 assert.ok(first.calls>=n);
 assert.equal(first.misses,n);
 assert.ok(!calls.some(r=>r.name==='parcelKey'),'empty receipt and status tables require no tracking keys');
 assert.equal(calls.filter(r=>r.name==='parcelState').reduce((sum,r)=>sum+r.misses,0),n);
 assert.ok(weight.ms<=calls.find(row=>row.name==='refreshProgress').ms+0.001);
 assert.equal(update.file,'app/orders.js');
 assert.equal(filter.file,'app/orders.js');
 assert.ok(update.ms>=filter.ms&&filter.calls===1);
 assert.equal(filter.items,n,'reuse the current purchases from the progress pass');
 assert.ok(!calls.some(row=>row.caller==='filterOrders'&&row.name==='matchesScope'));
 for(const key of ['ordersTransit','ordersAll']){
  assert.ok(summary[key]?.medianMs>0,'missing status switch '+key);
  assert.equal(summary[key].calls.find(row=>row.name==='displayOrders').items,n);
  assert.ok(!summary[key].calls.some(row=>row.name==='filterOrders'),'status switches refiltered the entire list');
  assert.ok(summary[key].calls.some(row=>row.name==='updateOrderTotals'))
 }
 const cardsUpdated=calls.find(row=>row.name==='refreshCards');
 assert.equal(cardsUpdated.items,0,'no existing editors or cards before the first render');
 assert.equal(cardsUpdated.maxItems,0);
 assert.ok(calls.some(r=>r.name==='refreshOrderCard'&&r.caller==='orderCard'&&r.calls>0));
 assert.equal(summary.savePrice.calls.find(row=>row.name==='refreshCards').items,1);
 assert.ok(!summary.savePrice.calls.some(row=>row.name==='filterOrders'),'price update needlessly refiltered orders');
 const balances=assertBalanceSites(calls,n);
 assert.equal(calls.find(row=>row.name==='billable'&&row.caller==='balanceFor').calls,balances.items);
 assert.ok(calls.some(row=>row.name==='weightOf'&&row.caller==='refreshProgress'&&row.calls>0));
 assert.ok(balances.items>=n&&balances.maxItems<n,'balance workload per recipient');
 const prices=calls.filter(row=>row.name==='valueOfOrder'&&row.caller==='netCost');
 assert.equal(prices.length,1);
 assert.equal(prices[0].file,'app/freight.js');
 assert.ok(prices[0].calls>=n);
 assert.ok(calls.some(row=>row.name==='netCost'&&row.caller==='balanceFor'&&row.calls>=n));
 assert.ok(!calls.some(row=>row.name==='matchesBank'&&row.caller==='balanceFor'),
  'an exact debit needs no review of its price during balance calculation');
 const updated=summary.savePrice.calls.find(row=>row.name==='balanceFor'&&row.caller==='renderPeople');
 assert.ok(updated.items<n&&updated.calls<=2,'restrict a single edit to the affected account and period');
 assert.ok(calls.some(row=>row.name==='recipientPeriod'&&row.caller==='renderPeople'&&row.items===n));
 assert.ok(!calls.some(row=>row.name==='matchesScope'&&['renderPeople','recipientPeriod'].includes(row.caller)),
  'the current load selection needs only one pass per recipient');
 assert.equal(calls.find(row=>row.name==='weightOf'&&row.caller==='balanceFor').calls,balances.items);
 assert.ok(!calls.some(row=>row.name==='measuredSummary'&&row.caller==='renderPeople'),
  'display the billed weight from the balance without another scan');
 for(const key of ['people','freight','statement','orders']){
  const nav=summary[key].calls.find(row=>row.name==='history.replaceState');
  assert.equal(nav.caller,'switchPage');
  assert.equal(nav.file,'app/scan.js');
  assert.ok(fs.readFileSync(path.join(root,nav.file),'utf8').split('\n')[nav.line-1].includes('history.replaceState('));
  assert.equal(nav.calls,1);
  assert.ok(nav.ms<=summary[key].calls.find(row=>row.name==='switchPage').ms+.001);
 }
 for(const key of ['peopleSearch','peopleClear']){
  assert.ok(summary[key]?.medianMs>0,'missing '+key);
  assert.ok(summary[key].calls.some(row=>row.name==='renderPeople'));
  assert.ok(!summary[key].calls.some(row=>['balanceFor','recipientPeriod'].includes(row.name)),
   'a person filter should only change visibility')
 }
 for(const phase of [calls,summary.freight.calls]){
  assert.ok(!phase.some(row=>row.name==='parcels'&&row.caller==='renderLoads'),
   'the unassigned badge should not build parcel lists')
 }
 assert.ok(!calls.some(row=>['renderLoads','countParcels','loadRow'].includes(row.name)));
 assert.equal(summary.freight.calls.find(row=>row.name==='countParcels').items,n-600);
 assert.equal(summary.freight.calls.find(row=>row.name==='renderLoads').calls,1);
 const arrowSources={netCost:'freight',totalOf:'freight',chargedTotal:'freight',matchesBank:'freight',
  parcelKey:'parcels',receiptOf:'arrivals',billable:'parcels',weightOf:'freight',freight:'freight',
  weighed:'loads',loadFor:'loads'};
 for(const row of calls){
  const line=fs.readFileSync(path.join(root,row.file),'utf8').split('\n')[row.line-1];
  if(Object.hasOwn(arrowSources,row.name)){
   assert.equal(row.file,'app/'+arrowSources[row.name]+'.js');
   assert.ok(line.startsWith('const '+row.name+'=')&&line.includes('=>'),line)
  }else assert.ok(line.trimStart().startsWith('function '+row.name+'('),line);
  assert.ok(row.ms>=row.selfMs&&row.selfMs>=0&&row.calls>0);
 }
}
function assertStatement(summary,n){
 const calls=(key,fn)=>summary[key].calls.filter(row=>row.name===fn).reduce((sum,row)=>sum+row.calls,0);
 for(const key of ['ledgerPrefix','ledgerWord','ledgerSearch','ledgerClear','ledgerAgain','ledgerAmount']){
  assert.ok(summary[key]?.medianMs>0,'missing '+key);
  assert.equal(calls(key,'filterStatement'),1,key)
 }
 assert.equal(calls('statement','statementSearch'),0);
 assert.equal(calls('statement','drawStatementSummary'),0,'rebuilt the same statement totals');
 const indexed=['ledgerFocus','ledgerPrefix','ledgerWord','ledgerSearch','ledgerClear','ledgerAgain']
  .filter(key=>summary[key]).reduce((sum,key)=>sum+calls(key,'statementSearch'),0);
 assert.equal(indexed,n);
 assert.equal(calls('ledgerSearch','statementRow'),1);
 for(const key of ['ledgerPrefix','ledgerWord'])assert.equal(calls(key,'statementRow'),0,key+' rebuilt unchanged payment cards');
 const render=summary.statement.calls.find(row=>row.name==='statementRow');
 assert.equal(render.caller,'reconcile');
 const gallery=summary.statement.calls.filter(r=>r.grid==='statementRows');
 assert.ok(gallery.some(r=>r.scope==='createGroupedGallery'&&r.name==='set'&&r.caller==='displayPayments'));
 assert.ok(gallery.some(r=>r.scope==='createGallery'&&r.name==='set'&&r.caller==='set'));
 const columns=gallery.find(r=>r.name==='syncColumns'&&r.caller==='set');
 assert.ok(columns);
 assert.equal(columns.reads?.length??0,0,'single-item payments measured group spans');
 assert.equal(gallery.find(r=>r.name==='reconcile').items,render.calls);
 const layout=gallery.find(r=>r.name==='layout'&&r.caller==='set');
 assert.ok(!layout.reads.some(r=>r.target==='cell'));
 const display=summary.statement.calls.find(row=>row.name==='displayPayments');
 assert.equal(display.caller,'filterStatement');
 assert.equal(display.items,n);
 assert.equal(render.file,'app/statement.js');
 assert.ok(render.calls>0&&render.calls<n)
}
for(const [file,needle] of [
 ['app/orders.js','function filterOrders('],['app/view.html','const initialState='],
 ['app/statement.js','function refreshStatement('],['app/freight.js','function refreshLogistics('],
 ['web/delivery.js','CARGO_WASM_BASE64']
]){
 const source=fs.readFileSync(path.join(root,file),'utf8').split('\n');
 const pos=source.findIndex(line=>line.includes(needle));
 assert.ok(pos>=0,needle);
 const row=html.split('\n').findIndex(line=>line.startsWith(source[pos].split('CARGO_WASM_BASE64')[0]));
 assert.ok(row>=0,needle);
 assert.deepEqual(lookup(row),{file,line:pos+1});
}
const lineNumber=html.split('\n').findIndex(line=>line.includes('function filterOrders('));
const stats=summarize({nodes:[
 {id:1,children:[2],callFrame:{url:'http://127.0.0.1:18770/',scriptId:'2',functionName:'update',lineNumber:lineNumber+1}},
 {id:2,children:[3],callFrame:{url:'',scriptId:'2',functionName:'filterOrders',lineNumber}},
 {id:3,callFrame:{url:'',scriptId:'0',functionName:'filter',lineNumber:-1}},
 {id:4,callFrame:{url:'',scriptId:'0',functionName:'(idle)',lineNumber:-1}}
],samples:[3,3,2,4]},lookup);
assert.deepEqual(stats.owners,{'app/orders.js':3,runtime:1});
assert.match(stats.self[0].caller,/filterOrders @ app\/orders.js:\d+/);
assert.equal(stats.self.reduce((sum,row)=>sum+row.samples,0),4);
// A short action can spend its entire sampled time in another module.
// Recursive or nested frames from one source count once per stack.
const paint=html.split('\n').findIndex(line=>line.includes('function drawChoices('));
const nested=summarize({nodes:[
 {id:1,children:[2],callFrame:{url:'http://127.0.0.1:18770/',scriptId:'2',functionName:'update',lineNumber:lineNumber+1}},
 {id:2,children:[3],callFrame:{url:'',scriptId:'2',functionName:'filterOrders',lineNumber}},
 {id:3,callFrame:{url:'',scriptId:'2',functionName:'drawChoices',lineNumber:paint}}
],samples:[3,3,3]},lookup);
assert.deepEqual(nested.owners,{'app/bank.js':3});
assert.deepEqual(nested.inclusive,{'app/orders.js':3,'app/bank.js':3});
assert.deepEqual(stats.inclusive,stats.owners);
// HeapProfiler returns a tree, with native allocations under the JS frame
// that requested them. Do not count the same bytes in both frames.
const script={scriptId:'2',url:'http://127.0.0.1:18770/',functionName:'update',lineNumber:lineNumber+1};
const native={scriptId:'0',url:'',functionName:'(native)',lineNumber:-1};
const heap=heapSummary({callFrame:native,selfSize:80,children:[
 {callFrame:script,selfSize:10,children:[
  {callFrame:{...script,url:'',functionName:'filterOrders',lineNumber},selfSize:20,children:[
   {callFrame:native,selfSize:100,children:[]}
  ]}
 ]}
]},lookup);
assert.equal(heap.sampledBytes,210);
assert.deepEqual(heap.owners,{'app/orders.js':130,runtime:80});
assert.equal(heap.sites[0].bytes,100);
assert.match(heap.sites[0].caller,/filterOrders @ app\/orders.js:\d+/);
assert.equal(heap.sites.at(-1).bytes,10);
// Only samples still alive at the final GC count. The browser may return
// samples out of order and can merge several nodes into one source row.
const memory=heapSummary({id:1,callFrame:native,selfSize:81,children:[
 {id:2,callFrame:script,selfSize:16,children:[]},
 {id:3,callFrame:script,selfSize:32,children:[]}
]},lookup,undefined,[
 {ordinal:10,nodeId:2,size:16},{ordinal:7,nodeId:1,size:60},
 {ordinal:1,nodeId:1,size:20},{ordinal:11,nodeId:3,size:32}
],[new Set([1,4]),new Set([1,4,7,9])]);
assert.equal(memory.sampledBytes,129);
assert.deepEqual(memory.phases,{
 beforeRead:{samples:1,bytes:20},readingState:{samples:1,bytes:60},afterRead:{samples:2,bytes:48}
});
assert.equal(memory.sites[0].phases.readingState.bytes,60);
assert.deepEqual(memory.sites[1].phases,{afterRead:{samples:2,bytes:48}});
assert.equal(heap.phases,undefined);
const noOrdinal=heapSummary({id:1,callFrame:native,selfSize:8,children:[]},lookup,undefined,
 [{nodeId:1,size:8}],[new Set(),new Set()]);
assert.deepEqual(noOrdinal.phases,{unknown:{samples:1,bytes:8}});
// The outer async start() contains code from many files. V8 may split
// the same line across several tick records, or omit some positions.
const storage=html.split('\n').findIndex(line=>line.includes('let version=initialState.version;'));
const view=html.split('\n').findIndex(line=>line.includes('async function start('));
assert.ok(storage>=0&&view>=0,'missing source line for application startup');
const boot=summarize({nodes:[{
 id:1,callFrame:{url:'http://127.0.0.1:18770/',scriptId:'2',functionName:'start',lineNumber:view},
 positionTicks:[{line:storage+1,ticks:2},{line:storage+1,ticks:1}]
}],samples:[1,1,1,1]},lookup);
assert.deepEqual(boot.owners,{'app/storage.js':3,'app/view.html':1});
assert.deepEqual(boot.lines[0],{...lookup(storage),samples:3});
const trace=[
 {pid:2,tid:5,name:'cargo:orders:start',ts:20,tts:80},
 {pid:2,tid:5,name:'Layout',ts:50,dur:1000,tdur:310,args:{beginData:{dirtyObjects:12,totalObjects:80,stackTrace:[
  {url:'http://127.0.0.1:18770/',functionName:'filterOrders',lineNumber:lineNumber+1}
 ]}}},
 {pid:2,tid:3,name:'Layout',ts:80,dur:2000},
 {pid:2,tid:5,name:'cargo:orders:end',ts:1050,tts:509},
 {pid:2,tid:5,name:'cargo:ordersFrames:start',ts:1051},
 {pid:2,tid:5,name:'Layout',ts:1060,dur:1000},
 {pid:2,tid:5,name:'Paint',ts:2061,dur:800},
 {pid:2,tid:5,name:'cargo:ordersFrames:end',ts:2900}
];
const threads={};
const [layout]=rendering(trace,lookup,undefined,threads).orders;
assert.deepEqual(threads.orders,{wallMs:1.03,cpuMs:0.429,offCpuMs:0.601});
assert.equal(threads.ordersFrames,undefined,'trace lacks a thread clock');
assert.equal(layout.cpuMs,0.31);
{
 const {threadSections}=require('./profile-app.cjs');
 const marks=[0,1,2,3,4,5,6].map(i=>({pid:1,tid:2,name:'cargo:boundary:'+i,ts:1200*i,tts:380*i}));
 marks[6].tid=3;
 const sections=[{beginMark:0,endMark:5,steps:[{beginMark:1,endMark:4,steps:[{beginMark:2,endMark:3}]}]},
  {beginMark:5,endMark:6},{beginMark:6,endMark:7}];
 threadSections(sections,marks.reverse());
 assert.deepEqual(sections[0].thread,{wallMs:6,cpuMs:1.9,offCpuMs:4.1});
 assert.equal(sections[0].steps[0].thread.cpuMs,1.14);
 assert.deepEqual(sections[0].steps[0].steps[0],{thread:{wallMs:1.2,cpuMs:0.38,offCpuMs:0.82}});
 assert.deepEqual(sections.slice(1),[{},{}],'never combine unrelated threads or incomplete spans')
}
assert.equal(layout.ms,1);
assert.equal(layout.dirtyObjects,12);
assert.equal(layout.totalObjects,80);
assert.deepEqual(rendering(trace,lookup).ordersFrames.map(e=>e.name),['Layout','Paint']);
assert.match(layout.stack[0],/^filterOrders @ app\/orders.js:\d+$/);
{
 const url='http://127.0.0.1:18770/#orders';
 const pos={lineNumber:lineNumber+1,url};
 const event=(name,ts,dur,tdur,args)=>({pid:7,tid:2,name,ts,dur,tdur,args});
 const events=[
  event('cargo:startup:start',100),
  event('v8.compile',400,200,120,{data:pos}),
  event('ParseHTML',100,2000,1290,{beginData:{startLine:cssRow,url},endData:{endLine:lineNumber}}),
  event('EvaluateScript',300,1300,890,{data:pos}),
  event('FunctionCall',650,300,150,{data:pos}),
  event('Layout',700,100,60),
  event('EvaluateScript',1800,200,120,{data:{...pos,url:'https://example.invalid/secret'}}),
  event('Paint',2200,500,310),
  event('cargo:startup:end',2500)
 ];
 const result=rendering(events,lookup).startup;
 const [parser,script]=result,byName=name=>result.find(e=>e.name===name);
 assert.deepEqual(parser.source,lookup(cssRow));
 assert.deepEqual(parser.endSource,lookup(lineNumber));
 assert.deepEqual(script.source,lookup(lineNumber));
 assert.equal(byName('v8.compile').parent,script.id);
 assert.equal(byName('FunctionCall').parent,script.id);
 assert.equal(byName('Layout').parent,byName('FunctionCall').id);
 assert.equal(script.parent,parser.id);
 assert.equal(parser.startMs,0);
 assert.equal(script.startMs,.2);
 assert.equal(parser.selfMs,.5);
 assert.equal(parser.selfCpuMs,.28);
 assert.equal(script.selfMs,.8);
 assert.equal(script.selfCpuMs,.62);
 assert.equal(byName('Paint').ms,.3);
 assert.equal(byName('Paint').cpuMs,undefined);
 assert.ok(!JSON.stringify(result).includes('secret'));
 assert.equal(result.find(e=>e.name==='EvaluateScript'&&e.id!==script.id).source,undefined);
 events[1].tdur=undefined;
 assert.equal(rendering(events,lookup).startup[1].selfCpuMs,undefined);
}
console.log('PASS bundle source locations, stale builds and CPU sample attribution');

if(process.argv.includes('--browser'))(async()=>{
 const {chromium}=require('playwright');
 const browser=await chromium.launch();
 const temp=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'cargo-ui-'));
 try{
  const {bench}=require('./profile-app.cjs');
  const startServer=require('./profile-http.cjs'),page=await browser.newPage();
  const local=await startServer(page,root,JSON.stringify(stores),false);
  try{
   const errors=[];
   await startServer.stubImages(await page.context().newCDPSession(page),errors);
   const first=await page.goto(local.origin+'/#orders',{waitUntil:'domcontentloaded'});
   assert.ok(first.headers().etag);
   await page.waitForFunction(()=>!document.querySelector('main').inert);
   const logout=await page.request.post(local.origin+'/api/logout',{headers:{'X-Cargo':'8777'},data:{}});
   assert.equal(logout.status(),200);
   const pending=page.waitForResponse(local.origin+'/api/state');
   await page.reload({waitUntil:'domcontentloaded'});
   assert.equal((await pending).status(),401);
   await page.waitForSelector('#gate',{state:'visible'});
   assert.ok(await page.evaluate(()=>document.querySelector('main').inert));
   assert.deepEqual(errors,[]);
   console.log('PASS page reload rechecks the session after logout')
  }finally{await page.close();await local.close()}
  const run=await bench(browser,root,{n:1200,runs:1,cpuDir:temp,focusMs:200,varied:true});
  assert.equal(run.varied,true);
  assert.equal(run.http,false);
  for(const [key,ms] of Object.entries(run.med)){
   const span=run.resources[0].display[key];
   assert.ok(span.handlerMs<=ms&&ms<=span.twoFramesMs,key);
   assert.ok(span.handlerMs>=0,key)
  }
  assert.ok(run.med.openOrder>0);
  assert.ok(run.med.ledgerAgain>0,'missing search after returning from manual pairing');
  const summary=JSON.parse(fs.readFileSync(path.join(run.folder,'summary.json'),'utf8'));
  const render=summary.startup.rendering;
  assert.ok(render.some(r=>r.name==='ParseHTML'&&r.source&&r.endSource));
  assert.ok(render.some(r=>r.name==='EvaluateScript'&&r.source?.file==='app/reader.min.js'));
  assert.ok(render.every(r=>r.selfMs>=0&&r.selfMs<=r.ms));
  for(const row of render)if(row.parent!==undefined){
   const parent=render.find(r=>r.id===row.parent);
   assert.ok(parent&&row.startMs>=parent.startMs&&row.startMs+row.ms<=parent.startMs+parent.ms+.001)
  }
  assert.ok(!summary.startup.setup.calls.some(r=>r.name==='buildTrackIndex'));
  assert.ok(summary.openOrder.calls.some(r=>r.name==='orderCaption'&&r.file==='app/orders.js'));
  assertStartup(summary,run.n);
  if(summary.startup.thread){
   assert.ok(summary.startup.thread.cpuMs>0);
   assert.ok(summary.startup.sections.every(s=>s.thread?.cpuMs>=0));
   const steps=summary.startup.sections.flatMap(s=>s.steps||[]);
   assert.ok(steps.find(step=>step.name==='update').thread.cpuMs>0);
   assert.ok(summary.statement.framesThread.wallMs>0)
  }
  assertStatement(summary,run.n);
  assert.ok(run.med.savePrice>0,'missing price save with server acknowledgement');
  for(const name of ['editInfo','persist','refreshSavedState'])
   assert.ok(summary.savePrice.calls.some(row=>row.name===name&&row.file==='app/storage.js'&&row.calls===1),name);
  assert.ok(run.stateReady.every(ms=>ms>0&&ms<run.med.startup));
  assert.ok(summary.statement.rendering.some(e=>e.name==='Layout'&&e.stack.some(s=>s.includes('app/gallery.js'))));
  for(const [key,file,fn] of [
   ['startup','app/orders.js','filterOrders'],['orderClear','app/orders.js','filterOrders'],
   ['statement','app/statement.js','filterStatement'],['manual','app/bank.js','drawChoices'],['savePrice','app/storage.js','persist']
  ]){
   assert.ok(run.med[key]>0,key);
   const calls=key==='startup'?summary[key].setup.calls:summary[key].calls;
   assert.ok(calls.some(row=>row.file===file&&row.name===fn&&row.calls>0),key+' missing '+fn);
   assert.equal(summary[key].observedCalls[file],calls.filter(row=>row.file===file).reduce((sum,row)=>sum+row.calls,0));
   const raw=JSON.parse(fs.readFileSync(path.join(run.folder,key+'.cpuprofile'),'utf8'));
   assert.ok(raw.samples.length>0,key);
   for(const [source,n] of Object.entries(summary[key].owners))assert.ok(summary[key].inclusive[source]>=n);
   for(const n of Object.values(summary[key].inclusive))assert.ok(n<=raw.samples.length);
   assert.equal(Object.values(summary[key].owners).reduce((a,b)=>a+b,0),raw.samples.length)
  }
  for(const key of ['ledgerFocus','manualFocus']){
   assert.equal(summary[key].waitMs,200);
   assert.equal(summary[key].medianMs,undefined);
   assert.ok(fs.existsSync(path.join(run.folder,key+'.cpuprofile')))
  }
  assert.deepEqual(Object.keys(summary).sort(),[...Object.keys(run.med),'ledgerFocus','manualFocus'].sort());
  console.log('PASS offline UI profile including startup, orders, statement and manual payment')
  const live=await bench(browser,root,{n:1200,runs:1,cpuDir:temp,varied:true,http:true,ledgerTyping:true});
  assert.ok(live.ledgerTyping);
  assert.ok(Object.keys(live.med).indexOf('ledgerPrefix')<Object.keys(live.med).indexOf('ledgerSearch'));
  assert.equal(live.http,true);
  const [resources]=live.resources;
  assert.equal(resources.fixture.localIntercepts,0,'local requests must go directly to the C server');
  assert.ok(resources.fixture.images>0,'only synthetic images are served by the harness');
  for(const name of ['html','read','write'])assert.deepEqual(resources[name].server,[]);
  assert.equal(resources.html.bytes,Buffer.byteLength(html));
  assert.equal(resources.read.protocol,'http/1.1');
  assert.equal(resources.read.encodedBytes,resources.read.bytes);
  assert.ok(resources.read.transferBytes>=resources.read.encodedBytes);
  assert.ok(resources.read.bytes>resources.write.bytes&&resources.write.bytes>0);
  for(const name of ['html','read','write']){
   const r=resources[name];
   assert.equal(r.beforeRequestMs,r.request-r.start);
   assert.equal(r.waitMs,r.firstByte-r.request);
   assert.equal(r.downloadMs,r.end-r.firstByte);
   assert.ok(r.start<=r.request&&r.request<=r.firstByte&&r.firstByte<=r.end,JSON.stringify(r))
  }
  assert.equal(resources.read.end,live.stateReady[0]);
  const steps=resources.startup;
  assert.ok(Object.values(steps).every(ms=>ms>=0));
  assert.ok(Math.abs(Object.values(steps).reduce((a,b)=>a+b,0)-live.med.startup)<.001);
  assert.equal(steps.downloadMs,resources.read.downloadMs);
  assert.equal(steps.beforeRequestMs,resources.read.start);
  assert.equal(steps.applicationMs,resources.display.startup.handlerMs-resources.parsed);
  assert.equal(steps.layoutMs,live.med.startup-resources.display.startup.handlerMs);
  assert.ok(resources.consume>=resources.read.firstByte&&resources.consume<=resources.parsed);
  assert.ok(resources.parsed>=resources.read.end&&resources.parsed<=live.med.startup);
  assert.ok(resources.write.request>live.med.startup);
  assert.ok(resources.write.pricesOnly&&resources.write.bytes<100);
  const actual=JSON.parse(fs.readFileSync(path.join(live.folder,'summary.json'),'utf8'));
  assert.ok(actual.startup.decode.fields.rowFormat);
  assertStartup(actual,live.n);
  assertStatement(actual,live.n);
  assert.equal(actual.ledgerPrefix.calls.find(row=>row.name==='statementSearch').calls,live.n);
  for(const key of ['ledgerWord','ledgerSearch','ledgerAmount']){
   assert.ok(!actual[key].calls.some(row=>row.name==='statementSearch'),'duplicate payment indexing in '+key)
  }
  assert.ok(actual.statement.observedCalls['app/statement.js']>0);
  assert.ok(actual.statement.rendering.some(e=>e.stack.some(s=>s.includes('app/gallery.js'))));
  console.log('PASS isolated local server, resource timings, price acknowledgement and CPU attribution')
  await assert.rejects(bench(browser,root,{n:1200,pageName:'other'}),/page/i);
  const timed=await bench(browser,root,{n:1200,runs:1,cpuDir:temp,http:true,serverTiming:true,sync:true,markets:true,pageName:'arrivals'});
  assert.equal(timed.pageName,'arrivals');
  assert.ok(timed.shipments&&timed.varied);
  assert.ok(timed.med.orderHistory>0);
  const withLoads=JSON.parse(fs.readFileSync(path.join(timed.folder,'summary.json'),'utf8'));
  const builtIndex=withLoads.startup.setup.calls.find(r=>r.name==='buildTrackIndex');
  for(const name of ['parcelState','receiptOf']){
   const keys=withLoads.startup.setup.calls.find(r=>r.caller===name&&r.name==='parcelKey');
   assert.ok(keys?.calls>0,'attribute tracking key lookups to '+name)
  }
  assert.equal(builtIndex?.file,'app/scan.js');
  assert.equal(builtIndex.caller,'initial');
  assert.equal(builtIndex.calls,1);
  assert.equal(builtIndex.items,1200);
  assert.ok(!withLoads.scan.calls.some(r=>r.name==='buildTrackIndex'));
  for(const name of ['arrivals','parcelStatuses']){
   assert.ok(withLoads.startup.heap.liveState.includes(name),'reuse the original '+name+' lookup table')
  }
  assert.ok(timed.markets&&timed.med.marketSearch>0&&timed.med.marketClear>0);
  assert.equal(withLoads.startup.decode.fields.marketDetails.items,720);
  const firstView=withLoads.startup.setup.calls;
  assert.ok(!firstView.some(r=>r.name==='weightOf'&&r.caller==='recalculate'),
   'a confirmed delivery share needs no weight lookup during grouping');
  assertBalanceSites(firstView,timed.n);
  const hiddenGallery=firstView.filter(r=>r.grid==='rows');
  assert.ok(hiddenGallery.some(r=>r.name==='set'));
  assert.ok(!hiddenGallery.some(r=>r.reads?.length),'opening the scanner should not measure the hidden order grid');
  const visible=firstView.find(r=>r.name==='displayOrders'&&r.caller==='update');
  assert.ok(visible.items>0&&visible.items<1200,'delivered loads are absent from the current view');
  assert.equal(firstView.find(r=>r.name==='filterOrders'&&r.caller==='update').items,visible.items);
  assert.equal(firstView.find(r=>r.name==='parcelState'&&r.caller==='update').calls,visible.items,
   'look up the parcel state once per purchase when counting status badges');
  assert.ok(!firstView.some(r=>r.name==='billable'&&r.caller==='update'),
   'priced purchases need no billable check for the missing-price badge');
  assert.ok(!firstView.some(r=>r.caller==='filterOrders'&&r.name==='matchesScope'));
  assert.equal(withLoads.startup.decode.fields.marketDetails.boxes,960);
  const mapped=withLoads.startup.setup.calls.find(r=>r.name==='attachMarketDetails');
  assert.ok(mapped.file==='app/orders.js'&&mapped.items===720);
  for(const rows of [withLoads.startup.sections,withLoads.startup.setup.sections]){
   assertOrderLoops(rows,1200,13,visible.items);
   const steps=rows.find(row=>row.steps?.some(step=>step.caller==='attachMarketDetails')).steps;
   assert.deepEqual(steps.map(step=>[step.name,step.items]),[['lines',720]]);
   assert.equal(steps[0].steps,undefined);
   for(const step of steps){
    assert.ok(fs.readFileSync(path.join(root,step.file),'utf8').split('\n')[step.line-1].includes(step.name));
    assert.ok(step.selfMs===step.ms&&step.ms>=0)
   }
  }
  assert.ok(withLoads.marketSearch.calls.some(r=>r.name==='filterOrders'));
  const people=withLoads.people;
  assert.equal(people.dom.rows,48);
  assert.equal(withLoads.startup.decode.fields.bankChannels.items,8);
  const bank=withLoads.startup.setup.calls.find(r=>r.name==='bankEntry');
  assert.equal(bank.calls,timed.n);
  assert.equal(bank.maxItems,10);
  assert.equal(bank.file,'app/freight.js');
  const totals=withLoads.startup.setup.calls.find(r=>r.name==='totalsOf'&&r.caller==='updateOrderTotals');
  const prices=withLoads.startup.setup.calls.find(r=>r.name==='netCost'&&r.caller==='totalsOf');
  assert.equal(prices.calls,totals.items,'calculate each displayed price once, with or without a measured charge');
  assert.ok(!withLoads.startup.setup.calls.some(r=>r.name==='netCost'&&r.caller==='totalOf'));
  assert.ok(people.dom.nodes>people.dom.rows&&people.dom.rendered>0);
  assert.ok(people.dom.rendered<people.dom.rows,'offscreen account details should not all require layout');
  assert.ok(people.rendering.some(e=>e.name==='Layout'&&e.totalObjects>=e.dirtyObjects&&e.dirtyObjects>0));
  assert.ok(Array.isArray(people.frames)&&Array.isArray(withLoads.arrivalReceived.frames));
  assert.ok(withLoads.startup.setup.calls.some(r=>r.name==='overview'&&r.caller==='renderArrivals'));
  for(const key of ['arrivalReceived','arrivalSearch','arrivalBroaden','arrivalClear','arrivalWaiting','openOrders','weighMode'])
   assert.ok(timed.med[key]>0&&withLoads[key].samples>0,key);
  const received=withLoads.arrivalReceived.calls;
  assert.ok(received.some(r=>r.name==='receiptTime'&&r.file==='app/arrivals.js'));
  assert.ok(received.some(r=>r.name==='shipmentCard'&&r.items>0));
  assert.ok(withLoads.arrivalSearch.calls.some(r=>r.name==='matchesGroup'&&r.items>500));
  for(const key of ['arrivalSearch','arrivalBroaden']){
   const search=withLoads[key].calls.find(r=>r.name==='orderSearchText'&&r.caller==='matchesGroup');
   assert.ok(search?.calls>500&&search.file==='app/orders.js');
   assert.equal(search.misses,key==='arrivalSearch'?search.calls:0);
   assert.ok(!withLoads[key].calls.some(r=>r.name==='filterText'&&r.caller==='matchesGroup'),
    'a parcel without extra labels should not need to re-normalize the full order text')
  }
  for(const key of ['arrivalReceived','arrivalSearch','arrivalBroaden','arrivalClear','arrivalWaiting']){
   assert.ok(!withLoads[key].calls.some(r=>r.name==='parcels'),key+' regrouped unchanged parcels');
   if(key!=='arrivalSearch'&&key!=='arrivalBroaden')
    assert.ok(!withLoads[key].calls.some(r=>r.name==='matchesGroup'),key+' checked empty filters')
  }
  assert.equal(withLoads.startup.decode.fields.delivery.items,960);
  assert.equal(withLoads.startup.decode.fields.orders.assigned,960);
  assert.ok(!withLoads.startup.decode.fields.membership);
  assert.equal(withLoads.saveWeight.decode.fields.delivery.items,80);
  assert.equal(withLoads.saveWeight.decode.bytes,timed.resources[0].weight.bytes);
  assert.ok(!withLoads.startup.setup.calls.some(row=>row.name==='distributeLoad'),'delivery already supplied by server');
  assert.ok(!withLoads.startup.setup.calls.some(row=>row.name==='renderLoads'));
  assert.equal(withLoads.freight.calls.find(row=>row.name==='countParcels').items,240);
  assert.ok(!withLoads.freight.calls.some(r=>r.name==='loadDate'&&r.caller==='renderLoads'));
  assert.ok(withLoads.freight.calls.some(r=>r.name==='loadDate'&&r.caller==='loadRow'));
  assert.ok(!withLoads.savePrice.calls.some(row=>row.name==='refreshLogistics'),'delivery changed during price edit');
  assert.ok(timed.med.saveWeight>0);
  const weightCalls=withLoads.saveWeight.calls;
  assert.ok(!weightCalls.some(row=>row.name==='renderLoads'),'hidden freight cards rebuilt on a new weight');
  assert.ok(!weightCalls.some(row=>['filterOrders','recalculate','refreshLogistics'].includes(row.name)));
  assert.equal(weightCalls.find(row=>row.name==='distributeLoad').items,80);
  assert.equal(weightCalls.find(row=>row.name==='refreshCards').items,80);
  assert.ok(weightCalls.find(row=>row.name==='balanceFor').items<timed.n);
  assert.ok(timed.resources[0].write.pricesOnly&&timed.resources[0].write.bytes<100);
  assert.equal(timed.resources[0].weight.deliveryLoad,1);
  // Marketplace IDs are longer than Pinduoduo IDs. Check the exact size
  // of the one-load reply with all 80 keys and the revised estimates.
  const delivery=Object.fromEntries(Object.entries(stores.delivery).filter(([id])=>stores.membership[id]===1));
  for(let i=20;i<100;i+=4)delivery[stores.orders[i][1]]=i===20?219:199;
  assert.equal(timed.resources[0].weight.bytes,Buffer.byteLength(JSON.stringify({version:3,deliveryLoad:1,delivery})));
  assert.ok(timed.resources[0].weight.request>timed.resources[0].write.end);
  assert.ok(timed.med.sync>0);
  assert.ok(!timed.resources[0].display.sync,'background request has no page update');
  assert.ok(timed.resources[0].display.saveWeight.twoFramesMs>=timed.med.saveWeight);
  const sync=timed.resources[0].sync;
  assert.ok(sync.bytes>0&&sync.bytes<timed.resources[0].read.bytes);
  assert.ok(sync.server.some(phase=>phase.name==='read_pdd'&&phase.caller==='private_api'));
  for(const name of ['session_account','read_pdd']){
   const {pages}=sync.server.find(p=>p.name===name);
   assert.ok(pages.hits+pages.misses>0&&pages.writes===0&&pages.spills===0)
  }
  assert.ok(sync.server.some(phase=>phase.name==='sync_aliases'&&phase.caller==='read_pdd'));
  assert.ok(sync.server.some(phase=>phase.name==='encode_pdd'&&phase.caller==='respond'));
  assert.equal(sync.items,1200);
  assert.equal(resources.sync,undefined);
  if(process.platform==='linux'){
   const memory=timed.resources[0].serverMemory;
   assert.ok(memory.beforeBytes>0&&memory.afterBytes>0&&memory.samples>=2);
   assert.ok(memory.sampledPeakBytes>=Math.max(memory.beforeBytes,memory.afterBytes));
   assert.ok(memory.intervalMs>0)
  }
  assert.equal(resources.serverMemory,undefined);
  for(const [request,operation] of [['read','read_state'],['write','update_state'],['weight','update_state']]){
   const resource=timed.resources[0][request],phases=resource.server;
   const {worker,backlog,work}=phases.find(p=>p.name==='queue');
   assert.ok(work.startMs>=0&&work.endMs-work.startMs>=phases.find(p=>p.name===operation).ms-.001);
   if(process.platform==='linux')assert.ok(work.cpuMs>=0);
   assert.ok(backlog.requestId>0);
   assert.deepEqual(Object.keys(backlog.active),['writer','reader1','reader2','writer2']);
   assert.equal(backlog.lane,request==='read'?'read':'write');
   assert.ok(backlog.inFlight>=backlog.waiting+backlog.running&&backlog.inputBytes>=0);
   assert.ok(request==='read'?backlog.requestBytes===0:backlog.requestBytes>0);
   assert.match(worker,request==='read'?/^reader[12]$/:/^writer$/);
   assert.equal(phases.find(p=>p.name===operation).connectionMutex,false);
   if(process.platform==='linux'){
    const root=phases.find(p=>p.name===operation);
    const children=phases.filter(p=>p.caller===operation);
    assert.ok(root.selfCpuMs>=0&&root.selfOffCpuMs>=0);
    assert.ok(Math.abs(root.selfCpuMs+children.reduce((sum,c)=>sum+c.cpuMs,0)-root.cpuMs)<.01)
   }
   const json=phases.find(p=>p.name===(request==='read'?'read_state':'parse_input')).jsonAllocations;
   assert.ok(json.calls>0&&json.bytes>0);
   assert.ok(!phases.find(p=>p.name==='queue').jsonAllocations);
   for(const p of phases)assert.equal(p.worker,['prepare_input','reply_queue','evbuffer_add_reference'].includes(p.name)?'network':worker);
   const top=phases.filter(p=>p.file==='src/server.c');
   const operationPhases=request==='read'?[operation,'page_account']:['parse_input',operation,'release_input'];
   assert.deepEqual(top.map(p=>p.name),[...(request==='read'?[]:['prepare_input']),'queue','session_account','workspace',...operationPhases,
    request==='read'?'encode_state':'json_dumps','json_decref',...(request==='read'?['cache_state']:[]),
    'reply_queue','evbuffer_add_reference']);
   assert.deepEqual(phases.filter(p=>p.file==='src/store.c').map(p=>p.name),
    request==='write'?['begin_update','claim_revision','apply_orders','finish']:request==='read'?['read_loads','check_row_tables','prepare_rows','select_rows','fetch_order_rows','validate_order_rows','copy_order_rows','read_rows',
     'select_weights','build_weights','allocate_loads','read_delivery','read_arrivals','read_profiles','read_payments','read_people',
     'select_ledger','copy_ledger','read_credit_links','read_ledger','select_market_details','pack_market_details','copy_market_details',
     'read_market_details','snapshot']:['begin_update','claim_revision','apply_orders','read_loads','select_weights','build_weights',
      'allocate_loads','read_delivery','snapshot','finish']);
   if(request!=='write'){
    assert.equal(phases.find(p=>p.name==='snapshot').caller,operation);
    const weights=phases.filter(p=>['select_weights','build_weights','allocate_loads'].includes(p.name));
    for(const phase of weights)assert.equal(phase.caller,'read_delivery');
    assert.ok(weights[0].pages.hits+weights[0].pages.misses>0);
    assert.ok(weights[0].rows>0&&weights[0].rows===weights[1].rows);
    const loop=weights[1].cursor;
    assert.equal(loop.selection,'select_weights');
    assert.ok(Math.abs(loop.ms-weights[0].ms-weights[1].ms)<.001);
    if(process.platform==='linux'){
     const delivery=phases.find(p=>p.name==='read_delivery');
     assert.ok(loop.cpuMs>=0&&loop.cpuMs<=delivery.cpuMs+.001);
     assert.ok(delivery.selfCpuMs>=0&&delivery.selfOffCpuMs>=0)
    }
    assert.ok(weights.slice(1).every(p=>!p.pages));
    assert.ok(weights.reduce((sum,p)=>sum+p.ms,0)<=phases.find(p=>p.name==='read_delivery').ms+.002)
   }
   const measured=phases.find(p=>p.name===(request==='read'?'read_rows':'apply_orders'));
   assert.ok(measured.startMs>=work.startMs&&measured.startMs+measured.ms<=work.endMs+.001);
   assert.ok(!phases.some(p=>['select_weights','build_weights'].includes(p.name)&&p.startMs!==undefined));
   if(process.platform==='linux'){
    assert.ok(measured.cpuMs>=0&&measured.cpuMs<=measured.ms+1);
    assert.ok(!phases.some(p=>p.name==='queue'&&p.cpuMs!==undefined))
   }
   assert.ok(measured.pages.hits+measured.pages.misses>0);
   assert.ok(phases.every(p=>!p.pages||['hits','misses','writes','spills'].every(k=>Number.isInteger(p.pages[k])&&p.pages[k]>=0)));
   if(request==='read'){
    const account=phases.find(p=>p.name==='page_account');
    assert.equal(account.caller,'private_api');
    assert.ok(account.pages.hits+account.pages.misses>0&&account.jsonAllocations.calls>0);
    const cache=phases.find(p=>p.name==='cache_state');
    assert.equal(cache.caller,'cache_snapshot');
    assert.deepEqual(cache.snapshot,{bytes:resource.bytes,heldBytes:0,limitBytes:8*1024**2,releasedBytes:0});
    const snapshot=phases.find(p=>p.name==='snapshot');
    const select=phases.find(p=>p.name==='select_rows'),copy=phases.find(p=>p.name==='copy_order_rows');
    const prepare=phases.find(p=>p.name==='prepare_rows');
    assert.equal(prepare.caller,'read_rows');
    assert.equal(prepare.sqlite,undefined);
    assert.equal(select.caller,'read_rows');
    assert.ok(select.sqlite.vmSteps>select.sqlite.fullScanSteps&&select.sqlite.fullScanSteps>0);
    assert.equal(copy.sqlite,undefined);
    assert.equal(copy.caller,'read_rows');
    assert.ok(select.pages.hits<=measured.pages.hits&&select.pages.hits+select.pages.misses>0);
    assert.ok(select.pageCache.beforeBytes>0&&select.pageCache.afterBytes>0);
    assert.equal(copy.pageCache,undefined);
    const validate=phases.find(p=>p.name==='validate_order_rows');
    assert.equal(validate.caller,'read_rows');
    assert.equal(validate.jsonAllocations,undefined);
    assert.ok(copy.jsonAllocations.bytes>0);
    const fetchRows=phases.find(p=>p.name==='fetch_order_rows');
    assert.equal(fetchRows.caller,'read_rows');
    assert.ok(prepare.ms+select.ms+fetchRows.ms+validate.ms+copy.ms<=measured.ms+.001);
    assert.ok(snapshot.pages.hits>=measured.pages.hits);
    assert.ok(phases.find(p=>p.name==='read_state').pages.hits>=snapshot.pages.hits);
    assert.equal(snapshot.pages.writes,0)
   }
   const total=top.reduce((sum,p)=>sum+p.ms,0);
   assert.ok(Math.abs(total-phases.reduce((sum,p)=>sum+p.selfMs,0))<0.01,'double-counted server time');
   for(const p of phases){
    assert.ok(p.ms>=0&&p.ms<=resource.firstByte-resource.request+1,p.name);
    assert.ok(p.selfMs>=0&&p.selfMs<=p.ms,p.name);
    const lines=fs.readFileSync(path.join(root,p.file),'utf8').split('\n');
    assert.ok(lines[p.line-1]?.includes(p.name),JSON.stringify(p));
    if(p.name==='prepare_input')assert.equal(p.caller,'receive_request');
    else if(p.name==='cache_state')assert.equal(p.caller,'cache_snapshot');
    else if(p.file==='src/server.c')assert.ok(['run_request','route','private_api','respond','finish_request','send_response'].includes(p.caller),p.caller);
    else assert.ok(phases.some(q=>q.name===p.caller),p.caller)
   }
  }
  console.log('PASS HTTP server phase timing, source attribution and isolation from release builds');
  const start=await bench(browser,root,{n:1200,runs:1,startupOnly:true,http:true,varied:true,serverTiming:true,pageName:'scan',
   cpuDir:temp,unlinked:true});
  assert.ok(start.unlinked);
  assert.equal(start.linked,240);
  const partial=JSON.parse(fs.readFileSync(path.join(start.folder,'summary.json'),'utf8')).startup.setup;
  assert.deepEqual(partial.paymentLinks,{empty:960,single:240,multiple:0,items:240,maxItems:1,review:0,available:960});
  assert.deepEqual(partial.paymentPasses,[],'unlinked debits need no array callbacks');
  const balances=partial.calls.find(row=>row.name==='availableDebit'&&row.caller==='app/freight.js');
  assert.equal(balances.calls,start.n);
  assert.equal(balances.file,'app/freight.js');
  assert.equal(start.pageName,'scan');
  assert.deepEqual(Object.keys(start.med),['startup']);
  assert.deepEqual(Object.keys(start.resources[0].display),['startup']);
  assert.equal(start.resources[0].write,undefined);
  if(process.platform==='linux')assert.ok(start.resources[0].serverMemory.sampledPeakBytes>0);
  assert.ok(start.resources[0].read.bytes>0);
  console.log('PASS startup profiling without any price changes');
  const upload=await require('./profile-upload.cjs').bench(browser,root,{n:123,runs:1,serverTiming:true});
  assert.ok(upload.pdfBytes>123*70);
  for(const name of ['import','replay']){
   const [r]=upload.actions[name].samples;
   assert.equal(r.server.find(p=>p.name==='queue').backlog.lane,'write');
   assert.equal(r.server.find(p=>p.name==='queue').backlog.requestBytes,upload.pdfBytes);
   assert.ok(r.server.every(p=>p.selfMs>=0&&p.selfMs<=p.ms));
   assert.equal(r.links,123);
   assert.equal(r.added,name==='import'?123:0);
   assert.equal(r.stateReads,r.documents);
   assert.equal(r.stateBytes>0,r.stateReads>0);
   assert.equal(r.stateServer.length,r.stateReads);
   for(const phases of r.stateServer){
    const read=phases.find(phase=>phase.name==='read_state');
    assert.match(read.worker,/^reader[12]$/);
    const saved=phases.find(phase=>phase.name==='cache_state');
    assert.ok(saved.snapshot.bytes>0&&saved.snapshot.heldBytes<=saved.snapshot.limitBytes);
    assert.ok(read.pages.hits>0&&read.file==='src/server.c')
   }
   assert.equal(r.totalMs,upload.actions[name].medianMs);
   assert.ok(r.totalMs>=r.requestMs&&r.requestMs>0);
   const {chooser,timeline}=r;
   assert.equal(chooser.button,name==='import'?'pickStatement':'ledgerAdd');
   assert.equal(chooser.manual,name==='import');
   assert.equal(chooser.file,'app/statement.js');
   assert.ok(chooser.ms>=0&&chooser.line>0);
   assert.ok(timeline.noticeMs>=r.requestMs&&r.totalMs>=timeline.noticeMs);
   assert.equal(!!timeline.state,name==='import');
   if(timeline.state){
    const {startMs,firstByteMs,endMs,parsedMs}=timeline.state;
    assert.ok(timeline.navigationMs>0&&timeline.documentEndMs>=timeline.navigationMs);
    assert.ok(startMs>=timeline.navigationMs&&firstByteMs>=startMs&&endMs>=firstByteMs);
    assert.ok(parsedMs>=endMs-0.5&&timeline.noticeMs>=parsedMs)
   }
   const parse=name==='import'?['extract','cny_parse','encode_rows']:['reuse_rows'];
   if(name==='replay')assert.ok(!r.server.some(p=>['extract','pdftotext','cny_parse','encode_rows'].includes(p.name)));
   if(name==='import'&&process.platform==='linux'){
    const child=r.server.find(p=>p.name==='pdftotext');
    assert.equal(child.caller,'extract');
    assert.equal(child.worker,'writer');
    assert.ok(child.process.pid>0&&child.process.peakRssBytes>0);
    assert.ok(child.process.userMs+child.process.systemMs>0);
    assert.equal(child.process.exitCode,0)
   }
   assert.equal(r.server.some(p=>p.name==='bank_import'),name==='import');
   for(const stage of ['statement_digest',...parse,name==='import'?'bank_import':'verify_import','bank_match']){
    const phase=r.server.find(s=>s.name===stage);
    assert.equal(phase.worker,'writer');
    if(process.platform==='linux')assert.ok(phase.cpuMs>=0&&phase.cpuMs<=phase.ms+1);
    assert.ok(phase.ms>=0&&phase.line>0&&phase.caller)
    if(stage==='bank_import')assert.ok(phase.pages.hits>0)
   }
  }
  assert.equal(upload.actions.import.samples[0].stateReads,1);
  assert.equal(upload.actions.replay.samples[0].stateReads,0);
  console.log('PASS full browser PDF import and replay with request and reload timings');
  const incoming=await require('./profile-import.cjs').bench(browser,root,{n:1200,runs:1,serverTiming:true,cpuDir:temp});
  const [batch]=incoming.samples;
  function checkRenderCosts(sample){
   for(const cost of [sample.render,sample.replayRender]){
    assert.ok(cost?.taskMs>0&&cost.scriptMs>=0&&cost.styleMs>=0&&cost.layoutMs>=0);
    assert.ok(cost.layouts>0&&cost.styles>0);
    assert.ok(cost.heapBeforeBytes>0&&cost.heapAfterBytes>0)
   }
  }
  checkRenderCosts(batch);
  assert.equal(batch.transfer,'event');
  assert.equal(batch.replayTransfer,'event');
  assert.equal(batch.isolated,true);
  assert.ok(batch.toggleMs>=0&&batch.restoreMs>=0);
  assert.equal(batch.added,1200);
  assert.equal(batch.unchanged,1200);
  assert.equal(batch.changed,0);
  assert.equal(batch.selectedUpdates,0);
  assert.ok(batch.inputBytes>0&&batch.inputBytes<batch.exportBytes);
  assert.ok(batch.previewMs>=batch.compareMs&&batch.compareMs>=batch.inputMs);
  assert.ok(batch.replayMs>=batch.recheckMs&&batch.recheckMs>=batch.replayInputMs);
  assert.ok(batch.saveMs>=batch.requestMs&&batch.requestMs>0&&batch.prepareMs>=0);
  assert.ok(batch.nextMs>=0&&batch.selectMs>=0&&batch.clearMs>=0);
  assert.equal(batch.server.find(p=>p.name==='queue').backlog.requestBytes,batch.inputBytes);
  assert.ok(batch.server.every(p=>p.selfMs>=0&&p.selfMs<=p.ms));
  assert.ok(batch.server.find(p=>p.name==='queue').backlog.requestId>0);
  assert.ok(batch.stateServer.find(p=>p.name==='queue').work.startMs>=batch.server.find(p=>p.name==='queue').work.endMs);
  assert.ok(batch.stateServer.find(p=>p.name==='queue').backlog.requestId>
            batch.server.find(p=>p.name==='queue').backlog.requestId);
  assert.ok(batch.server.find(p=>p.name==='parse_input').jsonAllocations.bytes>batch.inputBytes);
  assert.ok(batch.server.find(p=>p.name==='parse_input').jsonAllocations.pool.calls>0);
  assert.ok(batch.stateServer.find(p=>p.name==='read_state').jsonAllocations.calls>0);
  assert.equal(batch.server.find(p=>p.name==='insert_group').calls,150);
  assert.equal(batch.server.find(p=>p.name==='insert_details').calls,150);
  assert.match(batch.stateServer.find(p=>p.name==='read_state').worker,/^reader[12]$/);
  const reload=batch.reload;
  assert.ok(reload?.startMs>=0&&reload.stateBytes>0);
  assert.ok(reload.stateStartMs>=0&&reload.stateStartMs<=reload.headersMs&&reload.headersMs<=reload.responseMs);
  assert.ok(reload.consumeMs>=reload.headersMs&&reload.parsedMs>=reload.consumeMs);
  assert.ok(reload.readyMs>=reload.parsedMs&&reload.shownMs>=reload.readyMs);
  assert.ok(Math.abs(batch.saveMs-reload.startMs-reload.shownMs)<0.01);
  assert.ok(incoming.cpu.reload.samples>0);
  assert.ok(incoming.cpu.reload.self.some(p=>p.owner.startsWith('app/')));
  for(const name of ['preview','replay']){
   const steps=incoming.steps?.[name];
   assert.ok(steps?.length,'separate import step timings');
   assert.deepEqual(steps.map(s=>s.name),['JSON.parse','decodePddExport','validPdd','indexOrders','groupParcels','duplicates',
    'comparePdd','groups','showImportGroup']);
   const lines=fs.readFileSync(path.join(root,'app/import.js'),'utf8').split('\n');
   for(const s of steps){
    assert.equal(s.file,'app/import.js');
    assert.ok(lines[s.line-1]?.trim()&&s.ms>=0);
    assert.equal(s.caller,['indexOrders','groupParcels','duplicates','comparePdd'].includes(s.name)?'comparePdd':'previewPdd')
   }
   assert.match(lines[steps[0].line-1],/JSON\.parse/);
   assert.match(lines[steps[3].line-1],/const existing=/);
   assert.match(lines[steps.at(-1).line-1],/showImportGroup/)
  }
  for(const name of ['preview','prepare','replay']){
   assert.ok(incoming.cpu[name].samples>0);
   assert.ok(incoming.cpu[name].self.some(p=>p.owner==='app/import.js'))
  }
  assert.doesNotMatch(JSON.stringify(incoming),/260311-|TRACK[0-9]/);
  const legacy=await require('./profile-import.cjs').bench(browser,root,{n:40,runs:1,transfer:'textarea'});
  assert.equal(legacy.samples[0].transfer,'textarea');
  assert.equal(legacy.samples[0].replayTransfer,'textarea');
  assert.equal(legacy.samples[0].unchanged,40);
  assert.equal(legacy.steps,undefined);
  checkRenderCosts(legacy.samples[0]);
  assert.ok(legacy.samples[0].toggleMs>=0&&legacy.samples[0].restoreMs>=0);
  const {bench:importOrders}=require('./profile-import.cjs');
  await assert.rejects(importOrders(browser,root,{n:80001,runs:1,market:true}),/Invalid sample size/);
  const shops=await importOrders(browser,root,{n:240,changed:127,runs:1,market:true,serverTiming:true});
  const [lines]=shops.samples;
  assert.equal(shops.market,true);
  assert.equal(shops.orders,300);
  assert.equal(lines.added,240);
  assert.equal(lines.changed,127);
  assert.equal(lines.selectedUpdates,64);
  assert.equal(lines.unchanged,113);
  assert.ok(lines.inputBytes>0&&lines.inputBytes<lines.exportBytes);
  assert.equal(lines.server.find(p=>p.name==='expand').calls,240);
  assert.equal(lines.server.find(p=>p.name==='insert_allocation').calls,38);
  const details=lines.stateServer.find(p=>p.name==='read_market_details');
  const selectMarket=lines.stateServer.find(p=>p.name==='select_market_details');
  const packMarket=lines.stateServer.find(p=>p.name==='pack_market_details');
  const copyMarket=lines.stateServer.find(p=>p.name==='copy_market_details');
  assert.equal(selectMarket.caller,details.name);
  assert.equal(packMarket.caller,details.name);
  assert.equal(copyMarket.caller,details.name);
  assert.ok(selectMarket.pages.hits+selectMarket.pages.misses>0);
  assert.ok(copyMarket.jsonAllocations.bytes>0&&copyMarket.ms+packMarket.ms+selectMarket.ms<=details.ms+.002);
  assert.doesNotMatch(JSON.stringify(shops),/(?:tb|a8|dw)-[0-9a-f]{32}|TRACK[0-9]/);
  checkRenderCosts(lines);
  console.log('PASS three marketplaces, physical boxes, reload and changed parcel selections');
  await assert.rejects(importOrders(browser,root,{n:120,changed:121,runs:1}),/Invalid changed count/);
  const edits=await importOrders(browser,root,{n:240,changed:127,runs:1});
  const [results]=edits.samples;
  assert.equal(results.changed,127);
  assert.equal(results.selectedUpdates,84);
  assert.equal(results.unchanged,113);
  checkRenderCosts(results);
  console.log('PASS browser preview, selection, submit, reload and repeat import with CPU attribution')
 }finally{
  await browser.close();
  fs.rmSync(temp,{recursive:true,force:true})
 }
})().catch(err=>{console.error(err);process.exitCode=1});
