// Render only generated design files. The preview has no access to the server.
const {chromium,firefox}=require('playwright');
const assert=require('node:assert/strict');
const path=require('node:path');
const origin='http://127.0.0.1:18770';
async function peopleLayout(page,image){
 await page.goto(origin+'/live.html?screen=people');
 await page.locator('#accountRows .account-row').first().waitFor();
 const summary=page.locator('#peopleDebt summary'),toggle=page.locator('#peopleToggle');
 const placement=()=>page.evaluate(async()=>{
  await document.fonts.ready;
  await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
  return ['#peopleScope','#peopleDebt summary','#accountTotal','#peopleFilters','#accountRows','.account-row .account-edit'].map(selector=>{
   const {x,y,width,height}=document.querySelector(selector).getBoundingClientRect();
   return [x,y,width,height]
  })
 });
 for(const width of [320,390,600,601,768,861,1024,1440]){
  await page.setViewportSize({width,height:width>600?900:844});
  const before=await placement();
  await summary.click();
  await page.locator('#accountPaid').waitFor();
  assert.deepEqual(await placement(),before,'Debt details moved the directory at '+width);
  if(width===390||width===1440)await image('people-debt-'+width);
  await page.keyboard.press('Escape');
  await page.locator('#accountPaid').waitFor({state:'hidden'});
  assert.deepEqual(await placement(),before,'Closing debt details moved the directory at '+width);
  if(await toggle.isVisible()){
   await toggle.click();
   await page.locator('#peopleMore').waitFor();
   assert.deepEqual(await placement(),before,'Filters moved the directory at '+width);
   if(width===390){
    await image('people-filters');
    await page.locator('#peopleBalanceButton').click();
    await page.locator('#orderOptions [data-value=due]').click();
    assert.equal(await page.locator('#peopleBalance').inputValue(),'due');
    await page.locator('#peopleResetFilters').click()
   }else if(width===320){
    await page.keyboard.press('Escape');
    assert.ok(await toggle.evaluate(el=>document.activeElement===el))
   }else await page.locator('#peopleTitle').click();
   await page.locator('#peopleMore').waitFor({state:'hidden'});
   assert.deepEqual(await placement(),before,'Closing filters moved the directory at '+width)
  }
 }
 // Pause the offline response so we can compare the actual loading and loaded frames.
 for(const width of [1440,390]){
  await page.setViewportSize({width,height:width>600?900:844});
  await page.evaluate(()=>{
   const original=window.fetch;
   const ready=new Promise(resolve=>{window.finishReport=resolve});
   window.fetch=async(...args)=>{
    if(args[0]==='/api/report'){window.fetch=original;await ready}
    return original(...args)
   }
  });
  const link=page.locator('.account-page').first();
  await link.scrollIntoViewIfNeeded();
  const list=await placement();
  await link.click();
  const close=page.locator('#closePreview'),position=await close.boundingBox();
  await page.evaluate(()=>window.finishReport());
  await page.locator('#reportDialog #myPurchases').waitFor();
  assert.deepEqual(await close.boundingBox(),position,'Preview changed height after loading at '+width);
  await image('people-preview-'+width);
  await close.click();
  assert.deepEqual(await placement(),list,'Lost position in the directory at '+width)
 }
 await page.goto(origin+'/live.html?screen=people&long');
 await page.locator('.account-display').first().waitFor();
 await page.evaluate(()=>document.fonts.ready);
 for(const width of [320,366,390,861,1023,1024,1301,1440]){
  await page.setViewportSize({width,height:width>600?900:844});
  const first=page.locator('.account-row').first();
  assert.match(await first.locator('.account-due strong').innerText(),/\d{5},\d{2} BYN/);
  assert.ok(await first.evaluate(row=>[row,...row.querySelectorAll('.account-name,.account-number,.account-due')].every(e=>e.scrollWidth<=e.clientWidth+1)),'Directory overflow at '+width);
  assert.ok(await first.locator('.account-number span,.account-due strong').evaluateAll(values=>values.every(el=>{
   const text=document.createRange();text.selectNodeContents(el);
   return text.getClientRects().length===1&&el.scrollWidth<=el.clientWidth+1
  })),'Split amount at '+width);
  if(width===320||width===861)await image('people-long-'+width)
 }
}
async function run(engine,out){
 // Keep desktop scrollbars enabled so a mobile frame cannot silently lose image width.
 const browser=await engine.launch(engine===chromium?{ignoreDefaultArgs:['--hide-scrollbars']}:undefined);
 try{
  const page=await browser.newPage({viewport:{width:1290,height:1040}});
  const errors=[];
  page.setDefaultTimeout(7500);
  page.on('pageerror',err=>errors.push(err.message));
  await page.route('**/*',route=>{
   const url=new URL(route.request().url());
   if(url.origin===origin&&['/index.html','/app.html','/live.html','/recipient.html'].includes(url.pathname)){
    return route.fulfill({path:path.resolve('build/design'+url.pathname),contentType:'text/html; charset=utf-8'})
   }
   errors.push(url.pathname);return route.abort()
  });
  const image=async name=>{
   if(engine===chromium)await page.screenshot({path:path.join(out,'design-'+name+'.png')})
  };
  await page.goto(origin+'/index.html#ownerCard');
  const frame=i=>page.frameLocator('iframe').nth(i);
  await frame(0).locator('#detailOwner').waitFor();
  await frame(1).locator('#ownerSheet[open]').waitFor();
  await frame(2).locator('#ownerName').waitFor();
  assert.equal(await frame(2).locator('#ownerName').inputValue(),'Екатерина');
  await image('owners');
  await frame(1).locator('#saveOwner').click();
  await frame(1).locator('#ownerSheet').waitFor({state:'hidden'});
  assert.equal(await frame(1).locator('#detailOwner .owner-name').innerText(),'Илья');
  await page.getByRole('button',{name:'Фото',exact:true}).click();
  await frame(0).locator('#rows .order-recipient').first().waitFor();
  await frame(1).locator('#assignOwner').waitFor();
  await frame(2).locator('#ownerSheet[open]').waitFor();
  const first=frame(0).locator('#rows .card').first();
  const layout=await first.evaluate(async card=>{
   await document.fonts.ready;
   const rect=q=>card.querySelector(q).getBoundingClientRect();
   const title=rect('.card-name'),meta=rect('.card-meta'),photo=rect('.photo');
   return {photo:photo.width,title:title.height,gap:meta.top-title.bottom,
    belowPhoto:card.getBoundingClientRect().bottom-photo.bottom}
  });
  assert.ok(Math.abs(layout.photo-193.5)<1&&Math.abs(layout.title-22.14)<1&&Math.abs(layout.gap-1)<1&&
   layout.belowPhoto<120,JSON.stringify(layout));
  console.log('COMPACT',engine.name(),JSON.stringify(layout));
  await image('gallery');
  await page.getByRole('button',{name:'Обзор',exact:true}).click();
  await frame(0).locator('#rows .order-recipient').first().waitFor();
  await frame(1).locator('#currentList .load-row').first().waitFor();
  await frame(2).locator('#bankPage').waitFor();
  await image('overview');
  await page.getByRole('button',{name:'Варианты',exact:true}).click();
  for(let i=0;i<3;i++){
   const card=frame(i).locator('#orderView[open][data-example]');
   await card.waitFor();
   await card.evaluate(async dialog=>{
    await document.fonts.ready;
    await dialog.querySelector('#detailZoom img').decode()
   })
  }
  await image('compare');
  for(const size of [320,390,430]){
   await page.locator('#deviceSize').selectOption({label:size+' px'});
   for(let i=0;i<3;i++){
    const f=frame(i),dialog=f.locator('#orderView');
    const fit=await dialog.evaluate(async node=>{
     await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
     const box=q=>node.querySelector(q).getBoundingClientRect();
     const photo=box('#detailZoom'),owner=box('#detailOwner'),zoom=box('#detailZoom svg');
     return node.scrollWidth<=node.clientWidth+1&&owner.left>photo.left&&owner.bottom<photo.bottom&&
      owner.top>photo.top+photo.height/2&&owner.right<zoom.left
    });
    assert.ok(fit,engine.name()+' preview '+i+' at '+size);
    if(size===390){
     await f.locator('#detailOwner').click();
     await f.locator('#ownerSheet[open]').waitFor();
     assert.ok(await f.locator('#photoView').isHidden());
     await f.locator('.dismiss-owner').click();
     await f.locator('#detailZoom').click();
     await f.locator('#photoView[open]').waitFor();
     await f.locator('#photoLarge').click();
     await f.locator('#photoView').waitFor({state:'hidden'})
    }
   }
  }
  await page.locator('#deviceSize').selectOption({label:'390 px'});
  await page.getByRole('button',{name:'Карточка',exact:true}).click();
  await frame(0).locator('#orderView[data-example="product"] #detailOwner').waitFor();
  await frame(1).locator('#itemEditor[open]').waitFor();
  await frame(2).locator('#parcelDialog[open]').waitFor();
  await page.getByRole('button',{name:'Приёмка',exact:true}).click();
  await frame(0).locator('#weighMode[aria-pressed=true]').waitFor();
  await frame(1).locator('#weightSheet[open]').waitFor();
  await frame(2).locator('#flowMode[aria-pressed=true]').waitFor();
  await frame(2).locator('#arrivalCount').waitFor();
  assert.equal(await frame(2).locator('#arrivalSummary select').count(),0);
  await image('receiving');
  await frame(2).locator('#live').click();
  await frame(2).locator('#eventKind').waitFor();
  assert.equal(await frame(2).locator('#eventKind').innerText(),'Посылка прибыла');
  assert.ok(await frame(2).locator('#weightSheet').isHidden());
  await page.locator('#reference').click();
  await frame(2).locator('#ownerSheet[open]').waitFor();
  assert.match(page.url(),/reference#gallery/);
  await page.goto(origin+'/live.html?screen=many');
  await page.locator('#rows.windowed .order-recipient').first().waitFor();
  assert.match(await page.locator('#orderCount').textContent(),/1200 из 1200/);
  await image('desktop');
  await page.goto(origin+'/live.html?screen=refund');
  const refund=page.locator('#refundDialog[open]'),refundCards=refund.locator('.parcel-card');
  await refundCards.first().waitFor();
  await refundCards.nth(0).locator('.photo').click();
  await refundCards.nth(0).locator('.refund-amount input').fill('5,00');
  await refundCards.nth(1).locator('.photo').click();
  await refundCards.nth(1).locator('select').selectOption('full');
  await page.locator('#refundTitle').click();
  for(const width of [1280,1160,1120,1024,768,320,390]){
   await page.setViewportSize({width,height:width>600?900:844});
   await refund.evaluate(async d=>{
    await document.fonts.ready;
    await Promise.all([...d.querySelectorAll('img')].slice(0,2).map(img=>img.decode()))
   });
   assert.ok(await refund.evaluate(d=>[d,d.querySelector('#refundRows'),...d.querySelectorAll('.refund-entry')].every(e=>e.scrollWidth<=e.clientWidth+1)),'refund overflow '+width);
   assert.ok(await refund.evaluate(d=>{
    const amounts=[...d.querySelectorAll('.refund-summary strong')];
    return amounts.every(a=>a.offsetTop===amounts[0].offsetTop)
   }),'refund amount alignment '+width);
   assert.ok(await refund.evaluate(d=>{
    const bottom=d.querySelector('#refundRows').getBoundingClientRect().bottom;
    return [...d.querySelectorAll('.refund-entry')].every(e=>e.getBoundingClientRect().bottom<=bottom)
   }),'refund controls below fold '+width);
   await image('refund-'+width)
  }
  await page.locator('#refundSave').click();
  await refund.waitFor({state:'hidden'});
  await peopleLayout(page,image);
  await page.goto(origin+'/recipient.html');
  const cards=page.locator('#myItems .my-item');
  await cards.first().waitFor();
  assert.equal(await cards.count(),2);
  assert.match(await page.locator('#myBalance').textContent(),/Декабрь · 01.*63,69 BYN/);
  for(const width of [1440,1024,768,320,390]){
   await page.setViewportSize({width,height:width>600?900:844});
   await page.evaluate(async()=>{await document.fonts.ready;await Promise.all([...document.querySelectorAll('#myItems img')].map(img=>img.decode()))});
   assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'recipient page overflow '+width);
   assert.ok(await page.locator('#myLoadButton').evaluate(b=>b.scrollWidth<=b.clientWidth+1),'clipped selector '+width);
   if(width===390)assert.equal(await cards.nth(0).locator('.recipient-title').evaluate(n=>n.offsetTop),
    await cards.nth(1).locator('.recipient-title').evaluate(n=>n.offsetTop));
   if(width===390||width===1440)await image('loads-'+width)
  }
  await page.locator('#myLoadButton').click();
  await page.locator('#orderOptions [data-value="1"]').waitFor();
  await image('choose-load');
  await page.locator('#orderOptions [data-value="1"]').click();
  assert.equal(await cards.count(),1);
  assert.match(await cards.first().textContent(),/Термокружка/);
  assert.match(page.url(),/#recipient-example\?load=1$/);
  await cards.first().click();
  assert.equal(await page.locator('#reportStep').innerText(),'1 из 1');
  await page.goBack();await page.locator('#reportItem').waitFor({state:'hidden'});
  await page.locator('#myScope [data-scope="all"]').click();
  assert.equal(await cards.count(),4);
  assert.equal(await cards.locator('.parcel-owner').count(),4);
  assert.match(page.url(),/#recipient-example\?load=all$/);
  assert.equal(await page.locator('#myBalance summary strong').textContent(),'9,95 BYN');
  await page.locator('#myBalance summary').click();
  assert.equal(await page.locator('#myBalance .report-payments').isVisible(),true);
  await image('all-loads');
  await page.locator('#myScope [data-scope="current"]').click();
  assert.equal(await cards.count(),2);
  assert.match(page.url(),/#recipient-example$/);
  await page.goto(origin+'/recipient.html?last');
  await cards.first().waitFor();
  assert.equal(await cards.count(),2);
  assert.equal(await page.locator('#myPeriod').innerText(),'Последний приход · Декабрь · 01');
  await image('last-load');
  await page.goto(origin+'/recipient.html?single');
  await cards.first().waitFor();
  assert.equal(await cards.count(),1);
  assert.ok(await page.locator('#myFilters').isHidden());
  assert.match(await page.locator('#myBalance').innerText(),/После взвешивания/);
  assert.equal(await page.locator('#myBalance .selection-total strong').count(),0);
  for(const width of [1440,1024,900,768,601,600,390,320]){
   await page.setViewportSize({width,height:width>600?900:844});
   await page.evaluate(async()=>{await document.fonts.ready;await document.querySelector('#myItems img').decode()});
   const card=await cards.first().boundingBox(),panel=await page.locator('#myBalance').boundingBox();
   const holder=await page.locator('#myItems').boundingBox();
   assert.ok(Math.abs(card.width-holder.width)<1,'single purchase fills the row at '+width);
   assert.ok(width>=900?panel.x+panel.width<=card.x:panel.y+panel.height<=card.y,'report flow at '+width);
   if(width===390)assert.ok(card.y<345,'first photo starts close to the balance');
   assert.ok(await page.locator('#myBalance summary strong').evaluate(n=>{
    const r=document.createRange();r.selectNodeContents(n);return r.getClientRects().length===1
   }),'balance must stay on one line at '+width);
   assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'single purchase overflow at '+width);
   if(width===390||width===1440)await image('single-'+width)
  }
  await cards.first().press('Enter');await page.locator('#reportItem').waitFor();
  assert.equal(await page.locator('#reportWeight').innerText(),'Нет данных');
  await page.goBack();await page.locator('#reportItem').waitFor({state:'hidden'});
  await page.goto(origin+'/recipient.html?long');
  await cards.first().waitFor();
  await page.locator('#myBalance summary').click();
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'long public name and amount');
  assert.ok(await page.locator('#myBalance strong').evaluateAll(amounts=>amounts.every(el=>{
   const r=document.createRange();r.selectNodeContents(el);
   return r.getClientRects().length===1 && el.scrollWidth<=el.clientWidth+1
  })),'long BYN amounts in the expanded balance stay on a single line');
  await image('recipient-long');
  assert.deepEqual(errors,[]);
  console.log('PASS',engine.name(),'design gallery, original, new recipient, virtual list')
 }finally{await browser.close()}
}
module.exports=async out=>{for(const engine of [chromium,firefox])await run(engine,out)};
