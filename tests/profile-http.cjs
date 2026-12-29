// Start an isolated instance for one browser sample. Seeding and setup run
// before navigation so the timed requests go straight to the C server.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {execFileSync,spawn}=require('node:child_process');
const {once}=require('node:events');

// Sample only the child we launched. Its lifetime high-water mark would
// include account setup and password hashing before navigation.
function sampleMemory(pid){
 if(process.platform!=='linux')return;
 const intervalMs=5;
 let samples=0,sampledPeakBytes=0;
 function sample(){
  try{
   const status=fs.readFileSync('/proc/'+pid+'/status','utf8');
   const match=/^VmRSS:\s+(\d+) kB$/m.exec(status);
   if(!match)return;
   const bytes=Number(match[1])*1024;
   samples++;
   sampledPeakBytes=Math.max(sampledPeakBytes,bytes);
   return bytes
  }catch{return}
 }
 const beforeBytes=sample();
 if(!beforeBytes)return;
 const timer=setInterval(sample,intervalMs);
 return ()=>{
  clearInterval(timer);
  const afterBytes=sample();
  return {beforeBytes,sampledPeakBytes,afterBytes,samples,intervalMs}
 }
}

const initialize=`
import socket,sqlite3
with sqlite3.connect("profile.sqlite3") as db:
 db.executescript(open("schema.sql").read())
 db.execute("INSERT INTO shipment(id,gross,tare,charge,sample) VALUES(1,1000,0,500,'')")
with socket.socket() as sock:
 sock.bind(("127.0.0.1",0))
 print(sock.getsockname()[1])
`;

const populate=`
import json,sqlite3,sys
s=json.load(sys.stdin)
with sqlite3.connect("profile.sqlite3") as db:
 db.execute("PRAGMA foreign_keys=ON")
 db.executemany("""INSERT INTO loads(id,name,status,created,closed,delivered,gross,tare,charge)
                   VALUES(?,?,?,?,?,?,?,?,?)""",
                ([l.get(k) for k in ('id','name','status','created','closed','delivered','gross','tare','charge')]
                 for l in s["loads"].values()))
 for row in s["orders"]:
  saved=s["saved"][row[1]]
  db.execute("""INSERT INTO orders(ordered_at,id,title,variant,original,sku,qty,cny,carrier,tracking,image_path,who,cost,currency,grams)
                VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",[*row,saved["who"],saved["cost"],saved["currency"],saved.get("grams")])
 db.executemany("INSERT INTO load_items VALUES(?,?)",s["membership"].items())
 db.executemany("INSERT INTO parcel_arrivals(id,stamp,tracking) VALUES(?,?,?)",
                ((v["id"],v["stamp"],k) for k,v in s.get("arrivals",{}).items()))
 db.executemany("INSERT INTO parcel_statuses VALUES(?,?)",s.get("parcelStatuses",{}).items())
 db.executemany("INSERT INTO pdd_details(order_id,stage,goods_id,sku_id) VALUES(?,?,?,?)",
                ((k,v["stage"],v["goodsId"],v["skuId"]) for k,v in s.get("pdd",{}).items()))
 goods=[(k,v) for k,v in s.get("pdd",{}).items() if "market" in v]
 db.executemany("INSERT INTO market_lines VALUES(:line,:market,:account,:orderId,:lineId)",
                (v for k,v in goods if v["part"]==1))
 db.executemany("INSERT INTO market_allocations VALUES(?,?,?)",
                ((k,v["line"],v["part"]) for k,v in goods))
 # The trigger inherits the first box's title and owner. Restore the
 # individual edits in the fixture after all allocations have been added.
 if goods:
  db.executemany("UPDATE orders SET title=?,variant=?,who=? WHERE id=?",
                 ((r[2],r[3],s["saved"][r[1]]["who"],r[1]) for r in s["orders"] if s["pdd"][r[1]].get("part")==2))
 channels={"pdd":1,"taobao":2,"1688":3,"dewu":6}
 db.executemany("""INSERT INTO bank_operations(id,day,posted,amount,byn,fee,retail,source,copy)
                   VALUES(:id,:date,:posted,:cny,:byn,0,1,:source,:id)""",
                (dict(r,source=channels[r.get("market","pdd")]) for r in s["ledger"]))
 db.executemany("INSERT INTO bank_links VALUES(?,?,?,?)",
                ((k,v["payment"],v["kind"],v["share"]) for k,v in s["bankLinks"].items()))
`;

module.exports=async function startServer(page,root,state,serverTiming){
 const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'cargo-server-'));
 let child,closed;
 async function close(){
  if(child){
   child.kill();
   await closed
  }
  fs.rmSync(cwd,{recursive:true,force:true})
 }
 try{
  fs.copyFileSync(path.resolve(root,'schema.sql'),path.join(cwd,'schema.sql'));
  const port=execFileSync('python3',['-c',initialize],{cwd,encoding:'utf8'}).trim();
  const origin='http://127.0.0.1:'+port;
  const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>!k.startsWith('CARGO_')));
  const executable=path.resolve(root,serverTiming?'build/profile-server':'build/cargo');
  fs.accessSync(executable,fs.constants.X_OK);
  child=spawn(executable,['profile.sqlite3',path.resolve(root,'public/index.html'),port],
   {cwd,env,stdio:['ignore','pipe','inherit']});
  closed=new Promise(resolve=>child.once('close',resolve));
  const started=await Promise.race([once(child.stdout,'data'),once(child,'error'),closed]);
  if(!started?.[0]?.toString().includes(origin+'/'))throw Error('Local server failed to start');
  const setup=await page.request.post(origin+'/api/setup',{headers:{'X-Cargo':'8777'},
   data:{login:'admin',password:'only-in-tests-123'}});
  if(!setup.ok())throw Error('Local setup failed: '+setup.status());
  execFileSync('python3',['-c',populate],{cwd,input:state});
  return {origin,close,sampleMemory:()=>sampleMemory(child.pid)}
 }catch(error){await close();throw error}
};

// page.route pauses every request in Chromium before Playwright checks
// the URL. Match only remote images inside Chromium so loopback navigation
// and API timings do not include a round trip through the test harness.
module.exports.stubImages=async function stubImages(cdp,errors){
 const stats={images:0,localIntercepts:0};
 const body=Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="72" height="72"/>').toString('base64');
 cdp.on('Fetch.requestPaused',({requestId,request,resourceType})=>{
  const url=new URL(request.url);
  if(url.hostname==='127.0.0.1')stats.localIntercepts++;
  if(resourceType!=='Image'||url.hostname!=='img.pddpic.com'){
   errors.push('Unexpected request: '+url.pathname);
   cdp.send('Fetch.failRequest',{requestId,errorReason:'BlockedByClient'}).catch(()=>{});
   return
  }
  stats.images++;
  cdp.send('Fetch.fulfillRequest',{requestId,responseCode:200,
   responseHeaders:[{name:'Content-Type',value:'image/svg+xml'}],body}).catch(error=>errors.push(error.message))
 });
 await cdp.send('Fetch.enable',{patterns:[{urlPattern:'https://*',requestStage:'Request'}]});
 return stats
};
