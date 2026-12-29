// Run against the built app with local fixtures only. No account or real purchases.
const {chromium,firefox}=require('playwright');
const assert=require('node:assert/strict');
const path=require('node:path');
const origin='http://127.0.0.1:18770';
const html=path.resolve(__dirname,'../public/index.html');
function example(){
 const day='2024-01-31';
 const state={version:1,account:{login:'demo',space:'a'.repeat(24)},orders:[],saved:{},ledger:[],pdd:{},bankLinks:{},delivery:{},payments:[],recipients:['Тест А'],
  membership:{},loads:{1:{id:1,name:'11-16-TEST-2',status:'open',created:day+' 10:11:12',gross:1000,tare:100,charge:900,localCharge:150}}};
 state.loads[1].waybill={number:'01-31-TEST-1',date:'01.31',pieces:1,gross:1000,volume:10,density:10000,
  rate:350,packing:100,value:2000,insurancePct:300,insurance:60,landing:10,advance:0,discount:0,vat:0,inspection:0,total:520};
 const add=(i,title,payment,cny,share,kind,stage='completed')=>{
  const id='240131-'+String(10000000000000+i);
  state.orders.push([day+' 14:29:00',id,title,'Кремовый, размер L','PDD','',1,cny,'',i===2?'':'TRACK000'+i,'demo/'+i+'.png']);
  state.saved[id]={cost:share,currency:'BYN',who:i===0?'Тест А':''};
  state.pdd[id]={stage};state.bankLinks[id]={payment,kind,share};
  if(i<2)state.membership[id]=1;
  if(i<2)state.pdd[id].goodsId=String(900000000101+i);
  if(i===1)state.saved[id].grams=300;
  if(i===13)state.saved[id].grams=215
 };
 const debit=(id,cny,byn)=>state.ledger.push({id,date:day,posted:'2024-02-01',cny:-cny,byn:-byn,pdd:true,retail:true});
 debit(1,2000,901);
 add(0,'Кубик синий',1,1000,451,'split');
 add(1,'Кубик зелёный',1,1000,450,'split');
 debit(2,1200,550);add(2,'Пирамидки',2,1200,550,'exact','refunded');
 state.ledger.push({id:3,date:'2024-02-05',posted:'2024-02-06',byn:530,cny:1200,pdd:true,retail:false,refundOf:2});
 for(let i=4;i<23;i++){
  debit(i,1500,700);add(i,i===4?'Длинное название '+'А'.repeat(90):'Товар '+i,i,1500,700,'exact')
 }
 return state
}
async function checkDetailType(dialog,selectors){
 const sizes=await dialog.evaluate((node,fields)=>fields.map(selector=>parseFloat(getComputedStyle(node.querySelector(selector)).fontSize)),selectors);
 assert.deepEqual(sizes,[24,33,17,17])
}
async function checkRecipient(browser,engine){
 const p=await browser.newPage({viewport:{width:390,height:844},hasTouch:true});
 const errors=[],requests=[];
 p.on('pageerror',e=>errors.push(e.message));
 p.setDefaultTimeout(5000);
 const items=[
  {title:'Лампа',variant:'Латунь',photo:'demo/0.png',goodsId:'9007199254740993',qty:1,grams:420,cost:1000,delivery:250,cny:2200,status:'arrived'},
  {title:'Чашки',variant:'Белые',photo:'demo/1.png',qty:2,grams:null,cost:550,delivery:390,cny:1200,status:'transit'},
  {title:'Плед',goodsId:'1234&test=4',qty:1,grams:400,delivery:null,cost:450,cny:990,status:'returned'}
 ];
 const loads={};
 await p.route('**/*',r=>{
  const req=r.request(),url=new URL(req.url());
  if(url.hostname==='img.pddpic.com')return r.fulfill({contentType:'image/svg+xml',body:'<svg xmlns="http://www.w3.org/2000/svg" width="72" height="72"/>'});
  if(url.origin===origin&&url.pathname==='/')return r.fulfill({path:html,contentType:'text/html; charset=utf-8'});
  requests.push(url.pathname);
  if(url.origin===origin&&url.pathname==='/api/report'){
   assert.deepEqual(req.postDataJSON(),{token:'example'});
   return r.fulfill({json:{name:'Тест',items,paid:500,loads}})
  }
  return r.abort()
 });
 try{
  await p.goto(origin+'/#recipient-example');
  const cards=p.locator('#myItems .my-item'),dialog=p.locator('#reportItem'),zoom=p.locator('#reportMagnified');
  await cards.first().waitFor();
  assert.equal(await cards.count(),3);
  assert.match(await p.locator('#myBalance').innerText(),/13,00 BYN/);
  assert.match(await cards.first().innerText(),/12,50 BYN/);
  assert.ok(await cards.first().locator('.delivery-truck').isVisible());
  assert.equal(await cards.first().locator('.cardcost strong:visible').count(),1);
  assert.ok(await cards.first().locator('.shipped-price small').isHidden());
  assert.ok(await cards.first().locator('.shipped-price strong').evaluate(n=>n.scrollWidth<=n.clientWidth+1));
  assert.equal(await cards.nth(1).locator('.delivery-truck').count(),0);
  const a=await cards.first().locator('.photo').boundingBox(),b=await cards.nth(1).locator('.photo').boundingBox();
  assert.ok(Math.abs(a.width*4/3-a.height)<1&&a.y===b.y&&b.x-a.width<5);
  await cards.first().locator('.recipient-title').tap();await dialog.waitFor();
  assert.equal(await dialog.locator('input,select,textarea').count(),0);
  assert.equal(await p.locator('#reportTitle').innerText(),'Лампа');
  await checkDetailType(dialog,['#reportTitle','#reportPrice strong','#reportVariant','#reportWeight']);
  assert.equal(await p.locator('#reportWeight').innerText(),'420 г');
  const product=dialog.locator('#reportProductLink');
  assert.ok(await product.isVisible());
  assert.equal(await product.getAttribute('href'),'https://mobile.yangkeduo.com/goods.html?goods_id=9007199254740993');
  assert.equal(await product.getAttribute('target'),'_blank');
  assert.match(await product.getAttribute('rel'),/noopener noreferrer/);
  assert.match(await p.locator('#reportBreakdown').textContent(),/Товар 10,00 BYN.*Доставка 2,50 BYN/);
  assert.equal((await p.locator('#reportPicture').boundingBox()).height,422);
  await p.locator('#reportPicture').tap();await zoom.waitFor();
  await p.goBack();await zoom.waitFor({state:'hidden'});assert.ok(await dialog.isVisible());
  await p.locator('#reportNext').tap();
  assert.equal(await p.locator('#reportTitle').innerText(),'Чашки');
  assert.ok(await product.isHidden());
  assert.equal(await product.getAttribute('href'),null);
  assert.equal(await p.locator('#reportQty').innerText(),'2 шт.');
  assert.equal(await p.locator('#reportWeight').innerText(),'Нет данных');
  assert.equal(await p.locator('#reportBreakdown').innerText(),'Цена не окончательная');
  assert.doesNotMatch(await dialog.innerText(),/9,40 BYN|3,90 BYN/);
  await p.goBack();await dialog.waitFor({state:'hidden'});
  await p.setViewportSize({width:320,height:710});
  await cards.last().locator('.photo').tap();await dialog.waitFor();
  assert.equal(await p.locator('#reportBreakdown').innerText(),'Не входит в долг');
  assert.ok(await p.locator('#reportPicture').isDisabled());
  assert.ok(await product.isHidden());
  assert.equal(await product.getAttribute('href'),null);
  assert.ok(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth));
  await p.locator('#leaveReportItem').tap();await dialog.waitFor({state:'hidden'});
  await cards.first().press('Enter');await dialog.waitFor();
  await p.locator('#reportPicture').tap();await zoom.waitFor();
  await p.locator('#closeReportPhoto').tap();await zoom.waitFor({state:'hidden'});
  await p.keyboard.press('Escape');await dialog.waitFor({state:'hidden'});
  await p.locator('#myToggle').tap();await p.locator('#myWeightButton').tap();
  await p.locator('#orderOptions [data-value="unknown"]').tap();
  assert.equal(await cards.count(),1);
  assert.equal(await p.locator('#myCount').innerText(),'1 из 3');
  assert.ok(await p.locator('#myFilters').isVisible());
  assert.ok(!await p.locator('#myItems').evaluate(n=>n.classList.contains('one-purchase')));
  assert.match(await p.locator('#myBalance').innerText(),/13,00 BYN/);
  await cards.first().tap();await dialog.waitFor();
  assert.equal(await p.locator('#reportTitle').innerText(),'Чашки');
  assert.equal(await p.locator('#reportStep').innerText(),'1 из 1');
  await p.locator('#leaveReportItem').tap();await dialog.waitFor({state:'hidden'});
  await p.locator('#myResetFilters').tap();
  assert.equal(await cards.count(),3);
  assert.equal(await p.locator('#myCount').innerText(),'3');
  assert.deepEqual(requests,['/api/report']);
  // Direct links carry the selection only in the fragment. Closing the
  // newest load falls back by close time, even if an older load has a higher id.
  items[0].load=7;items[1].load=2;
  loads[7]={id:7,name:'Архив',status:'delivered',closed:'2026-03-07 17:00:00'};
  loads[2]={id:2,name:'Весна',status:'open',closed:null};
  await p.goto(origin+'/?direct#recipient-example?load=7');
  await cards.first().waitFor();
  assert.equal(await cards.count(),1);
  assert.match(await cards.first().textContent(),/Лампа/);
  await p.locator('#myScope [data-scope="current"]').click();
  assert.equal(await cards.count(),1);
  assert.match(await cards.first().textContent(),/Чашки/);
  assert.match(await p.locator('#myBalance').textContent(),/13,00 BYN/);
  loads[2].status='closed';loads[2].closed='2026-04-04 10:00:00';
  await p.reload();await cards.first().waitFor();
  assert.equal(await p.locator('#myPeriod').textContent(),'Последний приход · Весна');
  assert.equal(await cards.count(),1);
  await p.goto(origin+'/?removed#recipient-example?load=44');
  await p.locator('#myItems').waitFor();
  assert.equal(await cards.count(),0);
  await p.locator('#myScope [data-scope="all"]').click();
  assert.equal(await cards.count(),3);
  assert.ok(requests.every(path=>path==='/api/report'));
  assert.deepEqual(errors,[]);
  console.log('PASS',engine.name(),'recipient-only gallery, measured price, read-only details, photo and Back')
 }finally{await p.close()}
}
async function checkShops(browser){
 const p=await browser.newPage({viewport:{width:1280,height:940},hasTouch:true});
 const state=example(),errors=[];
 p.setDefaultTimeout(5000);
 p.on('pageerror',error=>errors.push(error.message));
 for(const [market,prefix] of [['1688','a8'],['taobao','tb']]){
  const id=prefix+'-'+'e'.repeat(32);
  state.orders.push(['2026-03-09 16:04:23',id,'Тест '+market,'L','商品','',1,799,'ZTO','','https://cbu01.alicdn.com/demo.jpg']);
  state.pdd[id]={market,orderId:'9033997766',account:'demo',lineId:'81928',goodsId:'123456789',line:id,parts:1,part:1};
  state.saved[id]={who:''}
 }
 await p.route('**/*',r=>{
  const u=new URL(r.request().url());
  if(u.origin===origin&&u.pathname==='/')return r.fulfill({path:html,contentType:'text/html; charset=utf-8'});
  if(u.origin===origin&&u.pathname==='/api/state')return r.fulfill({json:state});
  if(['img.pddpic.com','cbu01.alicdn.com'].includes(u.hostname))return r.fulfill({contentType:'image/svg+xml',body:'<svg xmlns="http://www.w3.org/2000/svg" width="72" height="72"/>'});
  return r.abort()
 });
 try{
  await p.goto(origin+'/#orders');
  for(const [market,title,link] of [
   ['1688','1688','https://detail.1688.com/offer/123456789.html'],
   ['taobao','Taobao','https://item.taobao.com/item.htm?id=123456789']
  ]){
   if(market==='taobao'){
    await p.setViewportSize({width:390,height:844});
    await p.locator('#toggleFilters').click()
   }
   await p.locator('#shopFilterButton').click();
   await p.locator('#orderOptions [data-value="'+market+'"]').click();
   const cards=p.locator('#rows .card:visible');
   assert.equal(await cards.count(),1);
   await cards.first().locator('.photo').click();await p.locator('#orderView').waitFor();
   assert.equal(await p.locator('#productLink').getAttribute('href'),link);
   assert.match(await p.locator('#productLink').innerText(),new RegExp(title));
   assert.match(await p.locator('#numberCopy').innerText(),/9033997766/);
   await p.keyboard.press('Escape');await p.locator('#orderView').waitFor({state:'hidden'})
  }
  assert.deepEqual(errors,[])
 }finally{await p.close()}
}
async function check(engine){
 const browser=await engine.launch();
 try{
  await checkRecipient(browser,engine);
  await checkShops(browser);
  const p=await browser.newPage({viewport:{width:1440,height:940},hasTouch:true});
  p.setDefaultTimeout(4000);
  const errors=[],edits=[],writes=[];
  p.on('pageerror',e=>errors.push(e.message));
  await p.route('**/*',r=>{
   const req=r.request(),url=new URL(req.url());
   if(req.method()==='POST'&&url.origin===origin&&url.pathname==='/api/translation'){
    edits.push(req.postDataJSON());return r.fulfill({json:{version:2}})
   }
   if(req.method()==='PUT'&&url.origin===origin&&url.pathname==='/api/state'){
    writes.push(req.postDataJSON());
    if(writes.length===1)return r.fulfill({status:422});
    return r.fulfill({json:{version:3,delivery:{'240131-10000000000001':300}}})
   }
   if(req.method()==='GET'){
    if(url.origin===origin&&url.pathname==='/')return r.fulfill({path:html,contentType:'text/html; charset=utf-8'});
    if(url.origin===origin&&url.pathname==='/api/state')return r.fulfill({json:example()});
    if(url.hostname==='img.pddpic.com'){
     if(url.pathname==='/demo/4.png')return r.abort();
     return r.fulfill({contentType:'image/svg+xml',body:'<svg xmlns="http://www.w3.org/2000/svg" width="72" height="72"><circle cx="36" cy="36" r="20" fill="#af602d"/></svg>'})
    }
   }
   errors.push(req.method()+' '+url.pathname);return r.abort()
  });
  const el=id=>p.locator('#'+id),rows=p.locator('.ledger-item:visible'),query=el('ledgerSearch');
  const dialog=el('orderView');
  // Firefox hides the dialog before dispatching close, which restores the fields and list position.
  async function closed(){
   await dialog.waitFor({state:'hidden'});
   await p.waitForFunction(()=>!document.querySelector('#detailFields .order-fields'))
  }
  const close=async()=>{await el('closeOrder').click();await closed()};
  const settledScroll=()=>p.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(scrollY+document.getElementById("pageScroll").scrollTop)))));
  const title=async text=>{await dialog.waitFor();assert.equal(await el('detailTitle').textContent(),text)};
  await p.goto(origin+'/#statement');
  await rows.first().waitFor();
  assert.equal(await rows.count(),22);
  await el('ledgerPersonButton').click();
  await p.locator('#orderOptions [data-value="Тест А"]').click();
  assert.equal(await rows.count(),2,'keep both shares even when only one recipient matches');
  assert.equal(await el('filterMatch').textContent(),'Сопоставлены 1');
  await el('ledgerChinaButton').click();
  await p.locator('#orderOptions [data-value="pending"]').click();
  assert.equal(await rows.count(),0);
  await el('ledgerResetFilters').click();
  assert.equal(await rows.count(),22);
  assert.match(await p.locator('.ledger-batch').innerText(),/9,01 BYN · 20,00 ¥/);
  assert.equal(await rows.first().locator('.ledger-amount b').innerText(),'−4,51 BYN');
  assert.equal(await rows.nth(1).locator('.ledger-amount b').innerText(),'−4,50 BYN');
  await rows.nth(3).locator('.ledger-placeholder').waitFor();
  for(const key of ['Тест А','test-2','TRACK0000','кубик','20.00']){
   await query.fill(key);
   assert.equal(await rows.count(),2,key)
  }
  await rows.first().locator('img').click();await title('Кубик синий');
  const product=el('productLink');
  assert.ok(await product.isVisible());
  assert.equal(await product.getAttribute('href'),'https://mobile.yangkeduo.com/goods.html?goods_id=900000000101');
  assert.equal(await product.getAttribute('target'),'_blank');
  assert.match(await product.getAttribute('rel'),/noreferrer/);
  assert.ok(await dialog.locator('.finalPrice').isHidden());
  assert.ok(await dialog.locator('.weight-details').isHidden());
  assert.equal(await el('detailWeight').innerText(),'Нет данных');
  assert.equal(await el('detailHint').innerText(),'Цена не окончательная');
  assert.equal(await el('detailPrice').locator('strong').textContent(),'4,51 BYN');
  assert.equal(await el('detailPrice').locator('span').innerText(),'10,00 ¥');
  assert.doesNotMatch(await dialog.innerText(),/10,51 BYN|6,00 BYN/);
  assert.equal(await el('detailStep').innerText(),'1 из 2');
  await el('detailZoom').click();await el('photoLarge').click();
  await el('photoView').waitFor({state:'hidden'});
  await el('nextOrder').click();await title('Кубик зелёный');
  assert.equal(await product.getAttribute('href'),'https://mobile.yangkeduo.com/goods.html?goods_id=900000000102');
  assert.equal(await el('detailPrice').locator('strong').textContent(),'7,50 BYN');
  assert.equal(await el('detailWeight').innerText(),'300 г');
  assert.match(await el('detailHint').textContent(),/Товар 4,50 BYN.*Доставка 3,00 BYN/);
  assert.match(await dialog.locator('.payment-value').innerText(),/4,50 BYN/);
  await p.keyboard.press('ArrowLeft');await title('Кубик синий');
  await close();assert.equal(await query.inputValue(),'20.00');
  await rows.nth(1).focus();await p.keyboard.press('Enter');await title('Кубик зелёный');
  await p.keyboard.press('Escape');await closed();
  assert.equal(await rows.nth(1).evaluate(e=>e===document.activeElement),true);
  await query.fill('');await rows.nth(12).evaluate(e=>e.scrollIntoView({block:'center'}));
  const before=await settledScroll();
  await rows.nth(12).locator('.ledger-amount').click();await title('Товар 13');
  assert.ok(await product.isHidden());
  assert.equal(await product.getAttribute('href'),null);
  assert.ok(await el('shopLabel').isVisible());
  assert.equal(await el('detailWeight').innerText(),'215 г');
  assert.equal(await el('detailHint').innerText(),'Доставка ещё не рассчитана');
  assert.equal(await el('detailPrice').locator('span').innerText(),'15,00 ¥');
  await close();const after=await settledScroll();
  assert.ok(Math.abs(after-before)<2,JSON.stringify({engine:engine.name(),before,after}));
  await el('filterRefund').click();
  assert.equal(await rows.count(),1);
  await rows.first().locator('img').tap();await title('Пирамидки');
  assert.equal(await el('detailStep').innerText(),'1 из 1');
  assert.ok(await el('nextOrder').isDisabled());
  assert.match(await dialog.innerText(),/Разница −0,20 BYN/);
  await close();assert.equal(await el('filterRefund').getAttribute('aria-pressed'),'true');
  await el('filterAll').click();await query.fill('пирамидки');
  assert.equal(await rows.count(),2);
  await rows.last().click();await title('Пирамидки');assert.ok(await el('nextOrder').isDisabled());await close();
  await query.fill('');await el('filterMatch').click();
  for(const width of [1440,1024,768,390,320]){
   await p.setViewportSize({width,height:844});
   await rows.first().scrollIntoViewIfNeeded();
   await settledScroll();
   const geometry=await el('statementRows').evaluate(grid=>{
    const cards=[...grid.querySelectorAll('.ledger-item')];
    const boxes=()=>cards.map(card=>{
     const {x,y,width,height}=card.getBoundingClientRect();
     return [x,y,width,height]
    });
    const painted=boxes(),band=grid.querySelector('.ledger-batch');
    const {left,right,bottom}=band.getBoundingClientRect();
    const parts=[...grid.querySelectorAll('.gallery-group')];
    const background=getComputedStyle(parts[0],'::before').backgroundColor;
    const rounded=parts.every(part=>{
     const surface=getComputedStyle(part.querySelector('.ledger-item'),'::before');
     return parseFloat(surface.borderBottomLeftRadius)>0&&parseFloat(surface.bottom)===band.offsetHeight
    });
    const columns=getComputedStyle(grid).gridTemplateColumns.split(' ').length;
    const fits=band.scrollWidth<=band.clientWidth+1;
    band.hidden=true;
    for(const part of parts)part.classList.remove('gallery-group');
    const plain=boxes();
    for(const part of parts)part.classList.add('gallery-group');
    band.hidden=false;
    return {painted,plain,columns,left,right,bottom,background,fits,rounded}
   });
   const {painted,plain,columns,left,right,bottom,background,fits}=geometry;
   assert.deepEqual(painted,plain,'Background must not move any card at '+width);
   assert.ok(geometry.rounded,'Rounded card surfaces must end at the payment band');
   assert.notEqual(background,'rgba(0, 0, 0, 0)');
   assert.ok(fits&&Math.abs(left-painted[0][0])<1&&Math.abs(right-painted[1][0]-painted[1][2])<1);
   assert.ok(Math.abs(bottom-painted[0][1]-painted[0][3])<1,'Total stays inside the card');
   assert.equal(painted[2][1]===painted[0][1],columns>=3,'Use every available column');
   if(process.env.GITHUB_EVENT_NAME==='pull_request'&&[1440,390].includes(width))
    await p.screenshot({path:'/tmp/parcel-tour/ledger-'+engine.name()+'-'+width+'.png'});
   const fit=await p.evaluate(()=>[document.documentElement,document.getElementById('statementRows'),...document.querySelectorAll('.ledger-item>span')].every(e=>e.scrollWidth<=e.clientWidth+1));
   assert.ok(fit,engine.name()+' '+width);
   const widths=await rows.evaluateAll(nodes=>nodes.slice(0,3).map(n=>n.getBoundingClientRect().width));
   assert.ok(Math.max(...widths)-Math.min(...widths)<1,JSON.stringify({width,widths}));
   if(process.env.LEDGER_SHOTS)await rows.first().screenshot({path:path.join(process.env.LEDGER_SHOTS,engine.name()+'-'+width+'.png')});
   await rows.nth(1).tap({position:{x:4,y:7}});await title('Кубик зелёный');
   assert.ok(await dialog.evaluate(d=>d.scrollWidth<=d.clientWidth+1),'detail '+width);
   if(width===390)await checkDetailType(dialog,['#detailTitle','#detailPrice strong','#detailVariant','#detailWeight']);
   assert.equal(await el('detailPrice').locator('strong').textContent(),'7,50 BYN');
   assert.equal(await el('detailPrice').locator('span').innerText(),'10,00 ¥');
   assert.ok(await el('detailPrice').isVisible());
   const recipient=await el('detailOwner').boundingBox(),picture=await el('detailZoom').boundingBox();
   assert.ok(recipient.x>picture.x&&recipient.x+recipient.width<picture.x+picture.width&&
    recipient.y>picture.y+picture.height/2&&recipient.y+recipient.height<picture.y+picture.height);
   if(width<=390){
    assert.ok(await el('numberCopy').evaluate(b=>b.offsetHeight<1.6*parseFloat(getComputedStyle(b).lineHeight)),'wrapped order ID at '+width);
    assert.ok(await dialog.locator('.price-edit summary').evaluate(s=>Math.abs(s.offsetWidth-s.parentElement.clientWidth)<=1),'payment width');
    const hero=await el('detailZoom').boundingBox();
    assert.ok(hero.x===0&&hero.y===0&&hero.width===width&&hero.height===422,JSON.stringify(hero));
    assert.equal(await el('detailZoom').locator('img').evaluate(i=>getComputedStyle(i).objectFit),'cover');
    assert.equal(await el('photoLarge').evaluate(i=>getComputedStyle(i).objectFit),'contain');
    await dialog.evaluate(d=>d.scrollTop=d.scrollHeight);
    assert.ok(await dialog.evaluate(d=>d.scrollTop>0&&d.clientWidth===innerWidth));
    assert.ok((await el('closeOrder').boundingBox()).y>=0);
    if(process.env.GITHUB_EVENT_NAME==='pull_request')await p.screenshot({path:'/tmp/parcel-tour/order-'+engine.name()+'-'+width+'-bottom.png'});
    await dialog.evaluate(d=>d.scrollTop=0)
   }
   if(process.env.GITHUB_EVENT_NAME==='pull_request')await p.screenshot({path:'/tmp/parcel-tour/order-'+engine.name()+'-'+width+'.png'});
   await close()
  }
  await el('goOrders').click();
  const cards=p.locator('#rows .card:visible');
  const unweighed=cards.filter({hasText:'Кубик синий'}),measured=cards.filter({hasText:'Кубик зелёный'});
  assert.ok(await unweighed.locator('.cardcost>div:last-child').isHidden());
  assert.match(await measured.locator('.cardcost').innerText(),/7,50 BYN/);
  const footerTop=card=>card.locator('.card-end').evaluate(x=>x.getBoundingClientRect().top);
  assert.ok(Math.abs(await footerTop(unweighed)-await footerTop(measured))<1);
  await p.locator('#rows .card:visible .photo').first().click();
  assert.equal(await el('detailStep').innerText(),'1 из 21');await close();
  await p.setViewportSize({width:390,height:844});
  await el('orderSearch').fill('товар');
  await el('orderSearch').blur(); // Finish caret scrolling before moving to the target card.
  const cover=cards.nth(8).locator('.photo'),photo=el('photoView'),url=p.url();
  await cover.evaluate(e=>e.scrollIntoView({block:'center',behavior:'instant'}));
  const listY=await settledScroll();
  assert.ok(listY>0);
  await cover.tap();await dialog.waitFor();
  // Deliberately move the underlying page before paging the viewer. Back should
  // restore the original location even when native history restoration differs.
  await p.evaluate(()=>document.getElementById('pageScroll').scrollBy(0,40));
  await el('nextOrder').tap();
  const selected=await el('detailTitle').innerText();
  await el('detailZoom').tap();await photo.waitFor();
  assert.equal(p.url(),url);
  await p.goBack();await photo.waitFor({state:'hidden'});await title(selected);
  await p.goBack();await closed();
  assert.equal(p.url(),url);
  assert.equal(await el('orderSearch').inputValue(),'товар');
  const restoredY=await settledScroll();
  assert.ok(Math.abs(restoredY-listY)<2,'gallery scroll '+listY+' → '+restoredY);
  await p.goForward();await title(selected);
  await p.goForward();await photo.waitFor();
  await el('photoLarge').tap();await photo.waitFor({state:'hidden'});await title(selected);
  await el('detailStatus').tap();await el('parcelDialog').waitFor();
  await p.goBack();await el('parcelDialog').waitFor({state:'hidden'});await title(selected);
  await close();assert.equal(await p.evaluate(()=>history.state?.panel),undefined);
  await el('orderSearch').fill('Длинное название');
  await cards.first().locator('.photo').tap();await dialog.waitFor();
  await el('detailZoom').locator('span').waitFor();
  assert.ok(await el('detailZoom').isDisabled());
  await el('detailOwner').tap();
  await el('ownerSheet').waitFor();
  await p.goBack();await el('ownerSheet').waitFor({state:'hidden'});
  assert.ok(await dialog.evaluate(d=>d.scrollWidth<=d.clientWidth+1));
  if(process.env.GITHUB_EVENT_NAME==='pull_request')await p.screenshot({path:'/tmp/parcel-tour/missing-'+engine.name()+'.png'});
  await p.goBack();await dialog.waitFor({state:'hidden'});
  await el('orderSearch').fill('Кубик синий');
  await cards.first().locator('.photo').tap();await dialog.waitFor();
  assert.ok(await el('detailZoom').isEnabled());
  await el('detailZoom').tap();await photo.waitFor();
  await p.keyboard.press('Escape');await photo.waitFor({state:'hidden'});await title('Кубик синий');
  await el('editOrder').tap();await el('itemEditor').waitFor();
  assert.equal(await el('sourceTitle').innerText(),'PDD');
  assert.equal(await el('nameDraft').inputValue(),'Кубик синий');
  if(process.env.GITHUB_EVENT_NAME==='pull_request')await p.screenshot({path:'/tmp/parcel-tour/order-'+engine.name()+'-editor.png'});
  await el('nameDraft').fill('Отменённая правка');await p.goBack();
  await el('itemEditor').waitFor({state:'hidden'});await title('Кубик синий');
  await el('editOrder').tap();
  await el('nameDraft').fill('Новый кубик');await el('variantDraft').fill('Синий');
  await el('keepDraft').tap();await el('itemEditor').waitFor({state:'hidden'});
  await title('Новый кубик');
  assert.match(await el('detailVariant').innerText(),/Синий/);
  assert.match(await el('orderCount').textContent(),/· 0 из /,'editing invalidates the previously matched search text');
  assert.deepEqual(edits,[{version:1,id:'240131-10000000000000',manual:true,title:'Новый кубик',variant:'Синий'}]);
  await el('editOrder').tap();assert.equal(await el('sourceTitle').innerText(),'PDD');
  await el('cancelDraft').tap();
  await dialog.locator('.order-load').tap();
  await el('freightPage').waitFor();
  assert.equal(await p.evaluate(()=>location.hash),'#freight');
  assert.equal(await p.evaluate(()=>history.state?.panel),undefined);
  const bill=el('billSummary');
  const overview=p.locator('.load-overview.has-bill');
  assert.equal(await el('shipmentCost').textContent(),'9,00 BYN');
  assert.equal(await el('cargoAmount').textContent(),'7,50 BYN');
  assert.equal(await el('localAmount').textContent(),'1,50 BYN');
  for(const width of [2547,1440,1280,1157,1024,768,390,320]){
   await p.setViewportSize({width,height:1024});
   const shape=await overview.evaluate(panel=>{
    const rect=selector=>panel.querySelector(selector).getBoundingClientRect();
    const expense=rect('#editShipment'),invoice=rect('#billSummary'),split=rect('#shipmentCharges');
    const fits=split.top>=Math.max(rect('.shipment-caption').bottom,rect('.shipment-art').bottom)-1&&
     split.bottom<=rect('#shipmentFacts').top+1&&rect('#shipmentCost').right<=rect('.shipment-art').left+1;
    return {split:split.height>0,fits,stacked:invoice.top>=expense.bottom-1,overflow:panel.scrollWidth-panel.clientWidth,
     width:panel.clientWidth,inner:Math.max(...[...panel.querySelectorAll('#billSummary,#editShipment')].map(e=>e.scrollWidth-e.clientWidth))}
   });
   if(process.env.GITHUB_EVENT_NAME==='pull_request'){
    await overview.screenshot({path:'/tmp/parcel-tour/overview-'+engine.name()+'-'+width+'.png'});
    await p.evaluate(()=>{window.scrollTo(0,0);document.getElementById('pageScroll').scrollTop=0});
    await p.screenshot({path:'/tmp/parcel-tour/freight-'+engine.name()+'-'+width+'.png'})
   }
   assert.ok(shape.stacked===(width<1000)&&shape.width<=1584&&shape.overflow<=1&&shape.inner<=1,JSON.stringify({width,shape}));
   assert.ok(shape.split===(width>=1000)&&(!shape.split||shape.fits),JSON.stringify({width,shape}));
   const caption=await el('contentsFilters').evaluate(host=>{
    const title=document.getElementById('loadTitle').getBoundingClientRect();
    const stage=document.getElementById('loadStage').getBoundingClientRect();
    const stats=document.getElementById('loadStats').getBoundingClientRect();
    const search=host.querySelector('input').getBoundingClientRect();
    return {inline:stage.top<title.bottom-1,filtersInline:search.top<stats.bottom,overflow:host.scrollWidth-host.clientWidth}
   });
   assert.ok(caption.inline===(width>550)&&caption.filtersInline===(width>=1000)&&caption.overflow<=1,JSON.stringify({width,caption}));
   assert.ok(await el('contentsPerson').isVisible()||await el('contentsPersonButton').isVisible());
  }
  assert.equal(await bill.locator('.bill-insured').innerText(),'Есть · 3%');
  assert.match(await bill.locator('summary').innerText(),/Ещё 4 строки/);
  await bill.locator('summary').click();
  assert.equal(await bill.locator('.bill-extras .bill-fact:visible').count(),4);
  assert.ok(await bill.locator('.bill-amount').isVisible());
  await bill.locator('summary').click();
  await el('contentsToggle').click();
  assert.ok(await el('contentsMore').isVisible());
  await el('contentsToggle').click();
  const receipt=el('billReceipt'),openBill=bill.getByRole('button',{name:'Все данные накладной'});
  await openBill.scrollIntoViewIfNeeded();
  const initialHeight=await overview.evaluate(panel=>panel.clientHeight);
  await openBill.press('Enter');await receipt.waitFor();
  assert.equal(await overview.evaluate(panel=>panel.clientHeight),initialHeight);
  assert.equal(await receipt.locator('.bill-total dd').innerText(),'5,20 USD');
  assert.deepEqual(await receipt.locator('.bill-breakdown dl').evaluateAll(tables=>tables.map(t=>t.children.length)),[9,9]);
  for(const width of [1280,320,390]){
   await p.setViewportSize({width,height:1280});
   const shape=await receipt.evaluate(panel=>{
    const [a,b]=[...panel.querySelectorAll('dl')].map(t=>t.getBoundingClientRect());
    const rows=[...panel.querySelectorAll('.bill-line')];
    return {columns:a.top===b.top?2:1,overflow:panel.scrollWidth-panel.clientWidth,
     aligned:rows.every(r=>r.querySelector('dt').getBoundingClientRect().right<=r.querySelector('dd').getBoundingClientRect().left),
     maxWidth:Math.max(...rows.map(r=>r.clientWidth))}
   });
   assert.ok(shape.aligned&&shape.columns===(width>600?2:1)&&shape.overflow<=1&&shape.maxWidth<=560,JSON.stringify(shape));
   if(process.env.GITHUB_EVENT_NAME==='pull_request'&&width!==320)
    await receipt.screenshot({path:'/tmp/parcel-tour/bill-'+engine.name()+'-'+width+'.png'})
  }
  await p.keyboard.press('Escape');await receipt.waitFor({state:'hidden'});
  assert.ok(await openBill.evaluate(button=>document.activeElement===button));
  await openBill.click();await el('dismissReceipt').click();await receipt.waitFor({state:'hidden'});
  await p.setViewportSize({width:390,height:844});
  await el('goOrders').click();
  await el('orderSearch').fill('кубик');
  assert.equal(await cards.count(),2);
  const a=cards.first(),b=cards.nth(1);
  await el('toggleFilters').tap();await el('chinaFilterButton').waitFor();
  await el('toggleFilters').tap();assert.ok(await el('chinaFilterButton').isHidden());
  assert.ok(await a.locator('.delivery-icon').isHidden());
  assert.ok(await b.locator('.delivery-icon').isVisible());
  assert.match(await a.locator('.cardcost').innerText(),/4,51 BYN/);
  assert.match(await b.locator('.cardcost').innerText(),/7,50 BYN/);
  assert.doesNotMatch(await b.locator('.cardcost').innerText(),/4,50 BYN/);
  assert.equal(await el('sumBYN').innerText(),'12,01 BYN');
  const coverSize=async()=>a.locator('.photo').boundingBox();
  await p.setViewportSize({width:320,height:760});
  assert.ok(await el('pddOpen').evaluate(button=>button.scrollWidth<=button.clientWidth));
  const compact=await coverSize();
  assert.ok(Math.abs(compact.width*4/3-compact.height)<1);
  assert.ok(compact.width>=150);
  await a.locator('.check input').tap();
  await b.tap({position:{x:65,y:85}});
  assert.equal(await el('hint').innerText(),'Выбрано · 2');
  const tools=await p.locator('#orderBatch .batch-tools').boundingBox();
  const left=await el('groupOrders').boundingBox(),right=await el('translateSelected').boundingBox();
  assert.ok(left.x-tools.x<=5&&Math.abs(right.x+right.width-tools.x-tools.width)<1);
  await el('orderSearch').fill('зелёный');
  await el('assignOwner').tap();
  await el('ownerSheet').waitFor();
  assert.match(await el('ownerLimit').innerText(),/Скрыто фильтром · 1/);
  await el('ownerList').locator('label').first().tap();
  assert.equal(await el('saveOwner').innerText(),'Назначить · 1');
  await p.goBack();await el('ownerSheet').waitFor({state:'hidden'});
  assert.equal(writes.length,0);
  await el('assignOwner').tap();
  const sheetBox=await el('ownerSheet').boundingBox();
  await el('ownerList').locator('label').last().tap();
  assert.deepEqual(await el('ownerSheet').boundingBox(),sheetBox);
  const owner='Получатель с очень длинным именем для проверки';
  await el('ownerName').fill(owner);
  assert.deepEqual(await el('ownerSheet').boundingBox(),sheetBox);
  assert.equal(await el('saveOwner').innerText(),'Назначить · 2');
  await el('saveOwner').tap();await el('ownerError').waitFor();
  assert.equal(await p.locator('#rows .marked').count(),2);
  assert.equal(await p.locator('#rows .marked .order-recipient .owner-name').first().textContent(),'Тест А');
  await el('saveOwner').tap();
  await el('ownerSheet').waitFor({state:'hidden'});
  assert.ok(await el('orderBatch').isHidden());
  assert.equal(writes.length,2);
  assert.deepEqual(writes[1],writes[0]);
  assert.equal(writes[1].version,2);
  assert.deepEqual(Object.values(writes[1].changes),[
   {cost:451,currency:'BYN',who:owner},{cost:450,currency:'BYN',who:owner,grams:300}
  ]);
  await el('orderSearch').fill('кубик');
  for(const card of [a,b]){
   assert.equal(await card.locator('.order-recipient .owner-name').textContent(),owner);
   assert.equal(await card.locator('.order-recipient').getAttribute('title'),owner);
   const name=await card.locator('.order-recipient').boundingBox(),picture=await card.locator('.photo').boundingBox();
   assert.ok(name.x>=picture.x&&name.x+name.width<=picture.x+picture.width&&name.y+name.height<=picture.y+picture.height)
  }
  assert.equal((await coverSize()).height,compact.height);
  await a.locator('.photo').tap();await dialog.waitFor();
  assert.equal(await el('detailOwner').getAttribute('title'),owner);
  const badge=await el('detailOwner').boundingBox(),zoomIcon=await el('detailZoom').locator('svg').boundingBox();
  assert.ok(badge.x+badge.width<zoomIcon.x);
  assert.ok(await el('detailOwner').locator('.owner-name').evaluate(n=>n.scrollWidth>n.clientWidth));
  await close();
  assert.ok(await el('storeStatus').evaluate(node=>node.scrollWidth<=node.clientWidth));
  assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  if(process.env.GITHUB_EVENT_NAME==='pull_request')await p.screenshot({path:'/tmp/parcel-tour/owner-'+engine.name()+'.png'});
  assert.deepEqual(errors,[]);
  console.log('PASS',engine.name(),'ledger photos, fallback, split, refund, search, dialog, zoom, keyboard, touch, scroll and gallery independence')
 }finally{await browser.close()}
}
(async()=>{for(const engine of [chromium,firefox])await check(engine)})().catch(err=>{console.error(err);process.exitCode=1});
