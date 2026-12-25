// Playwright. Local fixtures only. No account, external images or writes.
const {chromium,firefox}=require('playwright');
const assert=require('node:assert/strict');
const path=require('node:path');
const html=path.resolve(__dirname,'../public/index.html');
const origin='http://127.0.0.1:18770';
function fixture(){
 const state={version:1,orders:[],saved:{},loads:{1:{id:1,name:'01-01-TEST-1',status:'open',created:'2026-11-16 11:00:00'}},
   membership:{},recipients:['Тест А','Тест Б'],payments:[],delivery:{},ledger:[],bankLinks:{}};
 const titles=['Настольная лампа с регулировкой яркости','Беспроводные наушники','Термокружка','Городской рюкзак'];
 for(let i=0;i<102;i++){
  const id='261105-'+String(10000000000000+i);
  const title=i===6?'Комнатная лампа с длинным названием '+ 'A'.repeat(78):titles[i%4];
  const track=i===101?'lo-ad 10000000001':i===100?'LOAD10000000001':i===97||i===98?'':i>=95?'LOAD'+i:'TEST700000'+(i>=89?i-80:i);
  const variant=i>=95?'Вариант '+i:'';
  state.orders.push(['2026-11-16 11:00:00',id,title,variant,'PDD','',1,3990,'ZTO',track,'sample/'+i%4+'.png']);
  state.saved[id]={who:i?state.recipients[i%2]:'',cost:1816,currency:'BYN'}
  if(i>=95)state.membership[id]=1;
 }
 return state
}
async function checkGallery(grid){
 const result=await grid.evaluate(node=>{
  const rect=e=>e.getBoundingClientRect();
  const [first,second]=node.querySelectorAll('.parcel-card');
  const photo=first.querySelector('.parcel-cover'),a=rect(photo),b=rect(second.querySelector('.parcel-cover'));
  const variantVisible=[first,second].every(card=>{
   const title=rect(card.querySelector('.card-name')),meta=rect(card.querySelector('.card-meta'));
   const caption=rect(card.querySelector('.gallery-name'));
   return Math.abs(meta.top-title.bottom-1)<1&&meta.bottom<=caption.bottom+1
  });
  const label=first.querySelector('.parcel-owner'),owner=label&&rect(label);
  return {
   width:a.width,height:a.height,gap:b.left-a.right,edges:Math.max(Math.abs(a.left),Math.abs(b.right-document.documentElement.clientWidth)),
   fit:getComputedStyle(photo.querySelector('img')).objectFit,
   ownerInside:node.closest('#personView')?!label:owner&&owner.left>=a.left&&owner.right<=a.right&&owner.top>a.top&&owner.bottom<a.bottom,
   variantVisible,overflow:node.scrollWidth-node.clientWidth
  }
 });
 assert.ok(result.edges<2&&Math.abs(result.gap-3)<1&&result.overflow<2&&result.variantVisible,JSON.stringify(result));
 assert.ok(Math.abs(result.height-result.width*4/3)<1&&result.fit==='cover'&&result.ownerInside,JSON.stringify(result))
}
// Read rendered sizes after all media, container and page-specific rules are applied.
async function checkType(card,fields){
 const sizes=await card.evaluate((node,selectors)=>selectors.map(selector=>{
  const field=node.querySelector(selector);
  return field?parseFloat(getComputedStyle(field).fontSize):null
 }),Object.keys(fields));
 assert.deepEqual(sizes,Object.values(fields),JSON.stringify({fields,sizes}))
}
const captionType=width=>({'.caption-text':width<=600?18:20,'.card-meta':15});
const productType=width=>({...captionType(width),'.cardcost strong':width<360?17:19,'.goods-yuan':width<360?14:15});
const parcelType=width=>({...productType(width),'.parcel-track':15});
async function checkCompact(page,width){
 const result=await page.locator('#rows').evaluate(grid=>{
  const cards=[...grid.querySelectorAll('.card')];
  const lines=cards.map(card=>{
   const title=card.querySelector('.card-name'),box=title.getBoundingClientRect();
   return box.height/parseFloat(getComputedStyle(title).lineHeight)
  });
  const nav=document.querySelector('.shell nav'),buttons=[...nav.querySelectorAll('button')];
  const icons=buttons.map(b=>b.querySelector('svg').getBoundingClientRect());
  return {
   lines,viewport:document.documentElement.clientWidth,navHeight:nav.clientHeight,
   even:icons.every((icon,i)=>{
    const b=buttons[i],box=b.getBoundingClientRect();
    return icon.top===icons[0].top&&icon.height===24&&Math.abs(icon.left+icon.width/2-box.left-box.width/2)<1&&
     Math.abs(box.width-buttons[0].getBoundingClientRect().width)<1&&b.scrollWidth<=b.clientWidth+1
   })
  }
 });
 assert.equal(result.viewport,width);
 assert.ok(result.even&&result.navHeight===64,JSON.stringify(result));
 assert.ok(result.lines.some(n=>Math.abs(n-1)<.05)&&result.lines.some(n=>Math.abs(n-2)<.05),JSON.stringify(result));
 assert.ok(result.lines.every(n=>n>=.95&&n<=2.05),JSON.stringify(result))
}
// Compare the measured layout, not just class names. Scrollbars can change viewport width.
async function geometry(grid){
 return grid.locator('.parcel-card:visible').first().evaluate(card=>{
  const style=getComputedStyle(card.closest('.product-gallery'));
  const box=card.getBoundingClientRect(),photo=card.querySelector('.photo').getBoundingClientRect();
  const top=selector=>card.querySelector(selector).getBoundingClientRect().top-box.top;
  const shape={
   columns:style.gridTemplateColumns.split(' ').length,gap:parseFloat(style.columnGap),
   inset:box.left,width:box.width,photoWidth:photo.width,photoHeight:photo.height
  };
  if(card.querySelector('.cardcost')){
   const title=card.querySelector('.card-name'),china=card.querySelector('.card-china');
   Object.assign(shape,{title:top('.card-name'),price:top('.cardcost'),font:parseFloat(getComputedStyle(title).fontSize)});
   // Different products can wrap differently. On phones compare spacing, not the row's height.
   if(innerWidth<=600)Object.assign(shape,{
    variantGap:top('.card-meta')-shape.title-title.getBoundingClientRect().height,
    statusHeight:parseFloat(getComputedStyle(china).minHeight)
   });
   else Object.assign(shape,{variant:top('.card-meta'),china:top('.card-china')})
  }
  return shape
 })
}
function compareLayout(actual,expected,width){
 for(const [key,value] of Object.entries(actual)){
  assert.ok(Math.abs(value-expected[key])<1.1,JSON.stringify({width,key,actual,expected}))
 }
}
async function check(engine){
 const browser=await engine.launch();
 try{
  const page=await browser.newPage({viewport:{width:1440,height:940},hasTouch:true});
  page.setDefaultTimeout(4500);
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  await page.route('**/*',r=>{
   const req=r.request(),url=new URL(req.url());
   if(req.method()==='GET'){
    if(url.origin===origin&&url.pathname==='/')return r.fulfill({path:html,contentType:'text/html; charset=utf-8'});
    if(url.origin===origin&&url.pathname==='/api/state')return r.fulfill({json:fixture()});
    if(url.hostname==='img.pddpic.com')return r.fulfill({contentType:'image/svg+xml',body:'<svg xmlns="http://www.w3.org/2000/svg" width="72" height="72"><rect width="72" height="72" fill="#efe9e2"/><circle cx="36" cy="36" r="20" fill="#af602d"/></svg>'})
   }
   errors.push(req.method()+' '+url.pathname);return r.abort()
  });
  const el=id=>page.locator('#'+id),dialog=el('loadDialog'),rows=dialog.locator('.pick-parcel');
  const first=rows.first(),all=el('pickAllParcels'),save=el('saveLoad'),query=el('parcelQuery');
  const count=async()=>Number((await save.textContent()).split(' · ')[1]||0);
  const shot=async label=>{
   if(process.env.PICKER_SHOTS)await dialog.screenshot({path:path.join(process.env.PICKER_SHOTS,engine.name()+'-'+label+'.png')})
  };
  const columns=new Map([[320,2],[359,2],[360,2],[390,2],[430,2],[800,2],[1024,3],[1280,4],[1440,5],[1920,7],[2560,9]]);
  const widths=[...columns.keys()],purchases=new Map();
  await page.goto(origin+'/#orders');
  await el('rows').locator('.card').first().waitFor();
  for(const width of widths){
   await page.setViewportSize({width,height:844});
   const shape=await geometry(el('rows'));
   assert.equal(shape.columns,columns.get(width),JSON.stringify({width,shape}));
   await checkType(el('rows').locator('.card').first(),productType(width));
   if(width>600)assert.ok(shape.width>=246);
   else{
    await checkCompact(page,width);
    assert.ok(Math.abs(shape.variantGap-1)<1&&shape.statusHeight===30,JSON.stringify(shape))
   }
   assert.ok(Math.abs(shape.photoHeight-shape.photoWidth*4/3)<1,JSON.stringify({width,shape}));
   assert.ok(shape.price<shape.title&&(width<=600||shape.title<shape.china),JSON.stringify({width,shape}));
   const card=el('rows').locator('.card').first();
   const photo=await card.locator('.photo').boundingBox(),owner=await card.locator('.order-recipient').boundingBox();
   assert.ok(owner.y>photo.y&&owner.y+owner.height<=photo.y+photo.height,JSON.stringify({width,photo,owner}));
   purchases.set(width,shape)
  }
  console.log('GRID',engine.name(),[...purchases].map(([width,s])=>width+'='+s.columns).join(' '));
  // The same navigation switches sides at the phone breakpoint, including on resize.
  for(const width of [600,601,390,1440]){
   await page.setViewportSize({width,height:844});
   const nav=await page.locator('.shell nav').boundingBox();
   assert.ok(width<=600?Math.abs(nav.y+nav.height-844)<1:nav.y>=0&&nav.y+nav.height<=110,JSON.stringify({width,nav}))
  }
  // More than four columns and four full rows must be reachable without scrolling.
  await page.setViewportSize({width:1920,height:3200});
  await el('rows').locator('.card').nth(34).waitFor();
  const filled=await el('rows').evaluate(node=>{
   const rects=Array.from(node.querySelectorAll('.card'),n=>n.getBoundingClientRect());
   const visible=rects.filter(r=>r.top>=0&&r.bottom<=innerHeight);
   return {
    columns:visible.filter(r=>r.top===visible[0].top).length,rows:new Set(visible.map(r=>r.top)).size,
    rightGap:node.getBoundingClientRect().right-rects[6].right,overflow:node.scrollWidth-node.clientWidth
   }
  });
  assert.ok(filled.columns===7&&filled.rows>=5&&Math.abs(filled.rightGap)<1&&filled.overflow<=1,JSON.stringify(filled));
  if(process.env.GITHUB_EVENT_NAME==='pull_request'){
   await page.setViewportSize({width:1920,height:1080});
   await page.screenshot({path:'/tmp/parcel-tour/wide-'+engine.name()+'.png'})
  }
  await el('goFreight').click();
  await el('loadRow-1').waitFor();
  for(const width of widths){
   await page.setViewportSize({width,height:844});
   compareLayout(await geometry(el('currentList')),purchases.get(width),width);
   await checkType(el('loadRow-1'),{...captionType(width),'.load-cost b':19})
  }
  await el('loadRow-1').click();
  const contents=el('loadParcels'),card=contents.locator('.load-parcel').first();
  assert.equal(await contents.locator('.load-parcel').count(),7);
  const together=contents.locator('.gallery-group .load-parcel');
  assert.equal(await together.count(),2,'untracked goods stay independent');
  assert.deepEqual(await together.locator('.parcel-variant').allTextContents(),['Вариант 100','Вариант 101']);
  assert.equal(await contents.locator('.group-cover').count(),0);
  for(const width of widths){
   await page.setViewportSize({width,height:844});
   compareLayout(await geometry(contents),purchases.get(width),width);
   await checkType(card,{...parcelType(width),'.item-foot':17})
  }
  for(const width of [1440,390,320]){
   await page.setViewportSize({width,height:844});
   const bands=contents.locator('.track-band');
   await page.waitForFunction(count=>document.querySelectorAll('#loadParcels .track-band').length===count,width===1440?1:2);
   if(width===1440)assert.equal(await bands.locator('.band-label').innerText(),'Общая посылка');
   for(const band of await bands.all())assert.match(await band.getAttribute('aria-label'),/^Общая посылка · LOAD10000000001/);
   for(const text of await bands.allTextContents())assert.match(text,/LOAD10000000001/);
   assert.ok(await contents.evaluate(grid=>{
    const boxes=()=>[...grid.querySelectorAll('.load-parcel')].map(card=>{
     const {x,y,width,height}=card.getBoundingClientRect();
     return [x,y,width,height]
    });
    const highlighted=boxes(),parts=grid.querySelectorAll('.gallery-group');
    const bands=grid.querySelectorAll('.track-band');
    const rounded=[...parts].every(part=>{
     const surface=getComputedStyle(part.querySelector('.load-parcel'),'::before');
     return parseFloat(surface.borderBottomLeftRadius)>0&&parseFloat(surface.borderBottomRightRadius)>0&&
      parseFloat(surface.bottom)===bands[0].offsetHeight
    });
    const fit=[...bands].every(band=>band.scrollWidth<=band.clientWidth+1&&
     band.getBoundingClientRect().top>=band.parentNode.querySelector('.item-foot').getBoundingClientRect().bottom-1);
    for(const band of bands)band.hidden=true;
    for(const part of parts)part.classList.remove('gallery-group');
    const plain=boxes();
    for(const part of parts)part.classList.add('gallery-group');
    for(const band of bands)band.hidden=false;
    return rounded&&fit&&JSON.stringify(plain)===JSON.stringify(highlighted)
   }),'track bands must fit and preserve every cell at '+width);
   if(process.env.GITHUB_EVENT_NAME==='pull_request'){
    await bands.last().evaluate(n=>n.scrollIntoView({block:'end',behavior:'instant'}));
    await page.evaluate(()=>{const frame=document.getElementById('pageScroll');(frame.clientHeight?frame:window).scrollBy(0,100)});
    await page.screenshot({path:'/tmp/parcel-tour/shared-track-'+engine.name()+'-'+width+'.png'})
   }
  }
  await page.setViewportSize({width:1440,height:940});
  assert.match(await card.locator('.cardcost').textContent(),/18,16 BYN.*39,90 ¥/);
  for(const cost of await together.locator('.cardcost').allTextContents())assert.match(cost,/18,16 BYN.*39,90 ¥/);
  const menu=el('loadMenu'),editor=el('deliveryDialog');
  const positions=()=>page.evaluate(()=>['manageLoad','editShipment','collectParcels','loadParcels'].map(id=>{
   const {x,y,width}=document.getElementById(id).getBoundingClientRect();
   return {id,x,y,width}
  }));
  for(const width of [1440,390,320]){
   await page.setViewportSize({width,height:width===320?568:844});
   // The track screenshots scrolled both the desktop page and the separate
   // phone viewport. Measure menu stability with its trigger already in view.
   await page.evaluate(()=>{window.scrollTo(0,0);document.getElementById('pageScroll').scrollTop=0});
   const before=await positions();
   assert.ok(before[1].y<before[2].y&&before[2].y<before[3].y);
   assert.equal(await el('loadDetail').locator('.topline button:visible').count(),2);
   await el('manageLoad').click();await menu.waitFor();
   assert.deepEqual(await positions(),before);
   const actions=await el('loadActions').locator('button:visible').allTextContents();
   assert.equal(new Set(actions).size,actions.length);
   assert.ok(actions.includes('Покупки груза')&&actions.includes('Открыть сканер'));
   await page.keyboard.press('Escape');await menu.waitFor({state:'hidden'});
   assert.deepEqual(await positions(),before);
   await el('editShipment').click();await editor.waitFor();
   assert.ok(await editor.evaluate(d=>d.scrollWidth<=d.clientWidth));
   await el('gross').fill('400');await el('charge').fill('15,50');
   assert.equal(await el('deliveryTotal').textContent(),'15,50 BYN');
   await el('dismissDelivery').click();await editor.waitFor({state:'hidden'});
   assert.equal(await el('shipmentCost').textContent(),'Указать');
   assert.deepEqual(await positions(),before)
  }
  for(const width of [320,390,430]){
   await page.setViewportSize({width,height:844});
   await checkGallery(contents)
  }
  assert.ok(await card.locator('.parcel-variant').isVisible());
  await together.last().locator('.photo').tap();await el('orderView').waitFor();
  assert.match(await el('detailVariant').textContent(),/Вариант 101/);
  await el('previousOrder').tap();
  assert.match(await el('detailVariant').textContent(),/Вариант 100/);
  await page.goBack();await el('orderView').waitFor({state:'hidden'});
  await card.locator('.item-name').tap();await el('orderView').waitFor();
  assert.equal(await el('detailTitle').textContent(),await card.locator('.item-name').textContent());
  await page.goBack();await el('orderView').waitFor({state:'hidden'});
  const batch=el('loadBatch'),move=el('moveLoadParcels'),picks=contents.locator('input:checked');
  assert.equal(await contents.locator('.check input').count(),7);
  await together.last().locator('.check input').tap();
  assert.equal(await picks.count(),2);
  assert.ok(await together.evaluateAll(cards=>cards.every(card=>{
   const outline=getComputedStyle(card,'::after'),surface=getComputedStyle(card,'::before');
   return outline.bottom===surface.bottom&&outline.borderBottomLeftRadius===surface.borderBottomLeftRadius
  })));
  assert.equal(await move.textContent(),'Перенести · 1');
  await move.tap();await dialog.waitFor();
  assert.match(await el('loadPrompt').textContent(),/Посылок · 1.*Позиций · 2/);
  await el('cancelLoad').click();
  await together.first().tap({position:{x:70,y:80}});
  assert.equal(await picks.count(),0);
  assert.ok(await el('orderView').isHidden());
  assert.equal(await contents.locator('.item-foot button').count(),0);
  assert.equal(await card.locator('.item-foot').textContent(),'Без веса');
  for(const width of [320,390,1440]){
   await page.setViewportSize({width,height:844});
   const firstPick=card.locator('.check input'),second=contents.locator('.load-parcel').nth(1);
   await firstPick.scrollIntoViewIfNeeded();
   const y=(await card.boundingBox()).y;
   await firstPick.tap({position:{x:5,y:5}});
   assert.equal((await card.boundingBox()).y,y);
   assert.equal(await picks.count(),1);
   assert.ok(await batch.evaluate(b=>b.scrollWidth<=b.clientWidth&&b.getBoundingClientRect().bottom<=innerHeight));
   assert.ok(await el('goFreight').isVisible());
   if(width<=600)assert.ok(await batch.evaluate(b=>b.getBoundingClientRect().bottom<=document.querySelector('.shell nav').getBoundingClientRect().top));
   assert.ok(await el('allLoadParcels').evaluate(e=>e.indeterminate));
   await second.tap({position:{x:70,y:80}});
   assert.equal(await move.textContent(),'Перенести · 2');
   assert.ok(await el('orderView').isHidden());
   await move.tap();await dialog.waitFor();
   assert.ok(await batch.isHidden());
   assert.equal(await el('moveSummary').locator('.parcel-info').count(),2);
   assert.ok(await el('loadTarget').isVisible());
   await el('cancelLoad').click();assert.equal(await picks.count(),2);
   await second.tap({position:{x:70,y:80}});assert.equal(await picks.count(),1);
   await el('allLoadParcels').click();assert.equal(await picks.count(),7);
   await move.click();assert.match(await el('loadPrompt').textContent(),/Посылок · 6.*Позиций · 7/);
   await el('cancelLoad').click();await el('clearLoadPicks').tap();
   assert.equal(await picks.count(),0);assert.ok(await batch.isHidden());
   assert.ok(await el('goFreight').isVisible())
  }
  await page.setViewportSize({width:430,height:844});
  await el('people').locator('.personRow').first().tap();
  const report=el('personView').locator('.product-gallery');
  await checkGallery(report);
  await checkType(report.locator('.personalItem').first(),{...productType(430),'.recipient-weight':17});
  await report.locator('.personalItem').first().tap();
  await el('reportItem').waitFor();await page.goBack();
  await el('reportItem').waitFor({state:'hidden'});await el('personal').locator('.dismiss').click();
  await page.setViewportSize({width:1440,height:940});
  await el('collectParcels').click();
  await first.waitFor();
  assert.match(await el('pickAllLabel').textContent(),/89$/);
  assert.ok(await rows.count()<40);
  assert.ok(await rows.locator('img').count()<50);
  assert.ok(await save.isDisabled());
  if(await el('freeParcelToggle').isVisible())await el('freeParcelToggle').click();
  await el('freeParcelPersonButton').click();
  await dialog.getByRole('option',{name:'Без получателя',exact:true}).click();
  assert.equal(await rows.filter({visible:true}).count(),1);
  await all.click();assert.equal(await count(),1);
  await el('freeParcelResetFilters').click();
  assert.match(await el('pickAllLabel').textContent(),/89$/);
  assert.equal(await count(),1);
  await el('clearParcelPicks').click();
  await page.waitForFunction(()=>document.querySelector('.pick-parcel img')?.naturalWidth>0);
  await first.locator('img').click();assert.equal(await count(),1);
  assert.ok(await all.evaluate(e=>e.indeterminate));
  await first.locator('.card-name').click();assert.equal(await count(),0);
  await first.locator('.parcel-track').click();assert.equal(await count(),1);
  await first.click({position:{x:(await first.boundingBox()).width-5,y:7}});
  assert.equal(await count(),0);
  await first.locator('input').focus();await page.keyboard.press('Space');assert.equal(await count(),1);
  await all.click();assert.equal(await count(),89);assert.ok(await all.isChecked());
  await all.click();assert.equal(await count(),0);
  assert.equal(await rows.nth(9).locator('img').count(),2);
  await rows.nth(9).locator('img').last().click();assert.equal(await count(),1);
  await query.fill('TEST70000022');await query.press('Enter');
  assert.equal(await rows.filter({visible:true}).count(),1);
  await el('pickAllLabel').click();assert.equal(await count(),2);
  assert.match(await save.textContent(),/· 2$/);
  await all.click();assert.equal(await count(),1);
  await query.fill('');assert.ok(await all.evaluate(e=>e.indeterminate));
  await el('clearParcelPicks').click();assert.equal(await count(),0);
  for(const [width,height] of [[1440,940],[1024,740],[768,1024],[390,844],[320,568],[740,360]]){
   await page.setViewportSize({width,height});
   await first.locator('img').tap();assert.equal(await count(),1);
   const layout=()=>dialog.evaluate(d=>{
    const rect=id=>document.getElementById(id).getBoundingClientRect();
    return {top:rect('parcelQuery').top,bottom:rect('saveLoad').bottom,
     overflow:d.scrollWidth-d.clientWidth,scroll:d.scrollHeight-d.clientHeight,visible:rect('pickParcels').height}
   });
   const size=await layout();
   if(width<=600)await checkGallery(el('pickParcels'));
   await checkType(first,parcelType(width));
   await shot(String(width));
   assert.ok(size.top>=0&&size.bottom<=height&&size.overflow<=1&&size.scroll<=1&&size.visible>=70,JSON.stringify({width,size}));
   await query.fill('нет в списке');
   assert.ok(await el('pickEmpty').isVisible());assert.ok(await all.isDisabled());
   assert.equal((await layout()).top,size.top);assert.equal((await layout()).bottom,size.bottom);
   await el('resetParcelQuery').click();assert.equal(await count(),1);
   await el('pickParcels').evaluate(e=>e.scrollTop=e.scrollHeight);
   const last=rows.filter({hasText:'TEST70000088'});
   await last.tap();assert.equal(await count(),2);
   assert.ok(await last.locator('input').isChecked());
   assert.equal((await layout()).bottom,size.bottom);
   await el('clearParcelPicks').click();assert.ok(await save.isDisabled());
   await el('pickParcels').evaluate(e=>e.scrollTop=0);
   await rows.filter({hasText:'TEST7000000'}).first().waitFor()
  }
  await page.keyboard.press('Escape');await dialog.waitFor({state:'hidden'});
  await el('collectParcels').click();assert.equal(await count(),0);
  await el('cancelLoad').click();
  await el('manageLoad').click();
  await el('loadActions').getByText('Переименовать').click();
  assert.ok(await menu.isHidden()&&await dialog.isVisible());
  assert.ok(await el('loadChoices').isHidden());assert.ok(await save.isEnabled());
  assert.deepEqual(errors,[]);
  console.log('PASS',engine.name(),'89 parcels, 95 photos, full row, keyboard, touch, search, shared track, responsive dialog, cancel')
  await page.close();
  await require('./test-virtual-gallery.cjs')(browser)
 }finally{await browser.close()}
}
(async()=>{for(const engine of [chromium,firefox])await check(engine)})().catch(err=>{console.error(err);process.exitCode=1});

