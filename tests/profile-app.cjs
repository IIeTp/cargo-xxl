// Profile the real single-file UI against deterministic local data.
const fs=require('node:fs'),path=require('node:path');
const {createHash}=require('node:crypto');
const origin='http://127.0.0.1:18770';
const {resourcePhases}=require('./profile-timing.cjs');

function sourceFor(html,map){
 if(createHash('sha256').update(html).digest('hex')!==map.sha256)throw Error('Stale page source map, rebuild with python3 build-page.py');
 function locate(row,file,sections){
  const section=sections?.findLast(s=>s.start<=row);
  if(section&&row<=section.end)return locate(row-section.start,section.file,section.sections);
  return {file,line:row+1-(section?section.end-section.original:0)}
 }
 return row=>locate(row,'app/view.html',map.sections)
}
// Separate diagnostic navigations only. Keep the unmodified HTML for
// all wall-clock, CPU sampling and rendering measurements.
function probeStartup(html,map,{sectionsOnly=false}={}){
 const lookup=sourceFor(html,map);
 const lines=html.split('\n'),begin=lines.findIndex(s=>s.includes('const initialState=await response.json()'));
 if(begin<0)throw Error('Missing initial state boundary');
 const probes=new Set(['refreshLogistics','recalculate','refreshCards','refreshOrderPeople','update','filterOrders',
  'orderCard','orderCaption','assignRow','priceRow','refreshOrderCard','shopPhoto','editInfo','persist','refreshSavedState','status',
  'drawStatementSummary','filterStatement','statementSearch','statementRow','filterChoices','drawChoices','refreshPrices','updateOrderPrices',
  'refreshWeight','refreshProgress','grams','updateOrderTotals','displayOrders','readOrders','bankEntry','paymentDayChanged','attachMarketDetails',
  'overview','receiptTime','shipmentCard','setScanMode','switchPage','buildTrackIndex','initial',
  'activeParcel','parcelState','parcelKey','receiptOf',
  'billable','matchesScope','weightOf','weighed','freight','loadFor',
  'sortProducts','refreshLoadFilter','orderSearchText','filterText',
  'recipientPeriod','measuredSummary','distributeLoad','parcels','countParcels','loadRow','loadDate','displayPayments','matchesGroup',
  'totalsOf','updateOrderSelection','renderPeople','balanceFor','refreshLoads','renderLoads','renderArrivals','refreshStatement','listFilters',
  'valueOfOrder','netCost','totalOf','chargedTotal','matchesBank','availableDebit']);
 const startSection=i=>{
  lines[i]=';window.__cargoStartup.section('+JSON.stringify(lookup(i))+');'+lines[i]
 };
 // Function declarations inside start() are hoisted. Install wrappers
 // before their first calls without changing source line numbers.
 const calls=[];
 let gallery;
 const gridFunctions=new Set(['set','layout','indexRows','reconcile','sumHeights','syncColumns','spacers','paint','clear']);
 if(!sectionsOnly)for(const [i,line] of lines.entries()){
  if(line.startsWith('const ledger=')&&lookup(i).file==='app/statement.js'){
   lines[i]+=';window.__cargoStartup.watchLedger(()=>ledger)'
  }
  // Count callback visits, including early exits from some and every.
  // Keep the native methods in the separate timing and CPU passes.
  if((line.includes('r.items.')||line.includes('others.'))&&lookup(i).file==='app/freight.js'){
   lines[i]=line.replace(/\b(r\.items|others)\.(every|some|reduce|filter)\(/g,(_,list,method)=>
    'window.__cargoStartup.paymentPass('+list+','+JSON.stringify({...lookup(i),method})+',')
  }
  // The browser may synchronously update layout while saving scroll state.
  // Record the calling source line, without collecting the URL or state.
  if(line.includes('history.replaceState(')){
   const site=JSON.stringify({...lookup(i),name:'history.replaceState'});
   lines[i]=line.replace('history.replaceState(','window.__cargoStartup.wrap(history.replaceState.bind(history),'+site+')(')
  }
  const name=/^function (\w+)\(/.exec(line)?.[1];
  // A const binding is only available at its initializer, unlike a
  // hoisted declaration. Keep the initializer on its own source line.
  const arrow=/^const (\w+)=(.+=>.+);$/.exec(line);
  if(arrow&&probes.has(arrow[1])){
   const site=JSON.stringify({...lookup(i),name:arrow[1]});
   lines[i]='const '+arrow[1]+'=window.__cargoStartup.wrap('+arrow[2]+','+site+');'
  }
  // A gallery's closures have the same names for every grid. Install
  // their wrappers inside each factory, before it hands out callbacks.
  if(name==='createGallery'||name==='createGroupedGallery')gallery={scope:name,start:i};
  if(gallery){
   if(line==='}')gallery=null;
   else{
    const box=/\b(?:grid|root|heading|cell\(mounted\.get\(items\[starts\[r\]\]\)\))\.(getBoundingClientRect\(\)|clientWidth|clientHeight)|\bgetComputedStyle\((?:grid|root)\)/g;
    lines[i]=line.replace(box,(expression,property)=>{
     const key=(property||'getComputedStyle').replace('()','');
     const target=expression.match(/^(?:getComputedStyle\()?(\w+)/)[1];
     return 'window.__cargoStartup.read("'+key+'","'+target+'",'+lookup(i).line+',()=>'+expression+')'
    });
    const fn=/^ function (\w+)\(/.exec(line)?.[1];
    if(gridFunctions.has(fn)){
     const location=JSON.stringify({...lookup(i),name:fn,scope:gallery.scope});
     lines[gallery.start]+=fn+'=window.__cargoStartup.wrap('+fn+',{...'+location+',grid:grid.id});'
    }
   }
  }
  if(!probes.has(name))continue;
  // The account and its selected period share a caller and a definition.
  // Bind each direct call once so we can retain both the sum and the
  // calling source lines without taking a stack trace per recipient.
  if(name==='balanceFor'){
   const definition=JSON.stringify({...lookup(i),name});
   for(let j=begin+1;j<lines.length;j++){
    if(j===i||!lines[j].includes('balanceFor('))continue;
    const alias='__balanceAt'+j;
    calls.push('const '+alias+'=window.__cargoStartup.wrap(balanceFor,'+definition+','+JSON.stringify(lookup(j))+');');
    lines[j]=lines[j].replaceAll('balanceFor(',alias+'(')
   }
  }
  calls.push(name+'=window.__cargoStartup.wrap('+name+','+JSON.stringify({...lookup(i),name})+');')
 }
 // Attribute work that can overlap the first request. The two awaits
 // include time suspended and are not estimates of main-thread CPU time.
 for(const [name,needle,caller='start'] of [
  ['request','stateRequest=fetch(','document'],['font','document.fonts?.load(','document'],
  ['channel','const loginChannel='],['locale','const gramFormat='],['wasm','const cargoCore ='],
  ['headers','const response=await stateRequest'],['body','const initialState=await response.json()']
 ]){
  const i=lines.findIndex(line=>line.trimStart().startsWith(needle));
  if(i<0)continue; // Earlier builds may start the state request later.
  const site=JSON.stringify({...lookup(i),name,caller});
  lines[i]=';window.__cargoStartup.early('+site+');'+lines[i]+';window.__cargoStartup.endEarly()'
 }
 lines[begin]+=';'+calls.join('');
 startSection(begin+1);
 const read=lines.findIndex(line=>line.startsWith('const orders=readOrders('));
 if(read>begin+1)startSection(read);
 const sections=map.sections.filter(s=>s.start>begin&&s.file.endsWith('.js'));
 // These indexes are built by top-level statements between declarations.
 // Mark the boundaries so the time is attributed to the actual loops.
 const boundaries={
  'app/orders.js':/^(?:for\(const o of orders\)|if\(initialState\.marketDetails\)|const (?:noCredits|shopFilter|chinaFilter)=)/,
  'app/scan.js':/^(?:for\(const o of orders\)|const matches=)/,
  'app/arrivals.js':/^(?:let arrivals|const receiptOf)=/,
  'app/parcels.js':/^(?:let parcelStatuses|const parcelKey)=/,
  'app/statement.js':/^(?:for\(const r of ledger\)|if\(ledger\.length\)|if\(typeof location)/,
  'app/freight.js':/^(?:for\(|const transactions=|refreshLoadFilter\(|refreshLogistics\()/
 };
 for(const section of sections){
  startSection(section.start);
  const pattern=boundaries[section.file];
  if(pattern)for(let i=section.start+1;i<=section.end;i++){
   if(pattern.test(lines[i]))startSection(i)
  }
  // Time entire loops. Keep lookups and individual rows free of marks.
  const loops=section.file==='app/people.js'?[
   [' for(const name of [...recipientNames]','recipientNames','renderPeople'],
   [' for(const a of users){','users','renderPeople']
  ]:section.file==='app/freight.js'?[
   [' for(const o of actual){','actual','recalculate','actual'],
   [' for(const [id,group] of byLoad){','byLoad','recalculate','byLoad']
  ]:section.file==='app/orders.js'?[
   ['   for(const o of actual)actualById.set','actualById','attachMarketDetails','actual'],
   [' for(const row of lines){','lines','attachMarketDetails','lines'],
   [' for(const o of filtered){','filtered','update','filtered']
  ]:[];
  for(const [prefix,name,caller,collection] of loops){
   const i=lines.findIndex((line,j)=>j>=section.start&&j<section.end&&line.startsWith(prefix));
   if(i<0)continue;
   const end=lines[i].endsWith('{')?lines.indexOf(' }',i+1):i;
   if(end<0||end>section.end)throw Error('Missing end of '+name+' loop');
   const site=JSON.stringify({...lookup(i),name,caller});
   const data=collection?'{...'+site+',items:'+collection+'.length??'+collection+'.size}':site;
   lines[i]='window.__cargoStartup.step('+data+');'+lines[i];
   lines[end]+='window.__cargoStartup.endStep()'
  }
  // One initial refresh touches multiple screens. Mark the individual
  // calls, including those on the same line, without probing each order.
  const callers=section.file==='app/freight.js'?['refreshLogistics']:section.file==='app/orders.js'?['update','displayOrders']:[];
  for(const caller of callers){
   const first=lines.findIndex((line,i)=>i>=section.start&&i<=section.end&&line.startsWith('function '+caller+'('));
   if(first>=0)for(let i=first+1;i<section.end&&lines[i]!=='}';i++){
    // Keep declarations in the same scope. Restrict matches to whole
    // statements at the top level, never the loop body for each order.
    lines[i]=lines[i].replace(/(^ |;)((?:const \w+=(?:\w+=)?)?([\w.]+)\([\w,]*\))(?=;|$)/g,(call,prefix,statement,name)=>{
     const site=JSON.stringify({...lookup(i),name,caller});
     return prefix+'window.__cargoStartup.step('+site+');'+statement+';window.__cargoStartup.endStep()'
    })
   }
  }
 }
 if(sections.length)startSection(sections.at(-1).end+1);
 return lines.join('\n')
}

function installStartupClock(traceThread=false){
 const early=[],sections=[],calls=new Map(),steps=[];
 const paymentPasses=[];
 let boundary=0;
 function mark(){
  performance.mark('cargo:boundary:'+boundary);
  return boundary++
 }
 let current,active,readLedger;
 function section(location){
  const time=performance.now();
  const edge=traceThread?mark():null;
  if(current){
   const {begin,...site}=current;
   if(traceThread)site.endMark=edge;
   sections.push({...site,ms:time-begin})
  }
  current=location&&{...location,begin:time}
  if(current&&traceThread)current.beginMark=edge
 }
 function record(row,size,elapsed,self){
  if(size!==null){
   row.items=(row.items||0)+size;
   row.maxItems=Math.max(row.maxItems||0,size)
  }
  row.calls++;
  row.ms+=elapsed;
  row.selfMs+=self
 }
 function wrap(fn,location,site){
  const suffix='>'+location.file+':'+location.line+'#'+(location.grid||'');
  return function(...args){
   if(!current)return fn.apply(this,args);
   const parent=active,caller=parent?.name||current.file;
   const key=caller+suffix;
   if(!calls.has(key))calls.set(key,{...location,caller,calls:0,ms:0,selfMs:0});
   const row=calls.get(key),frame=active={name:location.name,children:0,row};
   // Only the length of the input collection is needed, never its contents.
   const items=args[location.name==='balanceFor'||location.name==='distributeLoad'?1:0];
   const size=location.name==='reconcile'?args[1]-args[0]:Array.isArray(items)?items.length:null;
   if(location.name==='orderSearchText')row.misses=(row.misses||0)+Number(items.searchText==null);
   if(location.name==='parcelState')row.misses=(row.misses||0)+Number(items.parcelStatus==null);
   const begin=performance.now();
   try{return fn.apply(this,args)}
   finally{
    const elapsed=performance.now()-begin,self=Math.max(0,elapsed-frame.children);
    record(row,size,elapsed,self);
    if(site){
     const sites=row.sites??=[];
     let entry=sites.find(s=>s.file===site.file&&s.line===site.line);
     if(!entry){entry={...site,calls:0,ms:0,selfMs:0};sites.push(entry)}
     record(entry,size,elapsed,self)
    }
    if(parent)parent.children+=elapsed;
    active=parent
   }
  }
 }
 // Geometry reads can force style and layout. Keep their wall time
 // inside the enclosing function's self time and identify each site.
 function read(property,target,line,access){
  if(!active?.row.grid)return access();
  const reads=active.row.reads??=[];
  let site=reads.find(s=>s.line===line&&s.property===property&&s.target===target);
  if(!site){site={line,property,target,calls:0,ms:0};reads.push(site)}
  const start=performance.now(),value=access();
  site.ms+=performance.now()-start;
  site.calls++;
  return value
 }
 function collect(){
  section(null);
  const rows=[...calls.values()].sort((a,b)=>b.ms-a.ms);
  calls.clear();
  return rows
 }
 const actions={};
 window.__cargoStartup={section,wrap,read,actions,
 columns(table,rows,compact,encoder){
  // Keep the names in sync with read-rows.sql and read-ledger.sql.
  // Count serialized cells after the run. Only aggregates leave the page.
  let names;
  if(table==='orders'){
   names=['ordered_at','id','title','variant','original','sku','qty','cny','carrier','tracking','image_path'];
   if(compact)names.push('who','grams','cost','currency','payment','kind','share','stage','goods_id','sku_id',
    'refresh','title_ru','variant_ru','load_id')
  }else if(table==='ledger'&&compact){
   names=['id','day','posted','source','amount','byn','fee','retail','payment','base_cny']
  }else return;
  return names.map((name,index)=>{
   let items=0,nulls=0,bytes=0,strings=0,repeatedBytes=0;
   const seen=new Map();
   for(const row of rows){
    if(!Array.isArray(row)||index>=row.length)continue;
    items++;
    const value=row[index];
    if(typeof value==='string'){
     strings++;
     let length=seen.get(value);
     if(length===undefined){
      length=encoder.encode(JSON.stringify(value)).length;
      seen.set(value,length)
     }else repeatedBytes+=length;
     bytes+=length
    }else{
     if(value===null)nulls++;
     bytes+=JSON.stringify(value).length
    }
   }
   return {name,index,items,nulls,bytes,strings,distinct:seen.size,repeatedBytes}
  })
 },
 watchLedger(read){readLedger=read},
 paymentPass(items,site,callback,...args){
  let pass=paymentPasses.find(p=>p.line===site.line&&p.method===site.method);
  if(!pass){pass={...site,calls:0,empty:0,single:0,items:0,visited:0};paymentPasses.push(pass)}
  pass.calls++;
  pass.empty+=Number(!items.length);
  pass.single+=Number(items.length===1);
  pass.items+=items.length;
  return items[site.method](function(...values){
   pass.visited++;
   return callback.apply(this,values)
  },...args)
 },
 step(site){
  if(!current?.line)return;
  const parent=steps.at(-1)||current,step={...site,start:performance.now()};
  if(traceThread)step.beginMark=mark();
  (parent.steps??=[]).push(step);
  steps.push(step)
 },
 endStep(){
  if(!current?.line)return;
  const step=steps.pop();
  if(traceThread)step.endMark=mark();
  step.ms=performance.now()-step.start;
  step.selfMs=Math.max(0,step.ms-(step.steps?.reduce((sum,s)=>sum+s.ms,0)||0));
  delete step.start
 },
 early(site){early.push({...site,startMs:performance.now()})},
 endEarly(){const item=early.at(-1);item.ms=performance.now()-item.startMs},
 mark(name,part){
  if(part==='start')section({file:name});
  else actions[name]=collect()
 },finish(){
  const first=collect();
  // Count group sizes after closing the final timed section. Keep no
  // statement, tracking numbers or transaction identifiers in the report.
  let paymentLinks;
  if(readLedger){
   paymentLinks={empty:0,single:0,multiple:0,items:0,maxItems:0,review:0,available:0};
   for(const r of readLedger()){
    const n=r.items.length;
    paymentLinks[n===0?'empty':n===1?'single':'multiple']++;
    paymentLinks.items+=n;
    paymentLinks.maxItems=Math.max(paymentLinks.maxItems,n);
    if(r.needsReview)paymentLinks.review++
    if(r.available>0)paymentLinks.available++
   }
   readLedger=null
  }
  const count=selector=>document.querySelectorAll('#rows '+selector).length;
  const orders={cards:count('.card'),nodes:count('*'),editors:count('.price-edit')};
  return {early,sections:sections.slice(),calls:first,orders,paymentLinks,paymentPasses}
 }}
}

function frameSource(f,lookup,urls,base){
 const url=urls.get(f.scriptId);
 let loc;
 if(url?.startsWith(base+'/')&&f.lineNumber>=0)loc=lookup(f.lineNumber);
 else if(+f.scriptId)loc={file:url||'harness',line:f.lineNumber+1};
 const name=(f.functionName||'(anonymous)')+(loc?' @ '+loc.file+':'+loc.line:'');
 return {name,owner:loc?.file}
}

// Each sampling node reports only its own estimated live bytes. Attribute
// native allocations to the nearest script frame on that call path.
function heapSummary(head,lookup,base=origin,samples=[],cuts=[]){
 const urls=new Map(),owners={},rows=new Map(),nodes=new Map();
 let sampledBytes=0;
 function scripts({callFrame:f,children}){
  if(f.url)urls.set(f.scriptId,f.url);
  for(const node of children)scripts(node)
 }
 function visit({id,callFrame,selfSize,children},parent){
  const frame=frameSource(callFrame,lookup,urls,base);
  if(selfSize){
   const owner=frame.owner||parent?.owner||'runtime',caller=parent?.name||null;
   const key=JSON.stringify([owner,frame.name,caller]);
   if(!rows.has(key))rows.set(key,{owner,name:frame.name,caller,bytes:0});
   rows.get(key).bytes+=selfSize;
   nodes.set(id,rows.get(key));
   owners[owner]=(owners[owner]||0)+selfSize;
   sampledBytes+=selfSize
  }
  for(const node of children)visit(node,frame.owner?frame:parent)
 }
 scripts(head);
 visit(head);
 const result={sampledBytes,owners,sites:[...rows.values()].sort((a,b)=>b.bytes-a.bytes)};
 // Match only the samples surviving GC. V8 rounds individual sample
 // sizes and node selfSize separately, so retain both estimates.
 if(cuts.length===2){
  result.phases={};
  for(const {nodeId,ordinal,size} of samples){
   const phase=!Number.isSafeInteger(ordinal)?'unknown':cuts[0].has(ordinal)?'beforeRead':
    cuts[1].has(ordinal)?'readingState':'afterRead';
   const row=nodes.get(nodeId);
   for(const totals of [result.phases,row.phases??={}]){
    const bucket=totals[phase]??={samples:0,bytes:0};
    bucket.samples++;bucket.bytes+=size
   }
  }
 }
 return result
}

function summarize(profile,lookup,urls=new Map(),base=origin){
 const parents=new Map(),frames=new Map(),owners={},inclusive={},rows=new Map();
 // Chromium sometimes only supplies scriptId for inlined frames.
 for(const {callFrame:f} of profile.nodes)if(f.url)urls.set(f.scriptId,f.url);
 for(const {id,callFrame:f,children=[]} of profile.nodes){
  for(const child of children)parents.set(child,id);
  frames.set(id,frameSource(f,lookup,urls,base))
 }
 const counts=new Map(),lines=new Map();
 for(const id of profile.samples)counts.set(id,(counts.get(id)||0)+1);
 for(const {id,callFrame,positionTicks=[]} of profile.nodes){
  let left=counts.get(id)||0;
  if(!left)continue;
  const frame=frames.get(id);
  let parent=parents.get(id);
  while(parent&&!frames.get(parent).owner)parent=parents.get(parent);
  const caller=frames.get(parent)?.name||null;
  const ancestors=new Set();
  for(let p=parent;p;p=parents.get(p)){
   const file=frames.get(p).owner;
   if(file)ancestors.add(file)
  }
  for(const file of ancestors)inclusive[file]=(inclusive[file]||0)+left;
  function add(owner,n){
   const key=JSON.stringify([owner,frame.name,caller]);
   owners[owner]=(owners[owner]||0)+n;
   if(!ancestors.has(owner))inclusive[owner]=(inclusive[owner]||0)+n;
   if(!rows.has(key))rows.set(key,{owner,name:frame.name,caller,samples:0});
   rows.get(key).samples+=n
  }
  // An enclosing function such as start() can span several bundled files.
  // Prefer one-based execution lines where V8 reports them.
  if(urls.get(callFrame.scriptId)?.startsWith(base+'/')){
   for(const {line,ticks} of positionTicks){
    if(line<1||!left)continue;
    const loc=lookup(line-1),n=Math.min(left,ticks);
    add(loc.file,n);left-=n;
    if(!lines.has(line))lines.set(line,{...loc,samples:0});
    lines.get(line).samples+=n
   }
  }
  if(left)add(frame.owner||frames.get(parent)?.owner||'runtime',left)
 }
 const rank=map=>[...map.values()].sort((a,b)=>b.samples-a.samples);
 return {samples:profile.samples.length,owners,inclusive,self:rank(rows),lines:rank(lines)}
}

// Chrome reports wall and thread clocks in microseconds. If a browser
// omits thread clocks or the renderer changed, keep the wall timing only.
function threadTime(start,end){
 if(!start||!end||start.pid!==end.pid||start.tid!==end.tid)return;
 const wall=end.ts-start.ts,cpu=end.tts-start.tts;
 if(!Number.isFinite(wall)||!Number.isFinite(cpu)||wall<0||cpu<0)return;
 return {wallMs:wall/1000,cpuMs:cpu/1000,offCpuMs:Math.max(0,wall-cpu)/1000}
}
function threadSections(sections,events){
 const marks=new Map();
 for(const event of events){
  const match=/^cargo:boundary:(\d+)$/.exec(event.name);
  if(match)marks.set(Number(match[1]),event)
 }
 function add(row){
  const time=threadTime(marks.get(row.beginMark),marks.get(row.endMark));
  delete row.beginMark;delete row.endMark;
  if(time)row.thread=time;
  if(row.steps)row.steps.forEach(add)
 }
 sections.forEach(add)
}
// Complete trace events can arrive out of order. Subtract immediate
// children only, while their durations are still in microseconds.
function renderingRows(events,start,end,lookup,base){
 const active=[],rows=[];
 events.sort((a,b)=>a.ts-b.ts||b.dur-a.dur);
 for(const e of events){
  const until=Math.min(e.ts+e.dur,end.ts),duration=until-e.ts;
  while(active.length&&active.at(-1).until<=e.ts)active.pop();
  const data=e.args?.beginData||e.args?.data;
  const stack=(data?.stackTrace||[]).map(f=>{
   const loc=f.url?.startsWith(base+'/')?lookup(f.lineNumber-1):{file:'harness',line:f.lineNumber};
   return (f.functionName||'(anonymous)')+' @ '+loc.file+':'+loc.line
  });
  const row={id:rows.length,name:e.name,startMs:(e.ts-start.ts)/1000,ms:duration/1000,selfMs:duration,stack};
  if(duration===e.dur&&Number.isFinite(e.tdur)&&e.tdur>=0){
   row.cpuMs=e.tdur/1000;
   row.selfCpuMs=e.tdur
  }
  if(data?.url?.split(/[?#]/,1)[0]===base+'/'){
   // Parser offsets are zero-based. Script and stack lines are one-based.
   const parser=e.name==='ParseHTML';
   const line=parser?data.startLine:data.lineNumber-1;
   if(Number.isInteger(line)&&line>=0)row.source=lookup(line);
   const last=e.args.endData?.endLine;
   if(parser&&Number.isInteger(last)&&last>=line)row.endSource=lookup(last)
  }
  for(const key of ['dirtyObjects','totalObjects'])if(Number.isFinite(data?.[key]))row[key]=data[key];
  const parent=active.at(-1);
  if(parent&&until<=parent.until){
   row.parent=parent.row.id;
   parent.row.selfMs-=duration;
   if(row.cpuMs===undefined)delete parent.row.selfCpuMs;
   else if(parent.row.selfCpuMs!==undefined)parent.row.selfCpuMs-=e.tdur
  }
  active.push({until,row});
  rows.push(row)
 }
 for(const row of rows){
  row.selfMs=Math.max(0,row.selfMs)/1000;
  if(row.selfCpuMs!==undefined)row.selfCpuMs=Math.max(0,row.selfCpuMs)/1000
 }
 return rows.sort((a,b)=>b.ms-a.ms)
}
function rendering(events,lookup,base=origin,threads={}){
 const result={},begin=new Map();
 const kinds=new Set(['Layout','UpdateLayoutTree','PrePaint','Paint','ParseHTML','EvaluateScript','FunctionCall','v8.compile','FireIdleCallback']);
 for(const event of events){
  const marker=/^cargo:(\w+):(start|end)$/.exec(event.name);
  if(!marker)continue;
  const [,key,part]=marker;
  if(part==='start'){begin.set(key,event);continue}
  const start=begin.get(key);
  if(!start)throw Error('Missing start of '+key);
  const time=threadTime(start,event);
  if(time)threads[key]=time;
  const measured=events.filter(e=>e.pid===start.pid&&e.tid===start.tid&&e.ts>=start.ts&&e.ts<event.ts&&kinds.has(e.name)&&e.dur>0);
  result[key]=renderingRows(measured,start,event,lookup,base)
 }
 return result
}
function startClock(trace){
 const read=Response.prototype.json;
 let action;
 // Track the lifetime of the response containers without retaining them.
 const references=new Map();
 if(trace==='heap')window.liveState=()=>[...references.keys()].filter(key=>references.get(key).deref()!==undefined);
 async function readHeap(response){
  await window.__cargoHeapCheckpoint();
  const data=await read.call(response);
  await window.__cargoHeapCheckpoint();
  return data
 }
 // Only in the diagnostic navigation, split the response into text and
 // JSON parsing. Keep the original text until after all UI interactions
 // so estimates for individual fields cannot affect the call timings.
 const bodies={};
 async function decode(response,start){
  const body=await response.text(),ready=performance.now();
  const data=JSON.parse(body),end=performance.now();
  bodies[action]={body,textMs:ready-start,parseMs:end-ready};
  return data
 }
 if(trace==='setup')window.stateProfile=()=>{
  const encoder=new TextEncoder(),result={};
  for(const [key,{body,textMs,parseMs}] of Object.entries(bodies)){
   const fields={};
   const state=JSON.parse(body);
   for(const [name,value] of Object.entries(state)){
    const text=JSON.stringify(value),times=[];
    for(let i=0;i<5;i++){
     const begin=performance.now();
     JSON.parse(text);
     times.push(performance.now()-begin)
    }
    const items=Array.isArray(value)?value.length:value&&typeof value==='object'?Object.keys(value).length:undefined;
    fields[name]={items,bytes:encoder.encode(text).length,parseMs:times.sort((a,b)=>a-b)[2]}
    if(Array.isArray(value)){
     const columns=window.__cargoStartup.columns(name,value,state.rowFormat===1,encoder);
     if(columns)fields[name].columns=columns
    }
    if(name==='orders'&&state.rowFormat===1)fields[name].assigned=value.filter(row=>row[24]!=null).length
    if(name==='marketDetails'&&Array.isArray(value))fields[name].boxes=value.reduce((sum,row)=>sum+row[5].length,0)
   }
   result[key]={bytes:encoder.encode(body).length,textMs,parseMs,fields}
  }
  return result
 };
 Response.prototype.json=function(){
  if(this.url!==location.origin+'/api/state')return read.call(this);
  const start=performance.now();
  const pending=trace==='setup'?decode(this,start):trace==='heap'?readHeap(this):read.call(this);
  return pending.then(data=>{
   if(trace==='heap'&&data.orders){
    references.set('state',new WeakRef(data));
    for(const [key,value] of Object.entries(data))if(value&&typeof value==='object')references.set(key,new WeakRef(value))
   }
   if(data.orders){window.stateConsumeAt=start;window.stateParsedAt=performance.now()}
   else window.lastStateReply=data;
   return data
  })
 };
 window.markAction=(key,part)=>{
  if(trace==='setup'&&part==='start')action=key;
  if(trace==='setup'&&key!=='startup')window.__cargoStartup.mark(key,part);
  if(trace==='timeline')performance.mark('cargo:'+key+':'+part);
  if(trace==='cpu')console[part==='start'?'profile':'profileEnd'](key)
 };
 // Resize observers and painting can run after a synchronous layout read.
 // Keep that work separate from the measured interaction and from CPU runs.
 if(!trace||trace==='timeline')window.nextFrames=async key=>{
  if(trace)window.markAction(key+'Frames','start');
  await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve())));
  if(trace)window.markAction(key+'Frames','end');
  return performance.now()
 };
 // The app releases <main> only after parsing state and preparing the UI.
 window.markAction('startup','start');
 const ready=new MutationObserver(()=>{
  const main=document.querySelector('main');
  if(!main||main.hasAttribute('inert'))return;
  ready.disconnect();
  if(trace==='setup'||trace==='sections')window.startupBreakdown=window.__cargoStartup.finish();
  window.startupHandlerMs=performance.now();
  main.offsetHeight;
  window.startupMs=performance.now();
  window.markAction('startup','end');
  if(window.nextFrames)window.startupFrames=window.nextFrames('startup')
 });
 ready.observe(document,{subtree:true,attributes:true,attributeFilter:['inert']})
}
async function actions({n,active,trace,focusMs,startupOnly,sync,ledgerTyping,weigh,pageName,taobao,linked,linkEvery}){
 const display={};
 if(window.startupFrames)display.startup={handlerMs:window.startupHandlerMs,twoFramesMs:await window.startupFrames};
 const get=id=>document.getElementById(id);
 const times={startup:window.startupMs},target='Товар '+String(n-1).padStart(4,'0');
 function result(){
  const [read,write,weight]=performance.getEntriesByName(location.origin+'/api/state');
  function timing(e){
   const server=e.serverTiming.map(({name,duration,description})=>({name,duration,description}));
   return {start:e.startTime,request:e.requestStart,firstByte:e.responseStart,end:e.responseEnd,
    beforeRequestMs:e.requestStart-e.startTime,waitMs:e.responseStart-e.requestStart,downloadMs:e.responseEnd-e.responseStart,
    protocol:e.nextHopProtocol,encodedBytes:e.encodedBodySize,transferBytes:e.transferSize,bytes:e.decodedBodySize,server}
  }
  const resources={html:timing(performance.getEntriesByType('navigation')[0]),read:timing(read),
   consume:window.stateConsumeAt,parsed:window.stateParsedAt,display};
  // Partition elapsed navigation time. Parsing the HTML and downloading
  // the snapshot overlap, so never add the document interval again.
  resources.startup={
   beforeRequestMs:read.startTime,headersMs:read.responseStart-read.startTime,
   downloadMs:read.responseEnd-read.responseStart,
   unconsumedMs:Math.max(0,resources.consume-read.responseEnd),
   bodyFinishMs:resources.parsed-Math.max(resources.consume,read.responseEnd),
   applicationMs:window.startupHandlerMs-resources.parsed,
   layoutMs:times.startup-window.startupHandlerMs
  };
  if(write)resources.write=timing(write);
  if(weight)resources.weight=timing(weight);
  if(times.sync!==undefined)resources.sync={...timing(performance.getEntriesByName(location.origin+'/api/pdd')[0]),items:n};
  return {times,stateReady:read.responseEnd,resources}
 }
 const settle=()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve())));
 async function finishDisplay(key,start){
  const handlerMs=performance.now()-start;
  document.body.offsetHeight;
  times[key]=performance.now()-start;
  if(trace)window.markAction(key,'end');
  if(window.nextFrames)display[key]={handlerMs,twoFramesMs:await window.nextFrames(key)-start};
  else await settle()
 }
 let focused=false;
 async function focus(key,id){
  if(!focusMs)return;
  if(trace)window.markAction(key,'start');
  get(id).focus();
  await new Promise(resolve=>setTimeout(resolve,focusMs));
  if(trace)window.markAction(key,'end');
  if(document.activeElement!==get(id))throw Error('Focus lost: '+id);
  focused=true
 }
 async function measure(name,id,selector,text='',input){
  // Avoid unmeasured idle callbacks between focusing a field and typing.
  if(!focused)await settle();
  focused=false;
  const element=typeof id==='string'?get(id):id;
  if(!element.getClientRects().length||element.disabled)throw Error('Control unavailable: '+id);
  if(trace)window.markAction(name,'start');
  const start=performance.now();
  if(input===undefined)element.click();
  else{
   element.value=input;
   element.dispatchEvent(new Event('input',{bubbles:true}))
  }
  // Include synchronous layout, exclude animation frame waits and test assertions.
  await finishDisplay(name,start);
  const found=document.querySelector(selector);
  if(!found?.getClientRects().length||!found.textContent.includes(text))throw Error('Unexpected '+name+' result for '+selector)
 }
 const section=pageName==='arrivals'?'scan':pageName==='statement'?'bank':pageName;
 if(get(section+'Page')?.hidden!==false||pageName==='arrivals'&&get('flowPanel').hidden)
  throw Error('Wrong initial page: '+pageName);
 if(!get('orderCount')?.textContent.endsWith('· '+active+' из '+n))throw Error('Initial dataset not loaded');
 if(taobao&&get('shopFilter').options.length!==5)throw Error('Incomplete marketplace list');
 if(startupOnly)return result();
 if(pageName==='arrivals'){
  const card='#arrivalList .arrival-card';
  await measure('arrivalReceived','showReceived',card,'Прибыла');
  await measure('arrivalSearch','arrivalSearch',card,'Товар 0020','Товар 0020');
  await measure('arrivalBroaden','arrivalSearch',card,'Товар 002','Товар 002');
  await measure('arrivalClear','arrivalSearch',card,'Прибыла','');
  await measure('arrivalWaiting','showWaiting',card)
 }
 if(pageName!=='orders')await measure('openOrders','goOrders','#rows .card');
 if(active!==n){
  const all='#orderOptions [data-value="all"]';
  await measure('orderFilters','loadFilterButton',all,'Все покупки');
  await measure('orderHistory',document.querySelector(all),'#orderCount','· '+n+' из '+n)
 }
 await measure('orderSearch','orderSearch','#rows .card',target,target);
 await measure('orderClear','orderSearch','#orderCount','· '+n+' из '+n,'');
 const transit=Number(get('onTheWay').querySelector('span').textContent);
 await measure('ordersTransit','onTheWay','#orderCount','· '+transit+' из '+n);
 await measure('ordersAll','allOrders','#orderCount','· '+n+' из '+n);
 if(taobao){
  await measure('marketSearch','orderSearch','#orderCount','· '+taobao+' из '+n,'Taobao');
  await measure('marketClear','orderSearch','#orderCount','· '+n+' из '+n,'')
 }
 await measure('people','goPeople','#accountRows','Тест');
 if(trace==='setup'){
  const rows=get('accountRows'),names=[...rows.querySelectorAll('.account-edit')];
  window.peopleDom={nodes:rows.querySelectorAll('*').length,rows:names.length,
   rendered:names.filter(el=>el.checkVisibility({contentVisibilityAuto:true})).length}
 }
 const peopleCount=get('peopleCount').textContent,total=get('accountTotal').textContent;
 await measure('peopleSearch','peopleSearch','#accountRows .account-edit','Тест','Тест');
 if(get('peopleCount').textContent!=='1')throw Error('Recipient search did not narrow the list');
 await measure('peopleClear','peopleSearch','#accountRows','Тест','');
 if(get('peopleCount').textContent!==peopleCount||get('accountTotal').textContent!==total)
  throw Error('Clearing recipient search did not restore the balances');
 await measure('freight','goFreight','#currentList .load-row');
 await measure('statement','goBank','#statementRows .ledger-item');
 const linkedTitle=i=>'Товар '+String(i-i%linkEvery).padStart(4,'0');
 const last=linkedTitle(n-1);
 async function typePrefix(){
  await measure('ledgerPrefix','ledgerSearch','#ledgerStatus','Списаний · '+linked,'Т');
  await measure('ledgerWord','ledgerSearch','#ledgerStatus','Списаний · '+linked,'Товар')
 }
 await focus('ledgerFocus','ledgerSearch');
 if(ledgerTyping)await typePrefix();
 await measure('ledgerSearch','ledgerSearch','#statementRows .ledger-item',last,last);
 await measure('ledgerClear','ledgerSearch','#ledgerStatus','Списаний · '+linked,'');
 if(!ledgerTyping)await typePrefix();
 await measure('manual','showManual','#picks .choice');
 await focus('manualFocus','pickSearch');
 await measure('manualSearch','pickSearch','#picks .choice',target,target);
 await measure('manualClear','pickSearch','#picks .choice','','');
 await measure('statementReturn','returnStatement','#statementRows .ledger-item');
 const other=linkedTitle(Math.floor(n/2));
 await measure('ledgerAgain','ledgerSearch','#statementRows .ledger-item',other,other);
 await measure('ledgerAmount','ledgerSearch','#statementRows .ledger-item','18,16','18.16');
 await measure('orders','goOrders','#rows .card');
 // Time a real edit through the queued PUT, including the refresh on acknowledgement.
 await measure('openOrder',document.querySelector('#rows .card .photo'),'#detailFields .price-edit');
 const details=document.querySelector('#detailFields .price-edit');
 details.open=true;
 await settle();
 const input=details.querySelector('input'),status=get('storeStatus');
 if(input.value!=='18,16')throw Error('Unexpected starting price');
 input.value='20,01';
 async function save(key,change){
  const saved=new Promise((resolve,reject)=>{
   const timer=setTimeout(()=>reject(Error(key+' timed out')),10000);
   const observer=new MutationObserver(()=>{
    if(status.dataset.state==='wait')return;
    clearTimeout(timer);
    observer.disconnect();
    if(status.dataset.state==='ok')resolve();else reject(Error(key+' failed'))
   });
   observer.observe(status,{attributes:true,attributeFilter:['data-state']})
  });
  if(trace)window.markAction(key,'start');
  const start=performance.now();
  change();
  await saved;
  await finishDisplay(key,start);
  const reply=window.lastStateReply;
  window.lastStateReply=null;
  return reply
 }
 const price=await save('savePrice',()=>input.dispatchEvent(new Event('change',{bubbles:true})));
 if(input.value!=='20,01'||price.version!==2||!(price.deliveryUnchanged||price.delivery))throw Error('Wrong saved price');
 if(weigh){
  await measure('closeOrder','closeOrder','#rows .card');
  await measure('scan','goScan','#track');
  if(pageName==='arrivals')await measure('weighMode','weighMode','#weighPanel');
  get('track').value='TRACK20';
  await measure('lookup','enterTrack','#result .weigh input');
  const grams=document.querySelector('#result .weigh input');
  if(grams.readOnly||grams.value)throw Error('Expected an unweighed item');
  grams.value='219';
  const result=await save('saveWeight',()=>grams.form.requestSubmit());
  if(!grams.readOnly||result.version!==3||result.delivery?.['261105-10000000000020']!==219||
     result.delivery?.['261105-10000000000024']!==199)throw Error('Wrong measured charge or remaining estimate')
 }
 if(sync){
  // Match the request sent by firefox/deliver.js on the application tab.
  const space=get('pddInbox')?.dataset.space;
  if(!space)throw Error('Missing test workspace');
  if(trace)window.markAction('sync','start');
  const begin=performance.now();
  const response=await fetch('/api/pdd',{headers:{'X-Cargo':'8777','X-Cargo-Space':space},
   credentials:'same-origin',cache:'no-store',redirect:'error'});
  const known=await response.json();
  times.sync=performance.now()-begin;
  if(trace)window.markAction('sync','end');
  if(!response.ok||Object.keys(known).length!==n||!Object.values(known).every(row=>
   typeof row.refresh==='boolean'&&typeof row.day==='string'&&Object.keys(row).every(k=>['day','refresh','refunded'].includes(k))
  ))throw Error('Unexpected extension sync plan')
 }
 return result()
}
// Match the importer's canonical line IDs. Keep the purchases edited by
// the price and weight scenarios on their original Pinduoduo IDs.
function addMarkets(state){
 const {createHash}=require('node:crypto');
 const prefix={taobao:'tb-',1688:'a8-',dewu:'dw-'};
 const shops=[null,'taobao','taobao','1688',null,'dewu','dewu','1688','taobao','dewu'];
 for(const [i,row] of state.orders.entries()){
  const slot=i%10,market=shops[slot];
  if(!market)continue;
  const part=slot===2||slot===6?2:1,first=i-part+1;
  const parts=(first%10===1||first%10===5)&&first+1<state.orders.length?2:1;
  const account=Math.floor(first/10)%2?'first':'second',orderId=String(1000000000+first),lineId=String(first);
  const hash=createHash('sha256').update([market,account,orderId,lineId].join('/')).digest('hex');
  const line=prefix[market]+hash.slice(0,32),id=part===1?line:line+'-2';
  const old=row[1];
  for(const table of [state.saved,state.bankLinks,state.membership,state.delivery,state.pdd]){
   if(Object.hasOwn(table,old)){table[id]=table[old];delete table[old]}
  }
  row[1]=id;row[10]='';
  Object.assign(state.pdd[id],{market,account,orderId,lineId,line,part,parts});
  Object.assign(state.ledger[i],{pdd:false,market})
 }
}
const paymentInterval=unlinked=>unlinked?5:1;
function profileState(n,varied,shipments=false,markets=false,unlinked=false){
 const state=require('./test-virtual-gallery.cjs').fixture(n);
 if(!varied&&!shipments&&!markets&&!unlinked)return state;
 if(shipments){
  Object.assign(state,{membership:{},loads:{},arrivals:{},parcelStatuses:{}});
  while(state.recipients.length<48)state.recipients.push('Получатель '+state.recipients.length)
 }
 // Preserve the first edited purchase and the exact payment links.
 const day=offset=>new Date(Date.UTC(2026,10,16-offset)).toISOString().slice(0,10);
 for(let i=1;i<n;i++){
  const row=state.orders[i],id=row[1],offset=Math.floor(365*i/n);
  const cny=300+i*97%100000,cost=Math.round(cny*0.4551);
  row[0]=day(offset)+' 11:00:00';
  row[7]=cny;
  row[8]=['ZTO','YTO','SF','STO'][i%4];
  state.saved[id].who=state.recipients[i%state.recipients.length];
  state.saved[id].cost=cost;
  state.bankLinks[id].share=cost;
  Object.assign(state.ledger[i],{date:day(offset),posted:day(offset-1),byn:-cost,cny:-cny})
 }
 state.pdd={};
 for(const [i,row] of state.orders.entries()){
  const stage=i%3?'transit':'signed';
  state.pdd[row[1]]={day:row[0].slice(0,10),stage,goodsId:String(1200000+i),skuId:String(5100000+i),
   refresh:stage==='transit',titleRu:true,variantRu:true}
  if(!shipments||i%100<20)continue;
  const id=row[1],code=row[9],k=1+Math.floor(i/100);
  const status=k%5===0?'delivered':k%2===0?'closed':'open';
  const load=state.loads[k]??={id:k,name:'Груз '+k,status,created:row[0],gross:100,tare:100,charge:0};
  if(status!=='open')load.closed='2026-11-17 10:00:00';
  if(status==='delivered')load.delivered='2026-11-19 10:00:00';
  state.membership[id]=k;
  // One kopeck per gram. Missing weights in an open load split the
  // remainder equally, so the offline fixture and the C server agree.
  if(status!=='open'||i%4)state.saved[id].grams=100+i*43%300;
  const charge=state.delivery[id]=state.saved[id].grams??200;
  load.gross+=charge;load.charge+=charge;
  if(status!=='open'||i%3){
   state.arrivals[code]={id:i+1,stamp:'2026-11-18 10:00:00'};
   state.pdd[id].refresh=false
  }
  if(i%3===0)state.parcelStatuses[code]=state.arrivals[code]?'arrived':'transit'
 }
 if(markets)addMarkets(state);
 // Retain every debit and the first price edit. Remove only the link and
 // its assigned price, using final order IDs after the marketplace split.
 if(unlinked)for(const [i,row] of state.orders.entries()){
  if(i%paymentInterval(unlinked)===0)continue;
  const id=row[1];
  delete state.bankLinks[id];
  state.saved[id].cost=null;state.saved[id].currency=null
 }
 return state
}
async function bench(browser,root,{n=2000,runs=7,cpuDir,focusMs=0,varied=false,http=false,serverTiming=false,
                                  startupOnly=false,sync=false,ledgerTyping=false,shipments=false,markets=false,unlinked=false,pageName='orders'}={}){
 if(!['orders','scan','arrivals','people','freight','statement'].includes(pageName))throw Error('Unknown startup page');
 if(pageName==='arrivals'){
  if(n<100)throw Error('Use at least 100 orders for the arrivals profile');
  shipments=true
 }
 if(sync&&startupOnly)throw Error('Sync requires the full profile');
 if(serverTiming||sync)http=true;
 if(!Number.isSafeInteger(n)||n<1||!Number.isSafeInteger(focusMs)||focusMs<0)throw Error('Invalid order count or focus delay');
 const html=fs.readFileSync(path.join(root,'public/index.html'),'utf8');
 const map=cpuDir&&JSON.parse(fs.readFileSync(path.join(root,'build/page-sources.json'),'utf8'));
 const lookup=cpuDir&&sourceFor(html,map);
 if(markets&&n<10)throw Error('Use at least 10 orders for the marketplace profile');
 if(shipments||markets||unlinked)varied=true;
 const fixture=profileState(n,varied,shipments,markets,unlinked);
 const linked=Object.keys(fixture.bankLinks).length,linkEvery=paymentInterval(unlinked);
 const taobao=markets?fixture.ledger.filter(r=>r.market==='taobao').length:0;
 const active=n-Object.values(fixture.membership).filter(id=>fixture.loads[id].status==='delivered').length;
 const state=JSON.stringify(fixture),ack=JSON.stringify({version:2,delivery:fixture.delivery});
 const weigh=shipments&&n>=100;
 let weightAck;
 if(weigh&&!http){
  const delivery={...fixture.delivery};
  // Of the 20 estimated positions, one now weighs 19 g more and the
  // remaining 19 each receive one kopeck less.
  for(let i=20;i<100;i+=4)delivery[fixture.orders[i][1]]=i===20?219:199;
  const one=Object.fromEntries(Object.entries(delivery).filter(([id])=>fixture.membership[id]===1));
  weightAck=[JSON.stringify({version:3,delivery}),JSON.stringify({version:3,deliveryLoad:1,delivery:one})]
 }
 const samples=[],stateReady=[],resources=[],captures=new Map(),events=[];
 const bases={};
 async function run(trace,diagnosticHtml){
  const page=await browser.newPage({viewport:{width:1440,height:844},locale:'ru-RU',timezoneId:'Europe/Minsk'});
  let server;
  try{
   if(http)server=await require('./profile-http.cjs')(page,root,state,serverTiming);
   const base=server?.origin||origin;
   if(trace)bases[trace]=base;
   const errors=[],writes=[];
   page.on('pageerror',err=>errors.push(err.message));
   page.on('request',req=>{
    if(req.url()===base+'/api/state'&&req.method()==='PUT')writes.push(req.postDataJSON())
   });
   const direct=http&&!diagnosticHtml;
   const sectionEvents=[];
   const cdp=(direct||trace==='cpu'||trace==='timeline'||trace==='heap'||trace==='sections')&&await page.context().newCDPSession(page);
   async function endTrace(){
    const done=new Promise(resolve=>cdp.once('Tracing.tracingComplete',resolve));
    await cdp.send('Tracing.end');
    await done
   }
   let images;
   if(direct)images=await require('./profile-http.cjs').stubImages(cdp,errors);
   else await page.route(url=>!http||url.origin!==base||url.pathname==='/',r=>{
    const url=new URL(r.request().url());
    if(diagnosticHtml&&url.origin===base&&url.pathname==='/')return r.fulfill({body:diagnosticHtml,contentType:'text/html; charset=utf-8'});
    if(url.origin===origin&&url.pathname==='/')return r.fulfill({body:html,contentType:'text/html; charset=utf-8'});
    if(url.origin===origin&&url.pathname==='/api/state'){
     if(r.request().method()==='PUT'){
      const {pricesOnly,version,deliveryLoad}=r.request().postDataJSON();
      if(pricesOnly)return r.fulfill({json:{version:2,deliveryUnchanged:true}});
      return r.fulfill({body:version===1?ack:weightAck[deliveryLoad===1?1:0],contentType:'application/json'})
     }
     if(r.request().method()==='GET')return r.fulfill({body:state,contentType:'application/json'})
    }
    if(url.hostname==='img.pddpic.com')return r.fulfill({contentType:'image/svg+xml',body:'<svg xmlns="http://www.w3.org/2000/svg" width="72" height="72"/>'});
    errors.push('Unexpected request: '+url.pathname);return r.abort()
   });
   const interval=8192,heapCuts=[];
   if(trace==='cpu'){
    await cdp.send('Profiler.enable');
    await cdp.send('Profiler.setSamplingInterval',{interval:250});
    cdp.on('Profiler.consoleProfileFinished',({title,profile})=>captures.set(title,profile))
   }else if(trace==='heap'){
    await page.exposeFunction('__cargoHeapCheckpoint',async()=>{
     const {profile}=await cdp.send('HeapProfiler.getSamplingProfile');
     heapCuts.push(new Set(profile.samples.map(sample=>sample.ordinal)))
    });
    await cdp.send('HeapProfiler.startSampling',{samplingInterval:interval})
   }else if(trace==='timeline'){
    cdp.on('Tracing.dataCollected',({value})=>events.push(...value));
    await cdp.send('Tracing.start',{categories:'devtools.timeline,blink.user_timing,disabled-by-default-devtools.timeline.stack,v8'})
   }else if(trace==='sections'){
    cdp.on('Tracing.dataCollected',({value})=>sectionEvents.push(...value));
    await cdp.send('Tracing.start',{categories:'-*,blink.user_timing'})
   }
   if(diagnosticHtml)await page.addInitScript(installStartupClock,trace==='sections');
   await page.addInitScript(startClock,trace);
   let serverMemory;
   const endMemory=serverTiming&&!trace?server.sampleMemory():undefined;
   try{
    await page.goto(base+'/'+(pageName==='scan'?'':'#'+pageName),{waitUntil:'domcontentloaded'});
    await page.waitForFunction(()=>window.startupMs>0,null,{timeout:10000});
   }finally{serverMemory=endMemory?.()}
   if(trace==='sections'){
    await endTrace();
    if(errors.length)throw Error(errors.join('\n'));
    const sections=await page.evaluate(()=>window.startupBreakdown.sections);
    threadSections(sections,sectionEvents);
    return sections
   }
   if(trace==='heap'){
    await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));
    if(errors.length)throw Error(errors.join('\n'));
    const beforeGC=await cdp.send('Runtime.getHeapUsage');
    await cdp.send('HeapProfiler.collectGarbage');
    const afterGC=await cdp.send('Runtime.getHeapUsage');
    const {profile}=await cdp.send('HeapProfiler.stopSampling');
    const liveState=await page.evaluate(()=>window.liveState());
    return {interval,beforeGC,afterGC,liveState,...heapSummary(profile.head,lookup,base,profile.samples,heapCuts)}
   }
   const sample=await page.evaluate(actions,{n,active,trace,focusMs,startupOnly,sync,ledgerTyping,weigh,pageName,taobao,linked,linkEvery});
   for(const resource of Object.values(sample.resources)){
    if(resource?.server)resource.server=resourcePhases(resource.server)
   }
   if(diagnosticHtml)sample.diagnostics=await page.evaluate(()=>({
    setup:window.startupBreakdown,calls:window.__cargoStartup.actions,decode:window.stateProfile(),people:window.peopleDom
   }));
   if(serverMemory)sample.resources.serverMemory=serverMemory;
   if(images)sample.resources.fixture=images;
   if(trace==='timeline')await endTrace();
   if(errors.length)throw Error(errors.join('\n'));
   const expected=[];
   if(!startupOnly){
    const price={version:1,changes:{'261105-10000000000000':{who:'Тест',cost:2001,currency:'BYN'}}};
    // Older builds request a complete delivery snapshot even for one price.
    if(writes[0]?.pricesOnly!==undefined)price.pricesOnly=true;
    sample.resources.write.pricesOnly=!!price.pricesOnly;
    expected.push(price);
    if(weigh){
     const id=fixture.orders[20][1];
     const weight={version:2,changes:{[id]:{...fixture.saved[id],grams:219}}};
     if(writes[1]?.deliveryLoad!==undefined)weight.deliveryLoad=1;
     sample.resources.weight.deliveryLoad=weight.deliveryLoad;
     expected.push(weight)
    }
   }
   require('node:assert/strict').deepEqual(writes,expected);
   return sample
  }finally{
   try{await page.close()}finally{await server?.close()}
  }
 }
 await run(false);
 for(let i=0;i<runs;i++){
  const sample=await run(false);
  samples.push(sample.times);stateReady.push(sample.stateReady);resources.push(sample.resources)
 }
 const med=Object.fromEntries(Object.keys(samples[0]).map(k=>[k,samples.map(s=>s[k]).sort((a,b)=>a-b)[runs>>1]]));
 const result={source:root,browser:browser.version(),n,active,varied,shipments,markets,unlinked,linked,pageName,http,serverTiming,startupOnly,sync,ledgerTyping,focusMs,med,samples,stateReady,resources};
 if(cpuDir){
  await run('cpu');
  await run('timeline');
  const threads={},timeline=rendering(events,lookup,bases.timeline,threads);
  fs.mkdirSync(cpuDir,{recursive:true});
  const folder=result.folder=fs.mkdtempSync(path.join(cpuDir,n+'-'));
  const summary={},urls=new Map();
  for(const {nodes} of captures.values())for(const {callFrame:f} of nodes)if(f.url)urls.set(f.scriptId,f.url);
  const waits=focusMs&&!startupOnly?['ledgerFocus','manualFocus']:[];
  for(const key of [...Object.keys(med),...waits]){
   const profile=captures.get(key);
   if(!profile)throw Error('Missing CPU profile for '+key);
   if(!timeline[key])throw Error('Missing timeline for '+key);
   const timing=waits.includes(key)?{waitMs:focusMs}:{medianMs:med[key]};
   summary[key]={...timing,...summarize(profile,lookup,urls,bases.cpu),rendering:timeline[key]};
   if(timeline[key+'Frames'])summary[key].frames=timeline[key+'Frames'];
   if(threads[key])summary[key].thread=threads[key];
   if(threads[key+'Frames'])summary[key].framesThread=threads[key+'Frames'];
   fs.writeFileSync(path.join(folder,key+'.cpuprofile'),JSON.stringify(profile))
  }
  summary.startup.heap=await run('heap');
  // Wrapping a function used for every row can dominate the measured
  // loop. Get the same boundaries once with native response.json() and
  // no function wrappers, independently of the detailed call counts.
  summary.startup.sections=await run('sections',probeStartup(html,map,{sectionsOnly:true}));
  const {setup,calls,decode,people}=(await run('setup',probeStartup(html,map))).diagnostics;
  summary.startup.setup=setup;
  if(people)summary.people.dom=people;
  for(const [key,body] of Object.entries(decode))summary[key].decode=body;
  for(const [key,rows] of Object.entries(calls))summary[key].calls=rows;
  // Direct observations in a separate run, independent of CPU sampling.
  for(const [key,rows] of Object.entries({startup:setup.calls,...calls})){
   const counts=summary[key].observedCalls={};
   for(const {file,calls} of rows)counts[file]=(counts[file]||0)+calls
  }
  fs.writeFileSync(path.join(folder,'summary.json'),JSON.stringify(summary,null,2));
  fs.writeFileSync(path.join(folder,'run.json'),JSON.stringify(result,null,2))
 }
 return result
}
module.exports={sourceFor,probeStartup,installStartupClock,summarize,heapSummary,rendering,threadSections,bench,profileState};
if(require.main===module)(async()=>{
 const {chromium}=require('playwright');
 const browser=await chromium.launch();
 try{
  const dirs=process.argv.slice(2);
  for(const root of dirs.length?dirs:[path.resolve(__dirname,'..')]){
   const result=await bench(browser,root,{n:Number(process.env.CARGO_ORDERS||2000),
    cpuDir:process.env.CARGO_CPU_DIR,focusMs:Number(process.env.CARGO_FOCUS_MS||0),
    ledgerTyping:process.env.CARGO_LEDGER_TYPING==='1',
    shipments:process.env.CARGO_SHIPMENTS==='1',
    markets:process.env.CARGO_MARKETS==='1',
    unlinked:process.env.CARGO_UNLINKED==='1',
    pageName:process.env.CARGO_PAGE||'orders',
    varied:process.env.CARGO_VARIED==='1',http:process.env.CARGO_HTTP==='1',serverTiming:process.env.CARGO_SERVER_TIMING==='1',
    startupOnly:process.env.CARGO_STARTUP_ONLY==='1',sync:process.env.CARGO_SYNC==='1'});
   console.log(JSON.stringify(result))
  }
 }finally{await browser.close()}
})().catch(err=>{console.error(err);process.exitCode=1});
