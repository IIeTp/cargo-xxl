// Real MV3 worker, closed shadow tree, trusted mouse events and a disposable C server.
// Run after make all extensions. All shop traffic is answered with local fixtures.
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {execFileSync,spawn}=require('node:child_process');
const {once}=require('node:events');
const {chromium}=require('playwright');
const root=path.resolve(__dirname,'..');
const addon=path.resolve(process.argv[2]||path.join(root,'build/extensions/CargoXXL-Chromium'));
const shop='https://mobile.yangkeduo.com/orders.html';
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const id=i=>'261105-10000000000'+i;
function fixture(updated){
 const orders=[1,2].map(n=>({
  orderSn:id(n),displayAmount:1000*n,orderAmountCent:1000*n,orderAmount:String(10*n),trackingNumber:n===1||updated?'ZTO0000000000'+n:'',
  combinedOrderStatus:n===1||updated?3:2,shippingName:'ZTO',orderTime:1793857200,
  orderGoods:[{goodsName:'Тестовый заказ '+n,spec:'大号',goodsNumber:1,thumbUrl:'https://img.pddpic.com/test/'+n+'.jpg'}]
 }));
 return '<!doctype html><html><meta charset="UTF-8"><title>Контрольный список</title><body>'+
  orders.map(({orderGoods:[g],displayAmount,trackingNumber})=>'<article><p data-test="订单状态">'+(trackingNumber?'运输中':'待发货')+
  '</p><div data-test="商品图片"><img src="'+g.thumbUrl+'"></div><div><p data-test="商品名称">'+g.goodsName+
  '</p><p>×1，'+g.spec+'</p></div><b>实付 ￥'+(displayAmount/100).toFixed(2)+'</b></article>').join('')+
  '<script>window.rawData={ordersStore:{orders:'+JSON.stringify(orders)+'}}</script></body></html>'
}
async function panel(page){
 await page.bringToFront();
 const session=await page.context().newCDPSession(page);
 const nodes=async()=>(await session.send('Accessibility.getFullAXTree')).nodes;
 async function find(name,role='button'){
  let last;
  for(let i=0;i<80;i++){
   last=await nodes();
   const target=last.find(n=>n.role.value===role&&n.name?.value===name);
   if(target)return target;
   await wait(100)
  }
  throw Error('Missing '+name+' · '+last.filter(n=>!n.ignored).map(n=>n.name?.value).filter(Boolean).join(' ').slice(-500))
 }
 async function click(name){
  const node=await find(name);
  const {model}=await session.send('DOM.getBoxModel',{backendNodeId:node.backendDOMNodeId});
  const [x,y,,,right,bottom]=model.border;
  await page.mouse.click((x+right)/2,(y+bottom)/2)
 }
 return {find,click,nodes}
}
async function run(){
 const temp=fs.mkdtempSync(path.join(os.tmpdir(),'cargoxxl-chromium-'));
 let server,ctx;
 try{
  const db=path.join(temp,'test.sqlite3');
  const port=execFileSync('python3',['-c',[
   'import socket,sqlite3,sys',
   'with sqlite3.connect(sys.argv[1]) as db:',
   ' db.executescript(open("schema.sql").read())',
   ' db.execute("INSERT INTO shipment(id,gross,tare,charge,sample) VALUES(1,1000,0,500,?)",("",))',
   'with socket.socket() as sock:',
   ' sock.bind(("127.0.0.1",0))',
   ' print(sock.getsockname()[1])'
  ].join('\n'),db],{cwd:root}).toString().trim();
  const base='http://127.0.0.1:'+port;
  server=spawn('./build/cargo',[db,'public/index.html',port],{cwd:root,stdio:['ignore','pipe','inherit']});
  assert.ok((await once(server.stdout,'data'))[0].toString().includes(base));
  ctx=await chromium.launchPersistentContext(path.join(temp,'profile'),{
   channel:'chromium',headless:true,locale:'ru-RU',viewport:{width:1280,height:910},
   args:['--disable-extensions-except='+addon,'--load-extension='+addon,
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']
  });
  ctx.setDefaultTimeout(7500);
  const errors=[];
  ctx.on('weberror',e=>errors.push(e.error().message));
  let visits=0;
  await ctx.route('**/*',route=>{
   const url=route.request().url();
   if(url===shop)return route.fulfill({contentType:'text/html; charset=utf-8',body:fixture(visits++>0)});
   if(url.startsWith(base+'/')||url.startsWith('chrome-extension://'))return route.continue();
   return route.abort()
  });
  const worker=ctx.serviceWorkers()[0]||await ctx.waitForEvent('serviceworker');
  const ext=new URL('/',worker.url()).href;
  const manifest=await worker.evaluate(()=>chrome.runtime.getManifest());
  assert.equal(manifest.background.service_worker,'worker.js');
  assert.equal(manifest.version,JSON.parse(fs.readFileSync(path.join(addon,'manifest.json'))).version);
  assert.deepEqual(manifest.permissions.sort(),['scripting','storage']);
  console.log('Chromium',ctx.browser().version(),'loaded',manifest.version);
  // A normal web preview does not load Chromium's built-in extension stylesheet.
  async function checkFont(page,selector){
   const value=await page.locator(selector).evaluate(async el=>{
    await document.fonts.ready;
    const style=getComputedStyle(el);
    return {family:style.fontFamily,size:style.fontSize,loaded:[...document.fonts].some(f=>f.family.includes('Cargo XXL UI')&&f.status==='loaded')}
   });
   assert.match(value.family,/^["']?Cargo XXL UI/);
   assert.equal(value.size,'15px');
   assert.equal(value.loaded,true)
  }
  const settings=ctx.pages()[0];
  await settings.goto(ext+manifest.options_ui.page);
  await checkFont(settings,'#server');
  await checkFont(settings,'#save');
  await settings.locator('#server').fill('http://other.invalid');
  await settings.locator('#test').click();
  await settings.waitForSelector('#result[data-status="error"]');
  await settings.locator('#server').fill(base);
  await settings.locator('#save').click();
  await settings.waitForSelector('#result[data-status="ok"]');
  await settings.reload();
  await settings.waitForFunction(base=>document.querySelector('#server').value===base,base);
  const api=async endpoint=>(await ctx.request.get(base+'/api/'+endpoint,{headers:{'X-Cargo':'8777'}})).json();
  const setup=await ctx.request.post(base+'/api/setup',{headers:{'X-Cargo':'8777'},data:{login:'testadmin',password:'only-in-tests-123'}});
  assert.equal(setup.status(),200);
  async function popup(){
   const page=await ctx.newPage();
   await page.goto(ext+manifest.action.default_popup);
   await page.waitForSelector('#state[data-status="ok"]');
   await checkFont(page,'#orders');
   assert.equal(await page.locator('#address').textContent(),base);
   return page
  }
  const launcher=await popup();
  const [app]=await Promise.all([ctx.waitForEvent('page'),launcher.locator('#app').click()]);
  await app.waitForURL(base+'/#orders');
  await app.waitForSelector('#pddInbox[data-space]',{state:'attached'});
  const pop=await popup();
  const [list]=await Promise.all([ctx.waitForEvent('page'),pop.locator('#orders').click()]);
  await list.waitForURL(shop);
  const picker=await panel(list);
  await picker.find('Новые и в пути');
  for(const name of ['Календарь · Дата с','Календарь · Дата по']){
   await picker.click(name);
   await picker.click('Предыдущий месяц');
   await picker.click('Следующий месяц');
   await list.keyboard.press('Escape');
   await picker.find('Найти заказы')
  }
  await list.waitForFunction(()=>[...document.fonts].some(f=>f.family==='Cargo XXL UI'&&f.status==='loaded'));
  await picker.click('Свернуть');
  await picker.find('Cargo XXL');
  const again=await popup();
  await again.getByText('Выбрать заказы',{exact:true}).click();
  await picker.find('Новые и в пути');
  assert.equal(ctx.pages().filter(p=>p.url()===shop).length,1);
  await picker.click('Снять');
  await picker.click('Выбрать все');
  await picker.click('Собрать выбранные');
  await picker.find('Передать в Cargo XXL');
  console.log('PASS settings, server health, popup, account plan, panel, font and selection');
  const control=await ctx.newCDPSession(settings);
  let stopped=false;
  control.on('ServiceWorker.workerVersionUpdated',({versions})=>{
   if(versions.some(v=>v.scriptURL===worker.url()&&v.runningStatus==='stopped'))stopped=true
  });
  await control.send('ServiceWorker.enable');
  await control.send('ServiceWorker.stopAllWorkers');
  for(let i=0;i<60&&!stopped;i++)await wait(50);
  assert.ok(stopped,'worker did not stop');
  await list.reload();
  await picker.click('Cargo XXL');
  await picker.find('Передать в Cargo XXL');
  const [file]=await Promise.all([list.waitForEvent('download'),picker.click('Скачать JSON')]);
  const exported=JSON.parse(fs.readFileSync(await file.path()));
  assert.equal(exported.format,'cargoxxl/pdd-1');
  assert.equal(exported.rows.length,2);
  assert.deepEqual(await settings.evaluate(()=>chrome.storage.local.get(null)),{server:base});
  console.log('PASS tab reuse, JSON export and draft recovery after stopping worker and reloading the order tab');
  const transfer=async picker=>{
   const [review]=await Promise.all([ctx.waitForEvent('page'),picker.click('Передать в Cargo XXL')]);
   await review.waitForURL(base+'/#pdd-import-*');
   await review.locator('#pddRows .pdd-row').first().waitFor();
   return review
  };
  const review=await transfer(picker);
  assert.equal(await review.locator('#pddRows .pdd-row').count(),2);
  assert.equal((await api('state')).orders.length,0);
  const first=review.locator('#pddRows .recipient-picker').first();
  await first.locator('select').selectOption({label:'+ Новый получатель'});
  await first.locator('input').fill('Анна');
  await first.locator('button').click();
  await review.locator('#pddRows select').last().selectOption('Анна');
  async function save(page){
   const [response]=await Promise.all([page.waitForResponse(r=>r.url()===base+'/api/orders'),page.locator('#pddSave').click()]);
   assert.equal(response.status(),200);
   await page.waitForURL(base+'/#orders');
  }
  await save(review);
  const state=await api('state');
  assert.equal(state.orders.length,2);
  assert.equal(state.saved[id(1)].who,'Анна');
  assert.deepEqual(state.orders.map(r=>r[7]).sort((a,b)=>a-b),[1000,2000]);
  assert.equal(state.orders.find(r=>r[1]===id(2))[9],'');
  await picker.find('Cargo XXL');
  console.log('PASS review before write, new recipient, prices, tracking and commit notification');
  await app.close();
  await review.locator('#pddOpen').click();
  const [sync]=await Promise.all([ctx.waitForEvent('page'),review.locator('#syncPdd').click()]);
  await sync.waitForURL(shop);
  const updater=await panel(sync);
  await updater.click('Собрать выбранные');
  const changes=await transfer(updater);
  assert.equal(await changes.locator('#pddRows .pdd-row').count(),1);
  await save(changes);
  const saved=await api('state');
  assert.equal(saved.orders.length,2);
  assert.equal(saved.orders.find(r=>r[1]===id(2))[9],'ZTO00000000002');
  assert.equal(saved.saved[id(2)].who,'Анна');
  await updater.find('Cargo XXL');
  assert.deepEqual(await settings.evaluate(()=>chrome.storage.session.get(null)),{});
  assert.deepEqual(errors,[]);
  console.log('PASS update requested from Cargo, one new tracking number, no duplicate, recipient retained')
 }finally{
  await ctx?.close();
  if(server&&server.exitCode===null){server.kill();await once(server,'exit')}
  fs.rmSync(temp,{recursive:true,force:true})
 }
}
run().catch(error=>{console.error(error);process.exitCode=1});
