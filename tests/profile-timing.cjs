// Resource Timing and Playwright's raw headers describe the same server phases.
function phase({name,duration,description}){
 const [,file,line,caller,extra]=/^(.+):(\d+) (\w+)(.*)$/.exec(description);
 const row={name,ms:duration,file,line:Number(line),caller};
 const fields=Object.fromEntries(extra.trim().split(/\s+/).map(part=>part.split('=')));
 const numbers=key=>fields[key].split('/').map(Number);
 if(fields.worker)row.worker=fields.worker;
 if(fields.mutex!==undefined)row.connectionMutex=fields.mutex==='1';
 if(fields.calls)row.calls=Number(fields.calls);
 if(fields.rows)row.rows=Number(fields.rows);
 if(fields.vm){
  const [vmSteps,fullScanSteps,sorts,autoIndexRows]=numbers('vm');
  row.sqlite={vmSteps,fullScanSteps,sorts,autoIndexRows}
 }
 if(fields.cpu)row.cpuMs=Number(fields.cpu);
 if(fields.longest){
  const [line,startMs,ms,cpuMs]=numbers('longest');
  row.longestStatement={line,startMs,ms};
  if(cpuMs!==undefined)row.longestStatement.cpuMs=cpuMs
 }
 if(fields.cursor){
  const [selection,start,cpu]=fields.cursor.split('/');
  row.cursor={selection,startMs:Number(start)};
  if(cpu!==undefined)row.cursor.cpuMs=Number(cpu)
 }
 if(fields.at)row.startMs=Number(fields.at);
 if(fields.backlog){
  const [lane,...counts]=fields.backlog.split('/');
  const [waiting,running,inFlight,inputBytes,requestBytes]=counts.map(Number);
  row.backlog={lane,waiting,running,inFlight,inputBytes,requestBytes};
  if(fields.jobs){
   const [requestId,writer,reader1,reader2,writer2]=numbers('jobs');
   row.backlog.requestId=requestId;
   row.backlog.active={writer:writer||null,reader1:reader1||null,reader2:reader2||null};
   if(writer2!==undefined)row.backlog.active.writer2=writer2||null
  }
  if(fields.waited)row.backlog.waitedFor=Number(fields.waited);
  if(fields.reason)row.backlog.reason=fields.reason
 }
 if(fields.work){
  const [startMs,endMs,cpuMs]=numbers('work');
  row.work={startMs,endMs,cpuMs}
 }
 if(fields.json){
  const [calls,bytes]=numbers('json');
  row.jsonAllocations={calls,bytes};
  if(fields.pool){
   const [served,usedBytes,capacityBytes]=numbers('pool');
   row.jsonAllocations.pool={calls:served,usedBytes,capacityBytes}
  }
 }
 if(fields.snapshot){
  const [bytes,heldBytes,limitBytes,releasedBytes]=numbers('snapshot');
  row.snapshot={bytes,heldBytes,limitBytes,releasedBytes}
 }
 if(fields.pages){
  const [hits,misses,writes,spills]=numbers('pages');
  row.pages={hits,misses,writes,spills}
 }
 if(fields.cache){
  const [beforeBytes,afterBytes]=numbers('cache');
  row.pageCache={beforeBytes,afterBytes}
 }
 if(fields.process){
  const [pid,user,system,peak,exitCode]=numbers('process');
  row.process={pid,userMs:user/1000,systemMs:system/1000,peakRssBytes:peak*1024,exitCode}
 }
 return row
}

function resourcePhases(entries){
 const phases=entries.map(phase);
 // Alternating SQL steps and packing have one shared thread CPU sample.
 const children=new Map(phases.map(p=>[p,p]));
 for(const p of phases)if(p.cursor){
  const select=phases.find(s=>s.name===p.cursor.selection&&s.line===p.line&&s.file===p.file&&children.has(s));
  if(!select){delete p.cursor;continue}
  p.cursor.ms=Number((select.ms+p.ms).toFixed(4));
  children.delete(select);
  children.set(p,{caller:p.caller,...p.cursor})
 }
 const intervals=[...children.values()];
 // A batch already aggregates repeated calls to each synchronous phase.
 for(const p of phases){
  const children=intervals.filter(row=>row.caller===p.name);
  p.selfMs=Math.max(0,p.ms-children.reduce((sum,row)=>sum+row.ms,0));
  // A nested process reports its own usage, not the parent's thread time.
  if(p.cpuMs!==undefined&&children.every(row=>row.cpuMs!==undefined)){
   p.selfCpuMs=Math.max(0,p.cpuMs-children.reduce((sum,row)=>sum+row.cpuMs,0));
   p.selfOffCpuMs=Math.max(0,p.selfMs-p.selfCpuMs)
  }
 }
 return phases
}

function headerPhases(values){
 return resourcePhases(values.map(value=>{
  const [,name,ms,description]=/^(\w+);dur=([\d.]+);desc="(.+)"$/.exec(value);
  return {name,duration:Number(ms),description}
 }))
}

// Count chunks from a single source, either Node's reader or Chromium's
// Network events. Neither source reports individual HTTP/2 frames.
const consumed=new WeakMap();
function trackChunks(session,stream,t,peerField){
 let connection=consumed.get(session);
 if(!connection)consumed.set(session,connection={bytes:0});
 Object.assign(t,{chunks:0,bytes:0,maxChunkBytes:0,peerBytes:0});
 let seen;
 return (now,bytes)=>{
  if(!t.chunks)t.firstChunkMs=now;
  else{
   const peerBytes=connection.bytes-seen,ms=now-t.lastChunkMs;
   t.peerBytes+=peerBytes;
   if(!t.largestGap||ms>t.largestGap.ms){
    t.largestGap={startMs:t.lastChunkMs,endMs:now,ms,peerBytes};
    if(peerBytes)t.largestGap[peerField]=connection.stream;
   }
  }
  t.chunks++;
  t.lastChunkMs=now;
  t.bytes+=bytes;
  t.maxChunkBytes=Math.max(t.maxChunkBytes,bytes);
  connection.stream=stream;
  connection.bytes+=bytes;
  seen=connection.bytes;
 }
}

function trackTransfer(session,stats,readStartMs){
 stats.transfer={readStartMs};
 return trackChunks(session,stats.stream,stats.transfer,'lastPeerStream');
}

module.exports={resourcePhases,headerPhases,trackTransfer,trackChunks};
