// Exercise full pages and nested grids against synthetic data, without a server.
const assert=require('node:assert/strict');
const path=require('node:path');
const origin='http://127.0.0.1:18770';
const html=path.resolve(__dirname,'../public/index.html');
const title=i=>'Товар '+String(i).padStart(4,'0');
function fixture(count=1200){
 const state={version:1,orders:[],saved:{},loads:{1:{id:1,name:'Тест',status:'open',created:'2026-11-16 11:00:00'}},
  membership:{},recipients:['Тест','Илья','Анна','Мария','Ирина','Вера'],profiles:{'Ирина':'Ира'},payments:[],delivery:{},ledger:[],bankLinks:{}};
 for(let id=2;id<=72;id++)state.loads[id]={...state.loads[1],id,name:'Груз '+id};
 for(let i=0;i<count;i++){
  const id='261105-'+String(10000000000000+i);
  state.orders.push(['2026-11-16 11:00:00',id,title(i),'Вариант '+i,'商品','',1,3990,'ZTO','TRACK'+i,'sample/'+i+'.png']);
  state.saved[id]={who:'Тест',cost:1816,currency:'BYN'};
  if(i<600)state.membership[id]=1;
  state.ledger.push({id:i+1,date:'2026-11-16',posted:'2026-11-17',cny:-3990,byn:-1816,pdd:true,retail:true});
  state.bankLinks[id]={payment:i+1,kind:'exact',share:1816}
 }
 return state
}
async function run(browser,width){
 const page=await browser.newPage({viewport:{width,height:844}});
 const errors=[],photos=new Set(),counts={width},writes=[];
 const state=fixture();
 state.orders[599][9]=state.orders[598][9];
 // Start a five-item payment in column two, leaving a single free slot on phones.
 const payment=state.ledger[1];
 state.ledger.splice(2,4);payment.byn*=5;payment.cny*=5;
 for(let i=1;i<=5;i++)state.bankLinks[state.orders[i][1]]={payment:payment.id,kind:'split',share:1816};
 page.setDefaultTimeout(7500);
 page.on('pageerror',e=>errors.push(e.message));
 await page.route('**/*',r=>{
  const req=r.request(),url=new URL(req.url());
  if(req.method()==='PUT'&&url.origin===origin&&url.pathname==='/api/state'){
   writes.push(req.postDataJSON());
   return r.fulfill({json:{version:1+writes.length,delivery:{}}})
  }
  if(req.method()==='POST'&&url.origin===origin&&url.pathname==='/api/report'){
   const items=Array.from({length:1200},(_,i)=>({title:title(i),qty:1,photo:'sample/'+i+'.png',status:'transit',cost:1816,cny:3990}));
   return r.fulfill({json:{name:'Тест',paid:0,items}})
  }
  if(req.method()==='GET'){
   if(url.origin===origin&&url.pathname==='/')return r.fulfill({path:html,contentType:'text/html; charset=utf-8'});
   if(url.origin===origin&&url.pathname==='/api/state')return r.fulfill({json:state});
   if(url.hostname==='img.pddpic.com'){
    photos.add(url.pathname);
    return r.fulfill({contentType:'image/svg+xml',body:'<svg xmlns="http://www.w3.org/2000/svg" width="72" height="72"/>'})
   }
  }
  errors.push(req.method()+' '+url.pathname);return r.abort()
 });
 const el=id=>page.locator('#'+id),cards=el('rows').locator('.card');
 const card=i=>cards.filter({hasText:title(i)});
 const settle=()=>page.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done()))));
 const measure=async(label,list)=>{
  await settle();
  counts[label]=await list.count();
  assert.ok(counts[label]>0&&counts[label]<=40,JSON.stringify(counts))
 };
 const jump=async fraction=>{
  await page.evaluate(f=>{
   const frame=document.getElementById('pageScroll');
   const root=frame.clientHeight?frame:document.scrollingElement;
   root.scrollTop=root.scrollHeight*f
  },fraction);
  await settle()
 };
 const check=box=>box.locator('.check input');
 await page.goto(origin+'/#arrivals');
 await page.locator('main:not([inert])').waitFor();
 await settle();
 assert.equal(await cards.count(),0);
 await el('goOrders').click();
 await card(0).waitFor();
 await measure('fromScanner',cards);
 assert.equal(await el('orderCount').textContent(),'Pinduoduo · 1200 из 1200');
 await page.goto(origin+'/#orders');
 await card(0).waitFor();
 await measure('initial',cards);
 assert.equal(await el('currentList').locator(':scope > *').count(),0,'unused freight gallery on startup');
 assert.equal(await cards.locator('.order-fields').count(),0,'windowed cards should not build closed editors');
 assert.match(await card(0).locator('img.thumbnail').getAttribute('src'),/sample\/0\.png\?.*thumbnail\/375x/);
 counts.photos=photos.size;
 assert.ok(counts.photos<48);
 assert.equal(await el('orderCount').textContent(),'Pinduoduo · 1200 из 1200');
 // The name on the cover opens the shared sheet without opening the product.
 const owner=i=>card(i).locator('.order-recipient');
 assert.equal(await cards.locator('select').count(),0);
 await owner(0).click();await el('ownerSheet').waitFor();
 assert.equal(await el('ownerCount').textContent(),title(0));
 assert.ok(await el('orderView').isHidden());
 assert.equal(await el('ownerList').locator(':checked').inputValue(),'Тест');
 assert.ok(await el('saveOwner').isDisabled());
 await el('ownerSearch').fill('ира');
 const sheetBox=await el('ownerSheet').boundingBox();
 await el('ownerList').locator('label').last().click();
 await el('ownerName').fill('Черновик');
 assert.deepEqual(await el('ownerSheet').boundingBox(),sheetBox);
 await el('ownerList').getByText('Ира',{exact:true}).click();
 assert.ok(await el('ownerName').isHidden());
 await el('ownerList').locator('label').last().click();
 assert.equal(await el('ownerName').inputValue(),'Черновик');
 await el('ownerList').getByText('Ира',{exact:true}).click();
 await el('saveOwner').click();await el('ownerSheet').waitFor({state:'hidden'});
 assert.deepEqual(writes[0].changes,{'261105-10000000000000':{cost:1816,currency:'BYN',who:'Ирина'}});
 assert.equal(await owner(0).getAttribute('title'),'Ирина');
 await check(card(0)).click();
 await jump(.5);
 await measure('middle',cards);
 assert.equal(await card(0).count(),0);
 const middle=await cards.evaluateAll(nodes=>nodes.find(n=>{
  const r=n.getBoundingClientRect();return r.top<=innerHeight/2&&r.bottom>=innerHeight/2
 })?.querySelector('.card-name').textContent);
 assert.ok(middle,'cards visible after jumping midway');
 for(const size of [width===390?1440:390,width]){
  await page.setViewportSize({width:size,height:844});await settle();
  await cards.filter({hasText:middle}).waitFor()
 }
 await jump(1);await card(1199).waitFor();
 await measure('bottom',cards);
 await card(1199).click({position:{x:60,y:80}});
 assert.equal(await el('hint').textContent(),'Выбрано · 2');
 await jump(0);await card(0).waitFor();
 assert.ok(await check(card(0)).isChecked());
 assert.equal(await owner(0).getAttribute('title'),'Ирина');
 await el('orderSearch').fill(title(1199));
 assert.equal(await cards.count(),1);
 assert.ok(await check(card(1199)).isChecked());
 await el('orderSearch').fill('');
 await el('checkShown').click();
 assert.equal(await el('hint').textContent(),'Выбрано · 1200');
 await jump(1);await card(1199).waitFor();
 assert.ok(await check(card(1199)).isChecked());
 // At the last row, the toolbar and the main navigation must both stay reachable.
 const navigation=await page.evaluate(()=>{
  const rect=q=>document.querySelector(q).getBoundingClientRect(),nav=rect('.shell nav'),bar=rect('#orderBatch');
  return {top:nav.top,bottom:nav.bottom,barBottom:bar.bottom,lastBottom:Array.from(document.querySelectorAll('#rows .card')).at(-1).getBoundingClientRect().bottom,barTop:bar.top,height:innerHeight}
 });
 assert.ok(width<=600?navigation.barBottom<=navigation.top&&Math.abs(navigation.bottom-navigation.height)<1:
  navigation.top>=0&&navigation.bottom<=110,JSON.stringify(navigation));
 assert.ok(navigation.lastBottom<=navigation.barTop+1,JSON.stringify(navigation));
 await el('clearOrders').click();
 await card(1199).locator('.photo').scrollIntoViewIfNeeded();
 const position=()=>page.evaluate(()=>document.getElementById('pageScroll').scrollTop+scrollY);
 const y=await position();
 assert.ok(y>0);
 await card(1199).locator('.photo').click();
 await el('orderView').waitFor();
 assert.equal(await el('detailFields').locator('.price-edit input').inputValue(),'18,16');
 assert.equal(await el('detailTrack').locator('.openParcel').textContent(),'ZTO · TRACK1199');
 // A nested assignment must return to the same product and survive virtual unmount.
 await el('detailOwner').click();await el('ownerSheet').waitFor();
 await el('ownerList').locator('label').last().click();
 assert.equal(await el('ownerName').inputValue(),'');
 await el('ownerName').fill('Черновик');
 await page.goBack();await el('ownerSheet').waitFor({state:'hidden'});
 assert.ok(await el('orderView').isVisible());
 assert.equal(writes.length,1);
 await el('detailOwner').click();
 await el('ownerList').getByText('Без получателя',{exact:true}).click();
 await el('saveOwner').click();await el('ownerSheet').waitFor({state:'hidden'});
 assert.equal(await el('detailOwner').locator('.owner-name').textContent(),'Без получателя');
 assert.deepEqual(writes[1].changes,{'261105-10000000001199':{cost:1816,currency:'BYN',who:''}});
 await el('nextOrder').click();
 assert.equal(await el('detailOwner').locator('.owner-name').textContent(),'Ирина');
 assert.equal(await el('detailTitle').textContent(),title(0));
 assert.equal(await el('detailFields').locator('.price-edit input').count(),1);
 assert.equal(await el('detailTrack').locator('.openParcel').textContent(),'ZTO · TRACK0');
 await page.goBack();await el('orderView').waitFor({state:'hidden'});await settle();
 assert.ok(Math.abs(await position()-y)<3,'return to list position');
 assert.equal(await el('currentList').locator(':scope > *').count(),0,'owner edit rendered the hidden freight list');
 await el('goFreight').click();
 const overview=el('currentList').locator('.load-row');
 await overview.first().waitFor();await measure('overview',overview);
 assert.equal(await el('unassignedOrders').locator('.tab-count').textContent(),'600');
 await jump(1);await el('loadRow-1').click();
 const list=el('loadParcels'),boxes=list.locator('.load-parcel');
 await boxes.first().waitFor();
 await measure('load',boxes);
 await check(boxes.first()).click();
 await el('allLoadParcels').click();
 assert.equal(await el('moveLoadParcels').textContent(),'Перенести · 599');
 await jump(1);
 const last=boxes.filter({hasText:title(599)});
 await last.waitFor();assert.ok(await check(last).isChecked());
 const partner=boxes.filter({hasText:title(598)});
 assert.ok(await check(partner).isChecked());
 await last.click({position:{x:60,y:80}});
 assert.ok(!await check(partner).isChecked());
 assert.equal(await el('moveLoadParcels').textContent(),'Перенести · 598');
 await el('moveLoadParcels').click();
 const transfers=el('moveSummary').locator('.parcel-info');
 await transfers.first().waitFor();await measure('transfer',transfers);
 await el('moveSummary').evaluate(n=>n.scrollTop=n.scrollHeight);
 await transfers.filter({hasText:title(597)}).waitFor();
 assert.equal(await transfers.filter({hasText:title(598)}).count(),0);
 assert.equal(await transfers.filter({hasText:title(599)}).count(),0);
 await el('cancelLoad').click();
 await el('clearLoadPicks').click();
 await el('backLoads').click();await el('loadRow-1').waitFor();
 assert.ok(await el('loadRow-1').evaluate(n=>n.getBoundingClientRect().top<innerHeight));
 await el('goBank').click();
 const ledger=el('statementRows').locator('.ledger-item');
 await ledger.first().waitFor();await measure('statement',ledger);
 await jump(0);
 const parts=el('statementRows').locator('.gallery-group');
 assert.equal(await parts.count(),5);
 const bands=parts.locator('.ledger-batch');
 assert.equal(await bands.count(),width===390?3:2);
 assert.equal(await bands.filter({hasText:'90,80 BYN'}).count(),1);
 assert.equal((await ledger.nth(0).boundingBox()).y,(await ledger.nth(1).boundingBox()).y);
 await jump(1);await ledger.filter({hasText:title(1199)}).waitFor();
 await jump(0);await ledger.filter({hasText:title(0)}).waitFor();
 assert.equal(await parts.count(),5);
 await el('ledgerSearch').fill(title(4));
 assert.equal(await ledger.count(),5);
 assert.equal(await bands.filter({hasText:'90,80 BYN'}).count(),1);
 if(width===390){
  const total=bands.locator('.ledger-total');
  for(const w of [320,390]){
   await page.setViewportSize({width:w,height:844});await settle();
   await total.scrollIntoViewIfNeeded();
   assert.ok(await total.evaluate(n=>n.scrollWidth<=n.clientWidth+1&&n.offsetHeight<=n.parentElement.clientHeight),
    'Both currencies fit the last single cell at '+w);
   if(process.env.GITHUB_EVENT_NAME==='pull_request'&&w===320)
    await page.screenshot({path:'/tmp/parcel-tour/ledger-wrap-'+browser.browserType().name()+'.png'})
  }
 }
 await el('ledgerSearch').fill(title(1199));
 assert.equal(await ledger.count(),1);
 assert.ok((await ledger.textContent()).includes(title(1199)));
 await el('showManual').click();
 const choices=el('picks').locator('.choice');
 await choices.first().waitFor();await measure('manual',choices);
 await el('goScan').click();await el('flowMode').click();
 const arrivals=el('arrivalList').locator('.arrival-card');
 await arrivals.first().waitFor();await measure('arrivals',arrivals);
 await jump(1);await arrivals.filter({hasText:title(1199)}).waitFor();
 await el('goOrders').click();await el('pddOpen').click();
 const rows=Array.from({length:100},(_,i)=>({id:'260403-'+String(10000000000000+i),original:'Product '+i,sku:'Blue',qty:1,cny:1500,
  tracking:'JT0000000000'+i,carrier:'ZTO',date:'2026-04-03 14:29:00',path:'products/'+i+'.png',paid:true}));
 await el('pddFile').setInputFiles({name:'orders.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify({format:'cargoxxl/pdd-1',rows}))});
 const imports=el('pddRows').locator('.pdd-row');
 await imports.first().waitFor();await measure('import',imports);
 const input=i=>el('pddRows').getByLabel('Название товара '+rows[i].id);
 const panel=width===390?el('pddDialog'):el('pddRows');
 for(let i=1;i<=3;i++){
  const draft='Ручная правка '+i;
  await input(0).fill(draft);
  // Let the browser finish scrolling the caret into view. Leave the input focused.
  await settle();
  await panel.evaluate(n=>n.scrollTop=n.scrollHeight);
  try{await input(99).waitFor()}
  catch(error){
   console.error('Import scroll',await panel.evaluate(n=>({
    top:n.scrollTop,height:n.clientHeight,total:n.scrollHeight,focus:document.activeElement.tagName,
    mounted:Array.from(n.querySelectorAll('.pdd-row .check input'),c=>c.getAttribute('aria-label'))
   })),errors);
   throw error
  }
  assert.equal(await input(0).count(),0);
  await panel.evaluate(n=>n.scrollTop=0);await input(0).waitFor();
  assert.equal(await input(0).inputValue(),draft)
 }
 await el('pddClose').click();
 // Keep every recipient accessible even when the browser skips the layout
 // of the offscreen rows. A long label can change the final row height.
 const lastName='Яна '+('Я'.repeat(44));
 state.recipients.push(...Array.from({length:60},(_,i)=>'Имя '+i),lastName);
 await page.goto(origin+'/?view=accounts#people');
 const accounts=el('accountRows').locator('.account-edit');
 await accounts.first().waitFor();
 assert.equal(await accounts.count(),state.recipients.length);
 const lastAccount=accounts.last();
 assert.equal(await lastAccount.textContent(),lastName);
 await jump(1);await lastAccount.click();
 assert.equal(await el('personName').inputValue(),lastName);
 await el('closePerson').click();
 await jump(0);await accounts.first().click();
 assert.equal(await el('personName').inputValue(),await accounts.first().textContent());
 await el('closePerson').click();
 await page.goto(origin+'/?view=customer#recipient-demo');
 const purchases=el('myItems').locator('.my-item');
 await purchases.first().waitFor();await measure('recipient',purchases);
 await jump(1);await purchases.filter({hasText:title(1199)}).click();
 assert.equal(await el('reportStep').textContent(),'1200 из 1200');
 await el('reportNext').click();
 assert.equal(await el('reportTitle').textContent(),title(0));
 assert.deepEqual(errors,[]);
 console.log('VIRTUAL',browser.browserType().name(),JSON.stringify(counts));
 await page.close()
}
module.exports=async browser=>{
 for(const width of [390,1440])await run(browser,width)
};
module.exports.fixture=fixture;
