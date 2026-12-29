'use strict'
const assert=require('node:assert/strict')
const {once}=require('node:events')
const {chromium}=require('playwright')
const {trackChunks}=require('./profile-timing.cjs')

async function trial(origin,orders,version){
 const browser=await chromium.launch()
 try{
  const page=await browser.newPage()
  await page.goto(origin+'/api/health')
  const status=await page.evaluate(async()=>(
   await fetch('/api/setup',{method:'POST',headers:{'X-Cargo':'8777','Content-Type':'application/json'},
    body:JSON.stringify({login:'admin',password:'only-for-tests-123'})})).status)
  assert.equal(status,200)
  // Resource Timing reports the negotiated protocol. Use Chromium's
  // network events to include navigation and the real startup request.
  const session=await page.context().newCDPSession(page)
  await session.send('Network.enable')
  const connections=new Set(),protocols=new Set()
  const paths=new Map([['/','document'],['/api/state','state'],['/api/health','health'],
   ['/api/pdd','pdd'],['/api/ai/settings','settings']].map(([path,key])=>[origin+path,key]))
  const streams=new Map(),network={}
  session.on('Network.requestWillBeSent',({requestId,request,timestamp})=>{
   let key=paths.get(request.url)
   if(!key)return
   if(key==='state')key=request.method==='PUT'?'write':network.initial?'state':'initial'
   const record=trackChunks(session,key,network[key]={},'lastPeerRequest')
   streams.set(requestId,{record,start:timestamp})
  })
  session.on('Network.dataReceived',({requestId,timestamp,dataLength})=>{
   const stream=streams.get(requestId)
   if(stream&&dataLength)stream.record((timestamp-stream.start)*1000,dataLength)
  })
  let replies=0
  session.on('Network.responseReceived',({requestId,response})=>{
   if(!streams.has(requestId))return
   connections.add(response.connectionId)
   protocols.add(response.protocol)
   replies++
  })
  await page.addInitScript(()=>{
   // Observe the first native body read only. Keep the original promise,
   // without cloning the response or retaining the workspace in the probe.
   const read=Response.prototype.json
   let consume,parsed
   Response.prototype.json=function(){
    if(this.url!==location.origin+'/api/state')return read.call(this)
    Response.prototype.json=read
    consume=performance.now()
    const body=read.call(this)
    body.then(()=>{parsed=performance.now()},()=>{})
    return body
   }
   window.testReady=new Promise(resolve=>{
    const observer=new MutationObserver(()=>{
     if(!document.querySelector('main:not([inert])'))return
     observer.disconnect()
     const readyMs=performance.now()
     requestAnimationFrame(()=>requestAnimationFrame(()=>resolve({readyMs,twoFramesMs:performance.now(),consume,parsed})))
    })
    observer.observe(document,{subtree:true,attributes:true,attributeFilter:['inert']})
   })
  })
  const [state,loaded]=await Promise.all([page.waitForResponse(origin+'/api/state'),page.goto(origin+'/#orders')])
  assert.ok(loaded.ok()&&state.ok())
  await page.waitForSelector('main:not([inert]) #ordersPage')
  const {document,initial,startup}=await page.evaluate(async()=>{
   const {consume,parsed,...startup}=await window.testReady
   if(!(consume<=parsed&&parsed<=startup.readyMs))throw Error('Missing initial state body timing')
   const [e]=performance.getEntriesByType('navigation')
   const entries=performance.getEntriesByName(location.origin+'/api/state')
   if(entries.length!==1)throw Error('Expected one initial state request')
   const [r]=entries
   const space=document.querySelector('#pddInbox').dataset.space
   if(!space)throw Error('Missing workspace on the extension inbox')
   window.testHeaders={'X-Cargo':'8777','X-Cargo-Space':space,'X-Cargo-State':'rows-v1'}
   window.testBodyTiming=(entry,begin,end)=>({
    consumeMs:begin-entry.startTime,parsedMs:end-entry.startTime,readMs:end-begin,
    unconsumedMs:Math.max(0,begin-entry.responseEnd),bodyFinishMs:end-Math.max(begin,entry.responseEnd)
   })
   const body=window.testBodyTiming(r,consume,parsed)
   startup.responseToReadyMs=startup.readyMs-r.responseEnd
   startup.unconsumedMs=body.unconsumedMs
   startup.bodyFinishMs=body.bodyFinishMs
   startup.applicationMs=startup.readyMs-parsed
   startup.framesMs=startup.twoFramesMs-startup.readyMs
   startup.overlapMs=Math.max(0,Math.min(e.responseEnd,r.responseEnd)-r.startTime)
   startup.bodyOverlapMs=Math.max(0,Math.min(e.domInteractive,parsed)-consume)
   function timing(t){
    return {protocol:t.nextHopProtocol,startMs:t.startTime,firstByteMs:t.responseStart-t.startTime,
     endMs:t.responseEnd,ms:t.responseEnd-t.startTime,bytes:t.decodedBodySize,encodedBytes:t.encodedBodySize}
   }
   return {document:{...timing(e),loadMs:e.loadEventEnd-e.startTime,domInteractiveMs:e.domInteractive-e.startTime},
    initial:{...timing(r),body},startup}
  })
  for(const [sample,response] of [[document,loaded],[initial,state]]){
   const headers=response.headers()
   sample.status=response.status()
   sample.encoding=headers['content-encoding']||'identity'
   sample.metrics=headers['server-timing']?.split(/[,\n]\s*/)||[]
  }
  const locked=once(process.stdin,'data')
  console.log('ready')
  await locked
  process.stdin.pause()
  const overlap=await page.evaluate(async({version,orders})=>{
   performance.clearResourceTimings()
   const headers=window.testHeaders
   const metrics=window.testMetrics={}
   async function request(key,path,options){
    const res=await fetch('/api/'+path,{headers,cache:'no-store',...options})
    const timing=res.headers.get('server-timing')
    metrics[key]={status:res.status,encoding:res.headers.get('content-encoding')||'identity',
     metrics:timing?timing.split(/,\s*/):[]}
    if(!res.ok)throw Error(key+' failed with '+res.status)
    metrics[key].consume=performance.now()
    const data=await res.json()
    metrics[key].parsed=performance.now()
    return data
   }
   let done=false
   window.testWrite=request('write','state',{method:'PUT',headers:{...headers,'Content-Type':'application/json'},
    body:JSON.stringify({version,pricesOnly:true,changes:{'000000000':{who:'',cost:1042,currency:'BYN'}}})
   }).then(result=>{done=true;return result})
   await new Promise(resolve=>setTimeout(resolve,25))
   const [health,state,pdd,settings]=await Promise.all([
    ...['health','state','pdd'].map(key=>request(key,key)),
    request('settings','ai/settings',{method:'POST',headers:{...headers,'Content-Type':'application/json'},body:'{}'})
   ])
   if(settings.admins?.length!==0||settings.aiReady!==false)throw Error('Incorrect settings response')
   if(health.service!=='cargo-xxl'||state.version!==version||state.orders.length!==orders||
      state.orders[0][13]!==null||Object.keys(pdd).length!==orders)throw Error('Incorrect concurrent snapshot')
   return !done
  },{version,orders})
  console.log('read')
  const requests=await page.evaluate(async version=>{
   const saved=await window.testWrite
   if(saved.version!==version+1)throw Error('Write did not advance the revision')
   const entries=performance.getEntriesByType('resource')
    .filter(r=>r.name.startsWith(location.origin+'/api/')).sort((a,b)=>a.startTime-b.startTime)
   const requests=window.testMetrics
   let first=true
   for(const e of entries){
    let key=e.name.split('/').pop()
    if(key==='state'&&first){key='write';first=false}
    const start=entries[0].startTime
    const {consume,parsed,...stats}=requests[key]
    requests[key]={...stats,body:window.testBodyTiming(e,consume,parsed),protocol:e.nextHopProtocol,startMs:e.startTime-start,
     firstByteMs:e.responseStart-e.startTime,endMs:e.responseEnd-start,ms:e.duration,
     bytes:e.decodedBodySize,encodedBytes:e.encodedBodySize}
   }
   return requests
  },version)
  assert.equal(replies,7)
  assert.deepEqual([...protocols],['h2'])
  assert.equal(connections.size,1)
  for(const [key,r] of Object.entries({document,initial,...requests}))r.network=network[key]
  assert.ok(overlap)
  console.log(JSON.stringify({orders,protocol:'h2',connections:connections.size,overlap,document,initial,startup,requests}))
 }finally{await browser.close()}
}
trial(process.argv[2],Number(process.argv[3]),Number(process.argv[4])).catch(error=>{console.error(error);process.exitCode=1})
