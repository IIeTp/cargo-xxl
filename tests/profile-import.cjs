// Feed the same synthetic export through the extension inbox twice. The
// second preview can include carrier corrections after a real save.
const fs=require('node:fs'),path=require('node:path');
const {createHash}=require('node:crypto');
const {sourceFor,summarize,installStartupClock}=require('./profile-app.cjs');
const {serverPhases}=require('./profile-upload.cjs');
const startServer=require('./profile-http.cjs');

function shopIds(n){
 return Array.from({length:n},(_,i)=>{
  const [market,prefix]=[['1688','a8-'],['taobao','tb-'],['dewu','dw-']][i%3];
  const account=i%2?'first':'second',orderId=String(i+1),lineId=String(i+1);
  const digest=createHash('sha256').update([market,account,orderId,lineId].join('/')).digest('hex');
  return {market,account,orderId,lineId,id:prefix+digest.slice(0,32)}
 })
}

function fixture({n,changed,shops}){
 const rows=Array.from({length:n},(_,i)=>({
  id:'260311-'+String(i).padStart(14,'0'),date:'2026-03-11 12:45:00',original:'商品 '+i,sku:'蓝色',
  qty:1,cny:608,paid:true,tracking:(i<changed?'OTHER':'TRACK')+i,carrier:'ZTO',path:'products/'+i+'.jpg',
  stage:i%3?'transit':'signed',goodsId:String(1200000+i),skuId:String(5100000+i)
 }));
 if(shops)rows.forEach((row,i)=>{
  Object.assign(row,shops[i],{path:''});
  if(i%4===3){
   row.qty=3;
   row.parcels=[{tracking:row.tracking,carrier:'ZTO',qty:1},{tracking:row.tracking+'B',carrier:'ZTO',qty:2}]
  }
 });
 window.exportText=JSON.stringify({format:shops?'cargoxxl/market-1':'cargoxxl/pdd-1',rows});
 return new TextEncoder().encode(window.exportText).length
}

// Use the browser clock on both sides of navigation. The client can observe
// the response before the new page has parsed its first state snapshot.
function savedClock(tracing){
 if(!location.hash.startsWith('#orders-'))return;
 if(tracing)console.profile('reload');
 const url=location.origin+'/api/state',read=Response.prototype.json;
 const timing={};
 Response.prototype.json=function(){
  if(this.url!==url)return read.call(this);
  timing.consumeMs=performance.now();
  return read.call(this).then(data=>{
   timing.parsedMs=performance.now();
   return data
  })
 };
 const observer=new MutationObserver(()=>{
  const notice=document.getElementById('notice');
  if(document.querySelector('main')?.inert||!notice?.textContent.startsWith('Добавлено заказов'))return;
  observer.disconnect();
  timing.readyMs=performance.now();
  requestAnimationFrame(()=>requestAnimationFrame(()=>{
   timing.shownMs=performance.now();
   if(tracing)console.profileEnd('reload');
   const state=performance.getEntriesByName(url)[0];
   window.savedClock={origin:performance.timeOrigin,...timing,
    stateStartMs:state.startTime,headersMs:state.responseStart,responseMs:state.responseEnd,stateBytes:state.decodedBodySize}
  }))
 });
 observer.observe(document,{subtree:true,childList:true,attributes:true,attributeFilter:['inert']})
}

// Chromium accumulates these counters over a document. Read them outside
// the timed JS so CDP round trips never contribute to previewMs.
async function counters(cdp){
 const {metrics}=await cdp.send('Performance.getMetrics');
 return Object.fromEntries(metrics.map(({name,value})=>[name,value]))
}
function renderCost(before,after){
 const delta=key=>after[key]-before[key];
 return {taskMs:1000*delta('TaskDuration'),scriptMs:1000*delta('ScriptDuration'),
  styleMs:1000*delta('RecalcStyleDuration'),layoutMs:1000*delta('LayoutDuration'),
  layouts:delta('LayoutCount'),styles:delta('RecalcStyleCount'),
  heapBeforeBytes:before.JSHeapUsedSize,heapAfterBytes:after.JSHeapUsedSize}
}

// The extension and the application see the same DOM but different JS
// globals. Exercise that boundary on each document, including the reload.
async function preview(page,cdp,n,replay,trace,transfer,shops,changed=0){
 const {frameTree}=await cdp.send('Page.getFrameTree');
 const {executionContextId:contextId}=await cdp.send('Page.createIsolatedWorld',{
  frameId:frameTree.frame.id,worldName:'import-profile'
 });
 async function run(fn,arg){
  const {result,exceptionDetails}=await cdp.send('Runtime.evaluate',{
   contextId,expression:'('+fn+')('+JSON.stringify(arg)+')',awaitPromise:true,returnByValue:true
  });
  if(exceptionDetails)throw Error(exceptionDetails.exception?.description||exceptionDetails.text);
  return result.value
 }
 // Generate the fixture before starting the timer and CPU sampling.
 const exportBytes=await run(fixture,{n,changed,shops});
 const isolated=await page.evaluate(()=>!Object.hasOwn(window,'exportText'));
 if(!isolated)throw Error('Export globals visible to the application');
 if(trace)await cdp.send('Profiler.start');
 const before=await counters(cdp);
 const stats=await run(async ({replay,transfer})=>{
  const get=id=>document.getElementById(id);
  const painted=()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(performance.now()))));
  const inbox=get('pddInbox');
  const direct=transfer!=='textarea'&&inbox.dataset.transfer==='event';
  if(transfer==='event'&&!direct)throw Error('String transfer not advertised');
  const start=performance.now();
  if(!direct)inbox.value=window.exportText;
  const message=direct?new CustomEvent('cargo-xxl-import',{detail:window.exportText,cancelable:true}):new Event('input');
  const inputMs=performance.now()-start;
  const accepted=!inbox.dispatchEvent(message);
  const compare=performance.now()-start;
  if((direct&&!accepted)||inbox.value)throw Error('Unconfirmed or uncleared inbox');
  const method=direct?'event':'textarea';
  const shown=await painted()-start;
  const count=Number(get(replay?'pddForce':'pddAdd').textContent.split(' · ')[1]);
  if(!get('pddDialog').open||get('pddCommit').hidden)throw Error('Missing import preview');
  if(replay){
   const changed=Number(get('pddUpdate').textContent.split(' · ')[1]);
   const total=get('pddTotal').textContent;
   const selectedUpdates=total==='Ничего не выбрано'?0:Number(total.match(/^Обновить (\d+)$/)?.[1]);
   if(get('pddSave').disabled!==(selectedUpdates===0))throw Error('Incorrect replay action');
   return {unchanged:count,changed,selectedUpdates,replayTransfer:method,replayInputMs:inputMs,recheckMs:compare,replayMs:shown}
  }
  if(get('pddSave').disabled)throw Error('New purchases not selected');
  return {added:count,transfer:method,inputMs,compareMs:compare,previewMs:shown}
 },{replay,transfer});
 const cost=renderCost(before,await counters(cdp));
 if(replay)stats.replayRender=cost;
 else stats.render=cost;
 if(!replay)Object.assign(stats,await run(async count=>{
  const get=id=>document.getElementById(id);
  function click(element){
   const before=performance.now();
   element.click();
   return performance.now()-before
  }
  const item=get('pddRows').querySelector('input[type="checkbox"]'),all=get('pddAll');
  const total=get('pddTotal').textContent;
  const toggleMs=click(item);
  if(item.checked||all.checked||all.indeterminate!==(count>1)||get('pddTotal').textContent===total)
   throw Error('Incorrect single selection');
  const restoreMs=click(item);
  if(!item.checked||!all.checked||all.indeterminate||get('pddTotal').textContent!==total)
   throw Error('Selection total did not recover');
  const nextMs=get('pddNext').disabled?null:click(get('pddNext'));
  const clearMs=click(all);
  if(!get('pddSave').disabled)throw Error('Selection not empty');
  const selectMs=click(all);
  if(get('pddSave').disabled||!get('pddAll').checked)throw Error('Selection not restored');
  await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
  return {toggleMs,restoreMs,nextMs,clearMs,selectMs}
 },stats.added));
 if(trace)trace(replay?'replay':'preview',(await cdp.send('Profiler.stop')).profile);
 return {...stats,exportBytes,isolated}
}

async function save(page,origin,n,trace){
 const [write,state,clock]=await Promise.all([
  page.waitForResponse(origin+'/api/orders'),page.waitForResponse(origin+'/api/state'),
  page.evaluate(tracing=>{
   if(tracing)console.profile('prepare');
   const start=performance.now();
   document.getElementById('pddSave').click();
   const prepareMs=performance.now()-start;
   if(tracing)console.profileEnd('prepare');
   return {start:performance.timeOrigin+start,prepareMs}
  },!!trace)
 ]);
 if(!write.ok()||!state.ok())throw Error('Order import failed');
 await page.waitForFunction(()=>window.savedClock);
 const {notice,origin:started,...timing}=await page.evaluate(()=>({notice:document.getElementById('notice').textContent,...window.savedClock}));
 if(notice!=='Добавлено заказов · '+n+' · Обновлено заказов · 0')throw Error('Unexpected import count');
 const startMs=started-clock.start;
 const {requestStart,responseEnd}=write.request().timing();
 const inputBytes=Number(await write.request().headerValue('content-length'));
 if(!inputBytes||requestStart<0||responseEnd<requestStart)throw Error('Missing request metrics');
 return {inputBytes,saveMs:startMs+timing.shownMs,prepareMs:clock.prepareMs,requestMs:responseEnd-requestStart,
  reload:{startMs,...timing},
  server:await serverPhases(write),stateServer:await serverPhases(state)}
}

// One extra diagnostic document per preview. Mark entire loops instead
// of intercepting validation or Map operations on individual purchases.
function probeImport(html,lookup){
 const lines=html.split('\n');
 for(const [name,start,caller='previewPdd'] of [
  ['JSON.parse','try{packet=JSON.parse('],['decodePddExport','const dewu=packet?.format'],
  ['validPdd','if(!parsed||!parsed.rows.every('],
  ['indexOrders','const existing=new Map(','comparePdd'],['groupParcels','for(const [line,units]','comparePdd'],
  ['duplicates','for(const row of rows){','comparePdd'],
  ['comparePdd','const items=[];','comparePdd'],['groups','pddItems=items;'],
  ['showImportGroup','showImportGroup(pddStats.groups.']
 ]){
  const i=lines.findIndex((line,i)=>line.trimStart().startsWith(start)&&lookup(i).file==='app/import.js');
  if(i<0)throw Error('Missing import measurement site: '+name);
  const site=JSON.stringify({...lookup(i),name,caller});
  lines[i]=';window.__cargoStartup.section('+site+');'+lines[i];
  if(name==='showImportGroup')lines[i]+=';window.__cargoStartup.section(null)'
 }
 return lines.join('\n')
}

async function bench(browser,root,{n=2000,runs=5,serverTiming=false,cpuDir,transfer='auto',changed=0,market=false}={}){
 const orders=market?n+Math.floor(n/4):n;
 if(!Number.isInteger(n)||n<1||orders>100000||!Number.isInteger(runs)||runs<1)throw Error('Invalid sample size');
 if(!Number.isInteger(changed)||changed<0||changed>n)throw Error('Invalid changed count');
 if(!['auto','event','textarea'].includes(transfer))throw Error('Invalid transfer mode');
 const samples=[],cpu={};
 const shops=market?shopIds(n):undefined;
 // Signed purchases and changes to a split require manual review.
 let selected=0;
 for(let i=0;i<changed;i++)if(i%3&&(!market||i%4!==3))selected++;
 const state=JSON.stringify({loads:{},orders:[],membership:{},ledger:[],bankLinks:{}});
 const html=cpuDir&&fs.readFileSync(path.join(root,'public/index.html'),'utf8');
 const lookup=cpuDir&&sourceFor(html,JSON.parse(fs.readFileSync(path.join(root,'build/page-sources.json'),'utf8')));
 const steps=cpuDir?{}:undefined;
 // Startup probes, sampled CPU stacks and wall times each use a fresh
 // server and page. The latter two always load the unmodified bundle.
 for(let i=cpuDir?-2:-1;i<runs;i++){
  const page=await browser.newPage({locale:'ru-RU',timezoneId:'Europe/Minsk'});
  const errors=[];
  page.on('pageerror',err=>errors.push(err.message));
  let server;
  try{
   server=await startServer(page,root,state,serverTiming);
   const cdp=await page.context().newCDPSession(page);
   await cdp.send('Performance.enable');
   await startServer.stubImages(cdp,errors);
   const diagnostic=i===-2&&probeImport(html,lookup);
   if(diagnostic)await page.addInitScript(installStartupClock);
   const trace=i===-1&&cpuDir&&((name,profile)=>{
    cpu[name]=summarize(profile,lookup,new Map(),server.origin);
    fs.writeFileSync(path.join(cpuDir,'import-'+name+'.cpuprofile'),JSON.stringify(profile))
   });
   await page.addInitScript(savedClock,!!trace);
   if(trace){
    fs.mkdirSync(cpuDir,{recursive:true});
    await cdp.send('Profiler.enable');
    await cdp.send('Profiler.setSamplingInterval',{interval:250});
    cdp.on('Profiler.consoleProfileFinished',({title,profile})=>trace(title,profile))
   }
   async function openInbox(){
    // Drop the route after navigation. A persistent Playwright route
    // also intercepts POSTs and can hide the browser's Content-Length.
    if(diagnostic)await page.route(server.origin+'/',route=>
     route.fulfill({body:diagnostic,contentType:'text/html; charset=utf-8'}),{times:1});
    await page.goto(server.origin+'/#pdd-import-12345678-0000-0000-0000-000000000000');
    await page.waitForSelector('body:has(main:not([inert])) #pddInbox[data-ready=yes]',{state:'attached'})
   }
   await openInbox();
   const first=await preview(page,cdp,n,false,trace,transfer,shops);
   if(i===-2)steps.preview=await page.evaluate(()=>window.__cargoStartup.finish().sections);
   const saved=await save(page,server.origin,orders,trace);
   // A second delivery opens a fresh import document. Changing only the
   // hash on the order list would skip the receiver handshake.
   await page.goto('about:blank');
   await openInbox();
   const second=await preview(page,cdp,n,true,trace,transfer,shops,changed);
   if(i===-2)steps.replay=await page.evaluate(()=>window.__cargoStartup.finish().sections);
   if(errors.length)throw Error(errors.join('\n'));
   if(first.added!==n||second.unchanged!==n-changed||second.changed!==changed||
      second.selectedUpdates!==selected||first.exportBytes!==second.exportBytes)
    throw Error('Preview and stored orders differ');
   if(i>=0)samples.push({...first,...saved,...second})
  }finally{await page.close();await server?.close()}
 }
 return {root,n,orders,market,runs,changed,samples,cpu,steps}
}

module.exports={bench};
if(require.main===module)(async()=>{
 const browser=await require('playwright').chromium.launch();
 try{
  const roots=process.argv.length>2?process.argv.slice(2):[path.resolve(__dirname,'..')];
  for(const root of roots)console.log(JSON.stringify(await bench(browser,root,{
   n:Number(process.env.CARGO_ORDERS||2000),runs:Number(process.env.CARGO_RUNS||5),changed:Number(process.env.CARGO_CHANGED||0),
   serverTiming:process.env.CARGO_SERVER_TIMING==='1',cpuDir:process.env.CARGO_CPU_DIR,transfer:process.env.CARGO_TRANSFER,
   market:process.env.CARGO_MARKETS==='1'
  })))
 }finally{await browser.close()}
})().catch(err=>{console.error(err);process.exitCode=1});
