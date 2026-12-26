// Exercise both responsive layouts against the real C server. No external images.
const {chromium,firefox}=require('playwright');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {execFileSync,spawn}=require('node:child_process');
const {once}=require('node:events');
const art=require('./parcel-art.cjs');
const root=path.resolve(__dirname,'..');
async function run(engine,width){
 const temp=fs.mkdtempSync(path.join(os.tmpdir(),'manual-parcels-'));
 let server,browser,p;
 try{
  const db=path.join(temp,'test.sqlite3');
  const port=execFileSync('python3',['-c',[
   'import socket,sqlite3,sys',
   'with sqlite3.connect(sys.argv[1]) as db:',
   ' db.executescript(open("schema.sql").read())',
   ' db.executescript(open("src/bank.sql").read())',
   ' db.executemany("INSERT INTO bank_operations VALUES(?,?,?,?,?,0,?,0,1)",[',
   '  (1,"2026-03-10","2026-03-11",-10000,-4501,1),(2,"2026-03-11","2026-03-12",-1030,-470,1),',
   '  (3,"2026-03-11","2026-03-12",5000,2290,1),(4,"2026-03-11","2026-03-12",-2900,-1300,0)])',
   ' db.execute("INSERT INTO shipment(id,gross,tare,charge,sample) VALUES(1,1000,0,500,?)",("",))',
   'with socket.socket() as sock:',
   ' sock.bind(("127.0.0.1",0))',
   ' print(sock.getsockname()[1])'
  ].join('\n'),db],{cwd:root}).toString().trim();
  const base='http://127.0.0.1:'+port;
  server=spawn('./build/cargo',[db,'public/index.html',port],{cwd:root,stdio:['ignore','pipe','inherit']});
  assert.ok((await once(server.stdout,'data'))[0].toString().includes(base));
  browser=await engine.launch();
  p=await browser.newPage({locale:'ru-RU',viewport:{width,height:width<600?844:900},hasTouch:width<600});
  p.setDefaultTimeout(7500);
  const errors=[];
  p.on('console',m=>{if(m.type()==='error')console.error(m.text().slice(0,200))});
  p.on('pageerror',error=>{console.error(error);errors.push(error.message)});
  p.on('response',r=>{if(r.status()>=400&&r.url().startsWith(base))console.error(r.status(),r.url())});
  await p.route('https://images.example/**',route=>{
   assert.equal(route.request().headers().referer,undefined);
   const name=new URL(route.request().url()).pathname;
   if(name==='/broken')return route.fulfill({contentType:'text/plain',body:'not an image'});
   return route.fulfill({contentType:'image/svg+xml',body:art(name==='/lamp'?0:1)})
  });
  const headers={'X-Cargo':'8777'};
  const setup=await p.request.post(base+'/api/setup',{headers,data:{login:'testadmin',password:'only-in-tests-123'}});
  assert.equal(setup.status(),200);
  const state=async()=>await (await p.request.get(base+'/api/state',{headers})).json();
  const $=selector=>p.locator(selector),input=name=>$('#mpRows [name='+name+']');
  async function save(){
   const response=p.waitForResponse(r=>r.url()===base+'/api/manual');
   await $('#mpCreate').click();
   assert.equal((await response).status(),200);
   await $('#mp').waitFor({state:'hidden'});
   await $('#ordersPage').waitFor({state:'visible'})
  }
  const initial=await state();
  const created=await p.request.post(base+'/api/loads',{headers:{...headers,'X-Cargo-Space':initial.account.space},
   data:{version:initial.version,action:'create',name:'Декабрь',orders:[]}});
  assert.equal(created.status(),200);
  const {loadId}=await created.json();
  await p.goto(base+'/#orders');
  await $('#mpNew').click();
  assert.equal(await $('.mp-owner-name').textContent(),'Без получателя');
  await input('name').fill('Настольная лампа');
  await input('variant').fill('Оранжевая · USB-C');
  await input('price').fill('39,90');
  await input('cost').fill('36.32');
  await $('#mpRows [data-step="1"]').click();
  await $('.mp-owner').click();
  await $('#mpChoices input').fill('Анна');
  await $('#mpChoices .mp-link-action').click();
  await $('.mp-picture').click();
  const photo=$('#mpChoices input'),apply=$('#mpChoices .main');
  await photo.fill('https://images.example/broken');
  await $('.mp-preview[data-state=error]').waitFor();
  assert.ok(await apply.isDisabled());
  await photo.fill('https://images.example/lamp');
  await $('.mp-preview img').waitFor();
  await apply.click();
  if(width<600)await $('.mp-extra summary').click();
  await input('url').fill('https://shop.example/goods/10');
  await input('weight').fill('430');
  await $(width<600?'#mpAdd':'#mpAddRail').click();
  assert.equal(await $('.mp-owner-name').textContent(),'Без получателя');
  await input('name').fill('Беспроводные наушники');
  await input('variant').fill('Шалфей · Bluetooth');
  await $('.mp-picture').click();
  await photo.fill('https://images.example/phones');
  await $('.mp-preview img').waitFor();
  await apply.click();
  await $('.mp-owner').click();
  await $('#mpChoices input').fill('Илья');
  await $('#mpChoices .mp-link-action').click();
  await $('.pd-tab').first().click();
  assert.equal(await input('qty').inputValue(),'2');
  await $('#mpPurchase summary').click();
  await $('#mpMarket').selectOption({label:'Dewu'});
  await $('#mpPurchase summary').click();
  await $('#mpDelivery').click();
  await $('#mpTrack').fill('test-000123');
  await $('#mpCarrier').fill('SF Express');
  await $('#mpDelivery').click();
  await p.evaluate(()=>document.fonts.ready);
  assert.ok(await $('#mp').evaluate(m=>m.scrollWidth<=m.clientWidth+1&&[...m.querySelectorAll('.mp-editor,.mp-scroll,.mp-footer,.mp-header')].every(x=>x.scrollWidth<=x.clientWidth+1)));
  if(process.env.PARCEL_TOUR){
   fs.mkdirSync(process.env.PARCEL_TOUR,{recursive:true});
   await p.screenshot({path:path.join(process.env.PARCEL_TOUR,'manual-'+width+'.png')})
  }
  await save();
  const data=await state();
  assert.equal(data.orders.length,2);
  const [[,a],[,b]]=data.orders;
  assert.equal(data.orders[0][7],7980);
  assert.equal(data.orders[1][7],null);
  assert.deepEqual(data.saved[a],{who:'Анна',cost:3632,currency:'BYN',grams:430});
  assert.equal(data.saved[b].who,'Илья');
  assert.equal(data.manual[a].batch,data.manual[b].batch);
  assert.equal(data.manual[a].shop,'Dewu');
  assert.equal(data.parcelStatuses.TEST000123,'transit');
  await $('#rows .card-name').filter({hasText:'Настольная лампа'}).click();
  assert.equal(await $('#productLink').getAttribute('href'),'https://shop.example/goods/10');
  await $('#editOrder').click();
  await input('name').fill('Лампа с диммером');
  await save();
  const edited=await state();
  assert.equal(edited.orders[0][1],a);
  assert.equal(edited.orders[0][2],'Лампа с диммером');
  assert.equal(edited.orders.length,2);
  await $('#mpNew').click();
  await $('#mpDelivery').click();
  await $('#mpTrack').fill('TEST000123');
  assert.ok(await $('#mpCreate').isDisabled());
  await $('#mpMatch button').click();
  await input('name').fill('Кабель');
  await save();
  assert.equal((await state()).orders.length,3);
  await $('#goScan').click();
  await $('#track').fill('TEST000124');
  await $('#track').press('Enter');
  await $('#mpUnknown').click();
  assert.equal(await $('#mpTrack').inputValue(),'TEST000124');
  assert.equal(await $('#mpStage').inputValue(),'arrived');
  await input('name').fill('Тест приёмки');
  await $('#mpCreate').click();
  await $('#result .weigh input').first().waitFor();
  assert.ok((await state()).arrivals.TEST000124.id);
  await $('#goFreight').click();
  await $('#loadRow-'+loadId).click();
  await $('#collectParcels').click();
  await $('#mpFromLoad').click();
  assert.equal(await $('#mpLoad').inputValue(),String(loadId));
  await input('name').fill('Товар без трека');
  await $('#mpCreate').click();
  await $('#mp').waitFor({state:'hidden'});
  await $('#loadParcels').getByText('Товар без трека').first().waitFor();
  const final=await state();
  assert.equal(final.membership[final.orders.at(-1)[1]],loadId);
  await $('#goOrders').click();
  await $('#mpNew').click();
  await input('name').fill('Набор чашек');
  await input('price').fill('20');
  await $('#mpRows [data-step="1"]').click();
  await $('#mpPayment').click();
  assert.equal(await $('.mp-debit').count(),2);
  if(process.env.PARCEL_TOUR)await p.screenshot({path:path.join(process.env.PARCEL_TOUR,'manual-choices-'+width+'.png')});
  await $('#mpChoices input').fill('100.00');
  await $('.mp-debit').click();
  assert.equal(await $('#mpPortion').inputValue(),'18,00');
  assert.match(await $('.mp-portion-note').textContent(),/27,01 BYN/);
  await $('#mpPortion').fill('45,02');
  assert.ok(await apply.isDisabled());
  await $('.mp-portion-tools button').first().click();
  assert.equal(await $('#mpPortion').inputValue(),'18,00');
  await apply.click();
  assert.ok(await input('cost').evaluate(el=>el.readOnly));
  assert.equal(await input('cost').inputValue(),'18,00');
  await save();
  const first=(await state()).orders.at(-1)[1];
  assert.deepEqual((await state()).bankLinks[first],{payment:1,kind:'split',share:1800});
  await $('#rows .card-name').filter({hasText:'Набор чашек'}).click();
  await $('#editOrder').click();
  assert.equal(await input('cost').inputValue(),'18,00');
  await $('#mpPayment').click();
  assert.equal(await $('#mpPortion').inputValue(),'18,00');
  await $('#mpChoices').getByText('Отвязать платёж').click();
  assert.equal(await input('cost').inputValue(),'');
  assert.ok(await input('cost').isEditable());
  await $('#mpClose').click();
  await $('#mpChoices .mp-action-row').getByText('Закрыть').click();
  assert.equal((await state()).bankLinks[first].share,1800);
  await $('#goBank').click();
  await $('#filterOther').click();
  const partial=$('.ledger-unlinked').filter({hasText:'Часть платежа без пары'});
  assert.match(await partial.textContent(),/осталось 27,01 BYN/);
  await partial.getByText('Новая посылка').click();
  assert.equal(await $('#mpPortion').inputValue(),'27,01');
  assert.ok(await $('#mpPick').evaluate(el=>el.scrollWidth<=el.clientWidth+1));
  if(process.env.PARCEL_TOUR)await p.screenshot({path:path.join(process.env.PARCEL_TOUR,'manual-payment-'+width+'.png')});
  await apply.click();
  await input('name').fill('Лампа настольная');
  await $('.mp-picture').click();
  await photo.fill('https://images.example/lamp');
  await $('.mp-preview img').waitFor();
  await apply.click();
  await input('price').fill('30');
  await $(width<600?'#mpAdd':'#mpAddRail').click();
  await input('name').fill('Наушники с микрофоном');
  await $('.mp-picture').click();
  await photo.fill('https://images.example/phones');
  await $('.mp-preview img').waitFor();
  await apply.click();
  await input('price').fill('30');
  assert.equal(await input('cost').inputValue(),'13,50');
  await save();
  const complete=await state();
  assert.deepEqual(Object.values(complete.bankLinks).map(x=>x.share).sort((a,b)=>a-b),[1350,1351,1800]);
  await $('#mpNew').click();
  await input('price').fill('10');
  await $('#mpPayment').click();
  assert.equal(await $('.mp-debit').count(),1);
  assert.match(await $('.mp-debit').textContent(),/3%/);
  await $('#mpPick .mp-header button').click();
  await input('price').fill('');
  await $('#mpClose').click();
  await $('#goBank').click();
  await $('#filterMatch').click();
  assert.match(await $('#ledgerStatus').textContent(),/Списаний · 1 · Позиций · 3 · 45,01 BYN/);
  assert.equal(await $('#statementRows .ledger-item').count(),3);
  const popup=$('#removeDialog');
  const requests=[];
  p.on('request',req=>{if(req.url()===base+'/api/remove')requests.push(req.postDataJSON())});
  await $('#statementRows .ledger-item').first().click();
  await $('#orderRemoval').getByText('Удалить списание').click();
  await popup.waitFor();
  assert.match(await $('#removeSubject').innerText(),/45,01 BYN/);
  assert.match(await $('#removeEffect').innerText(),/позиций · 3/);
  assert.equal(await p.evaluate(()=>document.activeElement.id),'cancelRemoval');
  await p.keyboard.press('Escape');
  await popup.waitFor({state:'hidden'});
  assert.ok(await $('#orderView').isVisible());
  await $('#closeOrder').click();
  await $('#orderView').waitFor({state:'hidden'});
  await $('#goPeople').click();
  await $('.account-edit').filter({hasText:'Анна'}).click();
  await $('#removePerson').click();
  assert.match(await $('#removeEffect').innerText(),/Личная ссылка/);
  await $('#cancelRemoval').click();
  await $('#closePerson').click();
  await $('[aria-label="Платежи · Анна"]').click();
  await $('#paymentAmount').fill('12,50');
  await $('#savePersonChange').click();
  await $('#personDialog').waitFor({state:'hidden'});
  await $('[aria-label="Платежи · Анна"]').click();
  await $('#personHistory .remove-entry').click();
  assert.match(await $('#removeSubject').innerText(),/12,50 BYN/);
  await $('#cancelRemoval').click();
  await $('#closePerson').click();
  await $('.account-edit').filter({hasText:'Анна'}).click();
  await $('#removePerson').click();
  assert.ok(await $('#confirmRemoval').isDisabled());
  await $('#removeHistory').check();
  assert.ok(await $('#confirmRemoval').isEnabled());
  assert.match(await $('#removeEffect').innerText(),/12,50 BYN/);
  if(process.env.PARCEL_TOUR)await p.screenshot({path:path.join(process.env.PARCEL_TOUR,'remove-person-'+width+'.png')});
  await $('#cancelRemoval').click();
  await $('#closePerson').click();
  await $('#goOrders').click();
  await $('#rows .card-name').filter({hasText:'Лампа с диммером'}).click();
  await $('#orderRemoval').getByText('Удалить посылку').click();
  assert.ok(await $('#removeOne').isChecked());
  await $('#removeWhole').check();
  assert.match(await $('#removeTitle').innerText(),/всю посылку/);
  assert.ok(await popup.evaluate(d=>d.scrollWidth<=d.clientWidth+1));
  if(process.env.PARCEL_TOUR)await p.screenshot({path:path.join(process.env.PARCEL_TOUR,'remove-parcel-'+width+'.png')});
  await $('#cancelRemoval').click();
  assert.equal(requests.length,0);
  await $('#orderRemoval').getByText('Удалить посылку').click();
  assert.ok(await $('#removeOne').isChecked());
  const removed=p.waitForResponse(r=>r.url()===base+'/api/remove');
  const reload=p.waitForEvent('load');
  await $('#confirmRemoval').click();
  assert.equal((await removed).status(),200);
  await reload;
  assert.deepEqual(requests.map(r=>[r.confirm,r.kind,r.id,r.count]),[[true,'item',a,1]]);
  const remaining=await state();
  assert.ok(!remaining.saved[a]&&remaining.saved[b]);
  assert.equal(remaining.payments.length,1);
  assert.deepEqual(remaining.bankLinks,complete.bankLinks);
  await $('#goPeople').click();
  await $('.account-edit').filter({hasText:'Анна'}).click();
  await $('#removePerson').click();
  assert.ok(!await $('#removeHistory').isChecked());
  await $('#removeHistory').check();
  const person=p.waitForResponse(r=>r.url()===base+'/api/remove');
  const personReload=p.waitForEvent('load');
  await $('#confirmRemoval').click();
  assert.equal((await person).status(),200);
  await personReload;
  const after=await state();
  assert.equal(requests.length,2);
  assert.ok(requests[1].removePayments&&!after.recipients.includes('Анна'));
  assert.deepEqual(after.orders,remaining.orders);
  assert.deepEqual(after.payments,[]);
  await $('#goBank').click();
  await $('#filterCredit').click();
  const originalTotals=await $('#statementStats').innerText();
  await $('#statementRows').getByText('Связать с покупками').click();
  const lampShare=$('.refund-row').filter({hasText:'Лампа настольная'});
  const phonesShare=$('.refund-row').filter({hasText:'Наушники с микрофоном'});
  const amount=row=>row.locator('.refund-entry input');
  const saveRefund=async()=>{
   const saved=p.waitForResponse(r=>r.url()===base+'/api/refund'),loaded=p.waitForEvent('load');
   await $('#refundSave').click();
   assert.equal((await saved).status(),200);
   await loaded;
   await $('#statementRows .ledger-row').first().waitFor()
  };
  await lampShare.locator('strong').click();
  await amount(lampShare).fill('5,01');
  await $('#refundSearch').fill('с микрофоном');
  assert.equal(await lampShare.count(),0);
  await phonesShare.locator('label').click();
  await phonesShare.locator('select').selectOption('full');
  await amount(phonesShare).fill('18.00');
  assert.ok(await $('#refundSave').isDisabled());
  assert.equal(await $('#refundLeftLabel').textContent(),'Превышение');
  await amount(phonesShare).fill('13,48');
  await $('#refundChosen').click();
  assert.equal(await $('.refund-row').count(),2);
  assert.equal(await amount(lampShare).inputValue(),'5,01');
  await p.waitForFunction(()=>document.querySelectorAll('.refund-row img').length===2&&
   [...document.querySelectorAll('.refund-row img')].every(img=>img.naturalWidth>0));
  assert.equal(await $('#refundLeft').textContent(),'4,41 BYN');
  assert.ok(await $('#refundDialog').evaluate(d=>[d,d.querySelector('#refundRows')].every(e=>e.scrollWidth<=e.clientWidth+1)));
  if(process.env.PARCEL_TOUR)await p.screenshot({path:path.join(process.env.PARCEL_TOUR,'refund-'+width+'.png')});
  await saveRefund();
  const credited=await state();
  assert.deepEqual(credited.bankLinks,after.bankLinks);
  assert.deepEqual(credited.ledger,after.ledger);
  assert.equal(await $('#statementStats').innerText(),originalTotals);
  assert.equal(await $('#filterRefund').getAttribute('aria-pressed'),'true');
  assert.equal(await $('#statementRows .ledger-item').count(),2);
  assert.match(await $('#statementRows').innerText(),/Свободно 4,41 BYN/);
  assert.equal(await $('#filterAll').textContent(),'Все · 4');
  await $('#statementRows .ledger-item').filter({hasText:'Лампа настольная'}).click();
  assert.match(await $('#detailRefunds').innerText(),/5,01 BYN/);
  await $('#detailRefunds button').click();
  assert.equal(await amount(phonesShare).inputValue(),'13,48');
  await $('#refundCancel').click();
  await $('#closeOrder').click();
  await $('#orderView').waitFor({state:'hidden'});
  await $('#filterCredit').click();
  await $('#statementRows').getByText('Распределить остаток').click();
  await amount(lampShare).fill('9,42');
  await saveRefund();
  assert.ok(await $('#filterCredit').isHidden());
  await $('#statementRows').getByText('Изменить распределение').click();
  await lampShare.locator('label').click();
  await phonesShare.locator('label').click();
  assert.ok(await $('#refundSave').isDisabled());
  await $('#refundConfirm').check();
  await saveRefund();
  assert.deepEqual((await state()).creditLinks,{});
  assert.equal(await $('#filterCredit').getAttribute('aria-pressed'),'true');
  assert.equal(await $('#statementStats').innerText(),originalTotals);
  assert.deepEqual(errors,[]);
  console.log('PASS manual parcel',engine.name(),width)
 }catch(err){
  if(p&&process.env.PARCEL_TOUR){
   fs.mkdirSync(process.env.PARCEL_TOUR,{recursive:true});
   await p.screenshot({path:path.join(process.env.PARCEL_TOUR,'manual-error-'+width+'.png')}).catch(()=>{});
  }
  throw err
 }finally{
  await browser?.close();
  if(server&&server.exitCode===null){server.kill();await once(server,'exit')}
  fs.rmSync(temp,{recursive:true,force:true})
 }
}
(async()=>{await run(chromium,1366);await run(firefox,390)})().catch(err=>{console.error(err);process.exitCode=1});
