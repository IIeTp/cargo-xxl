// Real browser uploads to an isolated loopback server. Include any reload
// and the first rendered result, even if the submitting document is gone.
const path=require('node:path');
const fs=require('node:fs');
const {execFileSync}=require('node:child_process');
const {profileState,sourceFor}=require('./profile-app.cjs');
const startServer=require('./profile-http.cjs');
const {headerPhases}=require('./profile-timing.cjs');

function fixture(n){
 const state=profileState(n,true);
 const buffer=execFileSync('python3',['-c',[
  'import json,sys',
  'from profile_statement import line,statement_pdf',
  'sys.stdout.buffer.write(statement_pdf(*(line(r) for r in json.load(sys.stdin)),inline=True))'
 ].join('\n')],{cwd:__dirname,input:JSON.stringify(state.ledger),maxBuffer:4194304});
 state.ledger=[];state.bankLinks={};
 for(const saved of Object.values(state.saved))Object.assign(saved,{cost:null,currency:null});
 return {state:JSON.stringify(state),file:{name:'synthetic.pdf',mimeType:'application/pdf',buffer}}
}

function buttons(root){
 const html=fs.readFileSync(path.join(root,'public/index.html'),'utf8');
 const map=path.join(root,'build/page-sources.json');
 if(!fs.existsSync(map))return {};
 const lookup=sourceFor(html,JSON.parse(fs.readFileSync(map,'utf8')));
 const lines=html.split('\n'),sites={};
 for(const button of ['pickStatement','ledgerAdd']){
  const index=lines.findIndex(line=>line.includes("$('"+button+"').onclick"));
  if(index>=0)sites[button]=lookup(index)
 }
 return sites
}

// Keep the clock in the page. Waiting for the automation client to see
// the response before starting a frame timer can add several frames.
function uploadClock(sites){
 const now=()=>performance.timeOrigin+performance.now();
 let button,clicked,chooser,parsed;
 document.addEventListener('click',event=>{
  if(event.target.id==='statementFile'){
   chooser={button,ms:performance.now()-clicked,...sites[button],
    manual:!document.getElementById('manualBank').hidden};
   return
  }
  button=event.target.closest('button')?.id;
  clicked=performance.now()
 },true);
 const read=Response.prototype.json;
 Response.prototype.json=function(){
  const pending=read.call(this);
  if(this.url!==location.origin+'/api/state')return pending;
  return pending.then(data=>{parsed=now();return data})
 };
 function observe(record,reloaded){
  const main=document.querySelector('main'),notice=document.getElementById('notice');
  const prefix=record.chooser.button==='ledgerAdd'?'Новых операций нет':'Добавлено операций';
  const ready=new MutationObserver(check);
  function check(){
   if(main.inert||!notice.textContent.startsWith(prefix)||document.getElementById('statement').hidden)return;
   ready.disconnect();
   const timeline={noticeMs:now()-record.start};
   if(reloaded){
    const offset=performance.timeOrigin-record.start;
    const [nav]=performance.getEntriesByType('navigation');
    timeline.navigationMs=offset;
    timeline.documentEndMs=offset+nav.responseEnd;
    const [state]=performance.getEntriesByName(location.origin+'/api/state');
    if(state)timeline.state={startMs:offset+state.startTime,firstByteMs:offset+state.responseStart,
     endMs:offset+state.responseEnd,parsedMs:parsed-record.start}
   }
   sessionStorage.removeItem('uploadProfile');
   requestAnimationFrame(()=>requestAnimationFrame(()=>{
    window.uploadResult={totalMs:now()-record.start,chooser:record.chooser,timeline}
   }))
  }
  ready.observe(notice,{childList:true});
  ready.observe(main,{attributes:true,attributeFilter:['inert']});
  if(reloaded)check()
 }
 document.addEventListener('change',event=>{
  if(event.target.id!=='statementFile')return;
  window.uploadResult=null;
  const record={start:now(),chooser};
  sessionStorage.uploadProfile=JSON.stringify(record);
  observe(record,false)
 },true);
 document.addEventListener('DOMContentLoaded',()=>{
  if(sessionStorage.uploadProfile)observe(JSON.parse(sessionStorage.uploadProfile),true)
 })
}

async function serverPhases(response){
 return headerPhases(await response.headerValues('Server-Timing'))
}

async function upload(page,origin,file,replay,n){
 const responses=[];
 const collect=res=>{
  if(res.url()===origin+'/api/state'||res.request().isNavigationRequest())responses.push(res)
 };
 page.on('response',collect);
 try{
  const [dialog]=await Promise.all([page.waitForEvent('filechooser'),
   page.locator(replay?'#ledgerAdd':'#pickStatement').click()]);
  const [bank]=await Promise.all([page.waitForResponse(origin+'/api/bank'),dialog.setFiles(file)]);
  if(!bank.ok())throw Error('Statement upload failed: '+bank.status());
  const server=await serverPhases(bank);
  await page.waitForFunction(()=>window.uploadResult&&document.querySelector('#statement')?.checkVisibility());
  const result=await page.evaluate(()=>{
   // The upload response body can be discarded during navigation. Verify
   // the actual count shown by the page after the import instead.
   const notice=document.querySelector('#notice').textContent;
   const added=notice.startsWith('Новых операций нет')?0:Number(notice.match(/Добавлено операций · (\d+)/)?.[1]);
   return {...window.uploadResult,added,links:Number(document.querySelector('#filterMatch .tab-count').textContent)}
  });
  if(result.added!==(replay?0:n))throw Error('Unexpected operation count: '+result.added);
  if(result.links!==n)throw Error('Unexpected matched count: '+result.links);
  const reads=responses.filter(res=>res.url()===origin+'/api/state');
  const stateBytes=reads.reduce((sum,res)=>sum+Number(res.headers()['content-length']),0);
  const {requestStart,responseEnd}=bank.request().timing();
  if(requestStart<0||responseEnd<requestStart||!Number.isFinite(stateBytes))throw Error('Missing HTTP metrics');
  return {...result,requestMs:responseEnd-requestStart,documents:responses.length-reads.length,
   stateReads:reads.length,stateBytes,server,stateServer:await Promise.all(reads.map(serverPhases))}
 }finally{page.off('response',collect)}
}

async function bench(browser,root,{n=2000,runs=5,serverTiming=false}={}){
 if(!Number.isInteger(n)||n<1||n>10000||!Number.isInteger(runs)||runs<1)throw Error('Invalid sample size');
 const {state,file}=fixture(n);
 const sites=buttons(root);
 const actions={import:{samples:[]},replay:{samples:[]}};
 for(let i=-1;i<runs;i++){
  const page=await browser.newPage({locale:'ru-RU',timezoneId:'Europe/Minsk'});
  const errors=[];
  page.on('pageerror',err=>errors.push(err.message));
  let server;
  try{
   server=await startServer(page,root,state,serverTiming);
   await startServer.stubImages(await page.context().newCDPSession(page),errors);
   await page.addInitScript(uploadClock,sites);
   await page.goto(server.origin+'/#statement');
   await page.waitForSelector('main:not([inert]) #pickStatement');
   for(const [name,action] of Object.entries(actions)){
    const sample=await upload(page,server.origin,file,name==='replay',n);
    if(errors.length)throw Error(errors.join('\n'));
    if(i>=0)action.samples.push(sample)
   }
  }finally{await page.close();await server?.close()}
 }
 for(const action of Object.values(actions)){
  const times=action.samples.map(s=>s.totalMs).sort((a,b)=>a-b);
  action.medianMs=(times[Math.floor((runs-1)/2)]+times[Math.floor(runs/2)])/2
 }
 return {root,n,runs,pdfBytes:file.buffer.length,actions}
}

module.exports={bench,serverPhases};
if(require.main===module)(async()=>{
 const browser=await require('playwright').chromium.launch();
 try{
  const roots=process.argv.length>2?process.argv.slice(2):[path.resolve(__dirname,'..')];
  for(const root of roots)console.log(JSON.stringify(await bench(browser,root,{
   n:Number(process.env.CARGO_ORDERS||2000),runs:Number(process.env.CARGO_RUNS||5),
   serverTiming:process.env.CARGO_SERVER_TIMING==='1'
  })))
 }finally{await browser.close()}
})().catch(err=>{console.error(err);process.exitCode=1});
