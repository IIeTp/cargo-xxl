'use strict'
const assert=require('node:assert/strict')
const {createHash}=require('node:crypto')
const {once}=require('node:events')
const {readFileSync}=require('node:fs')
const {connect,constants}=require('node:http2')
const {gunzipSync,zstdDecompressSync}=require('node:zlib')
const {setTimeout:delay}=require('node:timers/promises')
const {trackTransfer}=require('./profile-timing.cjs')
const [origin,ca,readers,orders,encoding,option,warmEncoding,fixture,target]=process.argv.slice(2)
const owner={login:'admin',password:'only-for-tests-123'}
const tenant={login:'second',password:'only-for-tests-456'}
const accept=encoding==='auto'?(zstdDecompressSync?'zstd, gzip':'gzip'):encoding
if((accept==='zstd'||warmEncoding==='zstd')&&!zstdDecompressSync)throw Error('Use Node.js with zstd support')
const unpack=(encoded,kind)=>kind==='gzip'?gunzipSync(encoded):kind==='zstd'?zstdDecompressSync(encoded):encoded

// Mimic a browser revalidating its static document, then open four
// concurrent streams that each need the entire document.
async function pageProfile(session,runs){
  let expected,tag
  async function load(validator){
    const headers=validator?{'if-none-match':validator}:{}
    const {stats,chunks,etag}=await exchange(session,headers,performance.now(),'/')
    const raw=Buffer.concat(chunks)
    if(stats.status===304){
      assert.ok(expected&&validator===tag)
      assert.equal(raw.length,0)
    }else{
      assert.equal(stats.status,200)
      const body=unpack(raw,stats.encoding)
      expected??=body
      assert.ok(expected.equals(body))
      tag=etag
    }
    return {...stats,encodedBytes:raw.length,bytes:expected.length}
  }
  const initial=await load(),samples=[]
  for(let i=0;i<runs;i++)samples.push(await load(tag))
  const changed=await load('"stale"')
  if(option==='measure')await checkpoint('ready')
  const start=performance.now()
  const replies=await Promise.all(Array.from({length:4},()=>exchange(session,{},start,'/')))
  if(option==='measure')await checkpoint('received')
  const requests=replies.map(reply=>{
    assert.ok(decode(reply).equals(expected))
    return reply.stats
  })
  const burst={requests,totalMs:Math.max(...requests.map(r=>r.endMs)),sha256:createHash('sha256').update(expected).digest('hex')}
  console.log(JSON.stringify({protocol:session.alpnProtocol,initial,samples,changed,burst}))
}

// A single large write can exhaust Node's HTTP/2 session memory budget
// before the first read stream opens. Respect the writable high-water mark.
async function upload(stream,body,begin){
  const size=64*1024
  let chunks=0,maxQueuedBytes=0,drainMs=0
  for(let offset=0;offset<body.length;offset+=size){
    const ready=stream.write(body.subarray(offset,offset+size))
    chunks++
    maxQueuedBytes=Math.max(maxQueuedBytes,stream.writableLength)
    if(!ready){
      const start=performance.now()
      await once(stream,'drain')
      drainMs+=performance.now()-start
    }
  }
  const sent=once(stream,'finish')
  stream.end()
  await sent
  return {sendMs:performance.now()-begin,inputBytes:body.length,chunks,maxQueuedBytes,drainMs}
}

// Keep parsing and validation outside the timed interval. No response
// bodies, account identifiers or cookie values enter the profile.
async function openStream(session,headers,start,path,body,method=body?'POST':'GET'){
  const begin=performance.now()
  const stream=session.request({':method':method,':path':path==='/'?path:'/api/'+path,'accept-encoding':accept,...headers})
  const response=once(stream,'response').then(([head])=>({head,first:performance.now()}))
  const [{head,first},sent]=await Promise.all([response,body&&upload(stream,body,begin)])
  const stats={stream:stream.id,status:head[':status'],startMs:begin-start,firstByteMs:first-begin,
    metrics:head['server-timing']||'',encoding:head['content-encoding']||'identity'}
  if(sent)Object.assign(stats,sent)
  return {session,stream,stats,begin,etag:head.etag}
}

async function readBody({session,stream,stats,begin,etag}){
  const chunks=[]
  const record=trackTransfer(session,stats,performance.now()-begin)
  for await(const chunk of stream){
    record(performance.now()-begin,chunk.length)
    chunks.push(chunk)
  }
  stats.ms=performance.now()-begin
  stats.endMs=stats.startMs+stats.ms
  return {stats,chunks,etag}
}

async function exchange(...args){
  return readBody(await openStream(...args))
}

function decode({stats,chunks}){
  assert.equal(stats.status,200)
  const raw=Buffer.concat(chunks)
  const begin=performance.now()
  const data=unpack(raw,stats.encoding)
  Object.assign(stats,{bytes:data.length,encodedBytes:raw.length,decodeMs:performance.now()-begin})
  return data
}

async function checkpoint(label){
  const next=once(process.stdin,'data')
  process.stdin.resume()
  console.log(label)
  await next
  process.stdin.pause()
}

async function profile(session,common,loginStreams,other){
  const syncOnly=fixture==='sync'||fixture==='mixed-sync'||fixture==='varied-sync'
  const headers=syncOnly?common:{...common,'x-cargo-state':'rows-v1'}
  function burst(count,requestHeaders,start=performance.now()){
    return Promise.all(Array.from({length:count},(_,i)=>{
      const h=other&&i%2?{...requestHeaders,...other}:requestHeaders
      return exchange(session,h,start,syncOnly?'pdd':'state')
    }))
  }
  const warm=warmEncoding?await burst(2,{...headers,'accept-encoding':warmEncoding}):undefined
  const withSync=option==='with-sync',measure=option==='measure'||withSync
  if(measure)await checkpoint('ready')
  const start=performance.now()
  const [samples,extra]=await Promise.all([burst(Number(readers),headers,start),withSync&&delay(5).then(()=>
    Promise.all(['pdd','health'].map(path=>exchange(session,common,start,path))))])
  if(measure)await checkpoint('received')
  let expected
  function verify(sample,client){
    const body=decode(sample)
    expected??=body
    assert.ok(body.equals(expected))
    return {...sample.stats,client,clientSession:other?1+client%2:undefined}
  }
  const requests=samples.map(verify),warmup=warm?.map(verify)
  const decoded=JSON.parse(expected)
  let sync,idDescents,delivery
  if(syncOnly){
    const aliases=fixture==='mixed-sync'?Math.floor((Number(orders)+6)/10):0
    const items=Object.values(decoded)
    assert.equal(items.length,Number(orders)+aliases)
    if(fixture==='varied-sync'){
      const ids=Object.keys(decoded)
      idDescents=0
      for(let i=1;i<ids.length;i++)if(ids[i-1]>ids[i])idDescents++
    }
    sync={items:items.length,aliases,sha256:createHash('sha256').update(expected).digest('hex'),
      refresh:items.filter(p=>p.refresh).length,refunded:items.filter(p=>p.refunded).length}
  }else{
    assert.equal(decoded.orders.length,Number(orders))
    assert.equal(decoded.account.login,target==='secondary'?tenant.login:owner.login)
    idDescents=0
    for(let i=1;i<decoded.orders.length;i++)if(decoded.orders[i-1][1]>decoded.orders[i][1])idDescents++
    if(Object.keys(decoded.delivery).length){
      delivery={assigned:decoded.orders.filter(o=>o[24]!==null).length,weighedLoad:decoded.orders.filter(o=>o[24]===2).length,
        estimated:Object.keys(decoded.estimatedGrams).length,charge:Object.values(decoded.delivery).reduce((a,b)=>a+b,0)}
    }
  }
  let probes
  if(extra){
    const [pdd,health]=extra
    const count=Object.keys(JSON.parse(decode(pdd))).length
    assert.equal(count,Number(orders))
    assert.equal(JSON.parse(decode(health)).service,'cargo-xxl')
    probes={pdd:{...pdd.stats,orders:count},health:health.stats}
  }
  const all=[...requests,...Object.values(probes||{})]
  assert.equal(new Set(all.map(r=>r.stream)).size,all.length)
  const stateMs=syncOnly?undefined:Math.max(...requests.map(r=>r.endMs)),totalMs=Math.max(...all.map(r=>r.endMs))
  assert.ok(all.every(r=>r.stream>loginStreams.at(-1)))
  console.log(JSON.stringify({protocol:session.alpnProtocol,loginStreams,totalMs,stateMs,requests,warmup,probes,sync,idDescents,delivery}))
}

// The driver waits for the next checkpoint before sending another body.
async function receiveFixture(label,size){
  console.log(label)
  const body=Buffer.alloc(size)
  let received=0
  for await(const chunk of process.stdin.iterator({destroyOnReturn:false})){
    received+=chunk.copy(body,received)
    if(received===size)break
  }
  assert.equal(received,size)
  return body
}

async function importProfile(session,common){
  // The driver sends the same fixture as the HTTP/1.1 test after login.
  const update=option==='update'
  if(update){
    // Load the prior purchases through this connection before the driver
    // samples CPU and memory. It waits for ready before sending any edits.
    const seed=await receiveFixture('seed',Number(warmEncoding))
    const saved=await exchange(session,common,performance.now(),'orders',seed)
    assert.deepEqual(JSON.parse(decode(saved)),{added:Number(orders),updated:0,skipped:0})
  }
  console.log('ready')
  const parts=[]
  for await(const chunk of process.stdin)parts.push(chunk)
  const payload=Buffer.concat(parts)
  const start=performance.now(),reads=[]
  const pending=exchange(session,common,start,'orders',payload)
  const completed=pending.then(()=>true)
  do{
    reads.push(await exchange(session,common,start,'pdd'))
  }while(!await Promise.race([completed,delay(10,false)]))
  const saved=await pending
  const result=JSON.parse(decode(saved)),existing=update?Number(orders):Number(option||0)
  const requests=reads.map(read=>{
    const plan=JSON.parse(decode(read))
    const count=Object.keys(plan).length
    assert.ok(count===existing||count===Number(orders),'partial import visible')
    if(update)read.stats.refresh=Object.values(plan).filter(p=>p.refresh).length
    return {...read.stats,orders:count}
  })
  assert.deepEqual(result,update?{added:0,updated:existing,skipped:0}:{added:Number(orders)-existing,updated:0,skipped:existing})
  console.log(JSON.stringify({protocol:session.alpnProtocol,result,writer:saved.stats,reads:requests}))
}

async function slowProfile(session,common){
  const headers={...common,'x-cargo-state':'rows-v1'}
  const pair=start=>Promise.all([0,1].map(()=>exchange(session,headers,start,'state')))
  const warm=await pair(performance.now())
  const expected=decode(warm[0])
  assert.ok(expected.equals(decode(warm[1])))
  const {version,account,orders:rows}=JSON.parse(expected)
  assert.equal(rows.length,Number(orders))
  // A small compressed snapshot may already have reached END_STREAM by
  // the time all the headers arrive. Keep part of every reply in flight.
  const normal=session.localSettings.initialWindowSize
  const windowBytes=Math.min(normal,Math.max(1,Math.floor(warm[0].stats.encodedBytes/2)))
  if(windowBytes<normal)await new Promise((resolve,reject)=>{
    session.settings({initialWindowSize:windowBytes},error=>error?reject(error):resolve())
  })
  const change=Buffer.from(JSON.stringify({version,pricesOnly:true,
    changes:{[rows[0][1]]:{who:'',cost:1042,currency:'BYN'}}}))
  await checkpoint('ready')
  const start=performance.now()
  const pending=await Promise.all(Array.from({length:Number(option)},()=>openStream(session,headers,start,'state')))
  const headersMs=performance.now()-start
  for(const {stream,stats} of pending)stats.heldBytes=stream.readableLength
  await checkpoint('held')
  // Reset only one stream. Keep all other bodies unread until new data
  // has been acknowledged and checked over the very same TLS connection.
  const cancelled=pending[0].stream
  assert.ok(!cancelled.closed,'the transfer completed before cancellation')
  const closed=once(cancelled,'close')
  cancelled.close(constants.NGHTTP2_CANCEL)
  await closed
  assert.equal(cancelled.rstCode,constants.NGHTTP2_CANCEL)
  const saved=await exchange(session,{...common,'x-cargo-space':account.space},start,'state',change,'PUT')
  assert.equal(JSON.parse(decode(saved)).version,version+1)
  const updated=await pair(start)
  for(const reply of updated){
    const data=JSON.parse(decode(reply))
    assert.equal(data.version,version+1)
    assert.equal(data.orders[0][13],1042)
  }
  const old=await Promise.all(pending.slice(1).map(readBody))
  for(const reply of old)assert.ok(decode(reply).equals(expected),'in-flight snapshot changed')
  const requests=pending.map(r=>r.stats)
  console.log(JSON.stringify({protocol:session.alpnProtocol,orders:rows.length,bytes:expected.length,cancelled:1,windowBytes,
    writer:saved.stats,requests,updated:updated.map(r=>r.stats),headersMs,totalMs:Math.max(...old.map(r=>r.stats.endMs))}))
}

async function changePrice(session,headers,start,i){
  const key=String(i%Number(orders)).padStart(9,'0')
  const changes={[key]:{who:'',cost:1042+i,currency:'BYN'}}
  const data=Buffer.from(JSON.stringify({version:i+1,pricesOnly:true,changes}))
  const response=await exchange(session,headers,start,'state',data,'PUT')
  assert.equal(response.stats.status,200)
  assert.equal(JSON.parse(decode(response)).version,i+2)
  return response.stats
}

async function editProfile(session,headers){
  await checkpoint('ready')
  const start=performance.now(),samples=[]
  for(let i=0;i<=Number(option);i++)samples.push(await changePrice(session,headers,start,i))
  console.log(JSON.stringify({protocol:session.alpnProtocol,samples}))
}

async function workspaceProfile(session,common,second){
  await checkpoint('ready')
  const expected={},samples=[],start=performance.now()
  for(let i=-2;i<Number(option);i++){
    if(i===0)await checkpoint('warm')
    const round={}
    if(fixture==='edit'&&i>=0)round.firstEdit=await changePrice(session,common,start,i)
    for(const [name,headers,count] of [['first',common,Number(orders)],['second',{...common,...second},Number(orders)-1]]){
      for(const path of ['state','pdd']){
        const state=path==='state',key=name+(state?'State':'Pdd')
        // On startup the page has no workspace ID yet. The extension has one.
        const head=state?{...headers,'x-cargo-space':undefined,'x-cargo-state':'rows-v1'}:headers
        const response=await exchange(session,head,start,path)
        const raw=decode(response)
        assert.equal(response.stats.status,200)
        if(i===-2){
          const body=JSON.parse(raw)
          if(state)assert.ok(body.account.space===headers['x-cargo-space'])
          assert.equal(state?body.orders.length:Object.keys(body).length,count)
          expected[key]=raw
        }else if(round.firstEdit&&key==='firstState'){
          const body=JSON.parse(raw)
          assert.ok(body.account.space===headers['x-cargo-space'])
          assert.equal(body.orders.length,count)
          assert.equal(body.version,i+2)
          assert.equal(body.orders[i%count][13],1042+i)
        }else assert.ok(expected[key].equals(raw))
        round[key]=response.stats
      }
    }
    if(i>=0)samples.push(round)
  }
  console.log(JSON.stringify({protocol:session.alpnProtocol,samples}))
}

async function writerProfile(session,common,second){
  const payload=Number(option)?await receiveFixture('upload',Number(option)):null
  await checkpoint('ready')
  const start=performance.now()
  function write(headers,cost){
    const body=Buffer.from(JSON.stringify({version:1,pricesOnly:true,changes:{'000000000':{who:'',cost,currency:'BYN'}}}))
    return exchange(session,headers,start,'state',body,'PUT').then(r=>r.stats)
  }
  const first=write(common,1042)
  await checkpoint('submitted')
  const stale=write(common,1043)
  await delay(15)
  const headers={...common,...second}
  const independent=payload?exchange(session,headers,start,'orders',payload).then(r=>r.stats):write(headers,2071)
  console.log('queued')
  const [saved,rival,other]=await Promise.all([first,stale,independent])
  console.log(JSON.stringify({protocol:session.alpnProtocol,requests:{write:saved,rival,other}}))
}

async function check(){
  const session=connect(origin,{ca:readFileSync(ca),family:4})
  const common={origin,'x-cargo':'8777','content-type':'application/json'}
  async function request(method,path,data,headers={}){
    const stream=session.request({':method':method,':path':'/api/'+path,...common,...headers})
    const response=once(stream,'response')
    stream.end(data?JSON.stringify(data):undefined)
    const [head]=await response
    if(!readers)assert.equal(head['server-timing'],undefined)
    let text=''
    stream.setEncoding('utf8')
    for await(const chunk of stream)text+=chunk
    return {id:stream.id,status:head[':status'],head,body:JSON.parse(text)}
  }
  async function registerSecond(){
    const other=await request('POST','register',tenant,{cookie:''})
    assert.equal(other.status,200)
    const second={cookie:other.head['set-cookie'][0].split(';')[0]}
    const {body:workspace}=await request('GET','state',null,{...second,'x-cargo-space':undefined})
    assert.notEqual(workspace.account.space,common['x-cargo-space'])
    second['x-cargo-space']=workspace.account.space
    return second
  }
  try{
    await once(session,'connect')
    assert.equal(session.alpnProtocol,'h2')
    if(readers==='page')return await pageProfile(session,Number(orders))
    const setup=await request('POST','setup',owner)
    assert.equal(setup.status,200)
    const login=target==='secondary'?await request('POST','register',tenant,{cookie:''}):setup
    assert.equal(login.status,200)
    const [cookie]=login.head['set-cookie']
    assert.match(cookie,/; Secure/i)
    common.cookie=cookie.split(';')[0]
    if(readers==='slow')return await slowProfile(session,common)
    if(fixture==='sessions'||fixture==='scoped-sessions'){
      const second=await request('POST','login',target==='secondary'?tenant:owner,{cookie:''})
      assert.equal(second.status,200)
      const otherCookie=second.head['set-cookie'][0].split(';')[0]
      assert.ok(otherCookie!==common.cookie)
      const other={cookie:otherCookie}
      // The lock fixture explicitly exercises both readers. A request
      // scoped to a workspace cannot be merged with an unscoped page load.
      if(fixture==='scoped-sessions'){
        const state=await request('GET','state')
        assert.equal(state.status,200)
        other['x-cargo-space']=state.body.account.space
      }
      return await profile(session,common,[login.id,second.id],other)
    }
    if(readers&&!['import','writers','edits','workspaces'].includes(readers))return await profile(session,common,[login.id])
    const initial=await request('GET','state')
    assert.equal(initial.status,200)
    const {version,account}=initial.body
    common['x-cargo-space']=account.space
    if(readers==='workspaces')return await workspaceProfile(session,common,await registerSecond())
    if(readers==='edits'){
      const headers=fixture==='secondary'?{...common,...await registerSecond()}:common
      return await editProfile(session,headers)
    }
    if(readers==='writers')return await writerProfile(session,common,await registerSecond())
    if(readers==='import')return await importProfile(session,common)
    const locked=once(process.stdin,'data')
    console.log('ready')
    await locked
    process.stdin.pause()
    let done=false
    const write=request('PUT','state',{version,pricesOnly:true,
      changes:{'000000000':{who:'',cost:1042,currency:'BYN'}}}).then(result=>{done=true;return result})
    await delay(25)
    const [health,state,pdd]=await Promise.all(['health','state','pdd'].map(path=>request('GET',path)))
    assert.equal(done,false,'reads waited for the pending write')
    assert.deepEqual([health.status,state.status,pdd.status],[200,200,200])
    assert.equal(health.body.service,'cargo-xxl')
    assert.equal(state.body.version,version)
    assert.equal(state.body.orders.length,4)
    assert.equal(Object.keys(pdd.body).length,4)
    console.log('read')
    const saved=await write
    assert.equal(saved.status,200)
    const streams=[saved.id,health.id,state.id,pdd.id]
    assert.equal(new Set(streams).size,4)
    assert.equal((await request('GET','state')).body.version,version+1)
    assert.equal((await request('GET','state',null,{origin:'https://example.invalid'})).status,403)
    assert.equal((await request('GET','state',null,{'x-cargo-space':'wrong'})).status,403)
    // Two signed-in clients can share a proxy connection. Neither workspace
    // nor its request headers may carry over from another stream.
    const second=await registerSecond()
    const [a,b]=await Promise.all([request('GET','state'),request('GET','state',null,second)])
    assert.equal(a.body.account.login,'admin')
    assert.equal(a.body.orders.length,4)
    assert.equal(b.body.account.login,'second')
    assert.equal(b.body.orders.length,0)
    const compact={'x-cargo-state':'rows-v1'}
    for(let i=0;i<4;i++){
      const [primary,empty,sync,otherSync]=await Promise.all([
        request('GET','state',null,compact),request('GET','state',null,{...compact,...second}),
        request('GET','pdd'),request('GET','pdd',null,second)
      ])
      assert.equal(primary.body.account.space,account.space)
      assert.equal(primary.body.orders[0][13],1042)
      assert.equal(empty.body.account.space,second['x-cargo-space'])
      assert.deepEqual(empty.body.orders,[])
      assert.deepEqual(sync.body,pdd.body)
      assert.deepEqual(otherSync.body,{})
    }
    console.log('PASS HTTP/2 streams',streams.join(', '),'on one verified TLS connection')
  }finally{session.close()}
}
setTimeout(()=>{throw Error('HTTP/2 timeout')},readers?60000:15000).unref()
check().catch(error=>{console.error(error);process.exit(1)})
