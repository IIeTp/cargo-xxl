// Exercise full pages and nested grids against synthetic data, without a server.
const assert=require('node:assert/strict');
const path=require('node:path');
const origin='http://127.0.0.1:18770';
const html=path.resolve(__dirname,'../public/index.html');
const title=i=>'Товар '+String(i).padStart(4,'0');
function fixture(){
 const state={version:1,orders:[],saved:{},loads:{1:{id:1,name:'Тест',status:'open',created:'2026-11-16 11:00:00'}},
  membership:{},recipients:['Тест'],payments:[],delivery:{},ledger:[],bankLinks:{}};
 for(let i=0;i<1200;i++){
  const id='261105-'+String(10000000000000+i);
  state.orders.push(['2026-11-16 11:00:00',id,title(i),'Вариант '+i,'商品','',1,3990,'ZTO','TRACK'+i,'sample/'+i+'.png']);
  state.saved[id]={who:'Тест',cost:1816,currency:'BYN'};
  if(i<600)state.membership[id]=1
 }
 return state
}
async function run(browser,width){
 const page=await browser.newPage({viewport:{width,height:844}});
 const errors=[],photos=new Set(),counts={width};
 page.setDefaultTimeout(7500);
 page.on('pageerror',e=>errors.push(e.message));
 await page.route('**/*',r=>{
  const req=r.request(),url=new URL(req.url());
  if(req.method()==='GET'){
   if(url.origin===origin&&url.pathname==='/')return r.fulfill({path:html,contentType:'text/html; charset=utf-8'});
   if(url.origin===origin&&url.pathname==='/api/state')return r.fulfill({json:fixture()});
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
  await page.evaluate(f=>scrollTo(0,document.documentElement.scrollHeight*f),fraction);
  await settle()
 };
 const check=box=>box.locator('.check input');
 await page.goto(origin+'/#orders');
 await card(0).waitFor();
 await measure('initial',cards);
 counts.photos=photos.size;
 assert.ok(counts.photos<48);
 assert.equal(await el('orderCount').textContent(),'Pinduoduo · 1200 из 1200');
 await check(card(0)).click();
 await jump(.5);
 await measure('middle',cards);
 assert.equal(await card(0).count(),0);
 assert.ok(await cards.evaluateAll(nodes=>nodes.some(n=>{
  const r=n.getBoundingClientRect();return r.top<=innerHeight/2&&r.bottom>=innerHeight/2
 })));
 await jump(1);await card(1199).waitFor();
 await measure('bottom',cards);
 await card(1199).click({position:{x:60,y:80}});
 assert.equal(await el('hint').textContent(),'Выбрано · 2');
 await jump(0);await card(0).waitFor();
 assert.ok(await check(card(0)).isChecked());
 await el('orderSearch').fill(title(1199));
 assert.equal(await cards.count(),1);
 assert.ok(await check(card(1199)).isChecked());
 await el('orderSearch').fill('');
 await el('checkShown').click();
 assert.equal(await el('hint').textContent(),'Выбрано · 1200');
 await jump(1);await card(1199).waitFor();
 assert.ok(await check(card(1199)).isChecked());
 await el('clearOrders').click();
 await card(1199).locator('.photo').scrollIntoViewIfNeeded();
 const y=await page.evaluate(()=>scrollY);
 await card(1199).locator('.photo').click();
 await el('orderView').waitFor();
 await el('nextOrder').click();
 assert.equal(await el('detailTitle').textContent(),title(0));
 await page.goBack();await el('orderView').waitFor({state:'hidden'});await settle();
 assert.ok(Math.abs(await page.evaluate(()=>scrollY)-y)<3,'return to list position');
 await el('goFreight').click();await el('loadRow-1').click();
 const list=el('loadParcels'),boxes=list.locator('.load-parcel');
 await boxes.first().waitFor();
 await measure('load',boxes);
 await el('allLoadParcels').click();
 assert.equal(await el('moveLoadParcels').textContent(),'Перенести · 600');
 await list.evaluate(n=>n.scrollTop=n.scrollHeight);
 const last=boxes.filter({hasText:title(599)});
 await last.waitFor();assert.ok(await check(last).isChecked());
 await last.click({position:{x:60,y:80}});
 assert.equal(await el('moveLoadParcels').textContent(),'Перенести · 599');
 await el('clearLoadPicks').click();
 assert.deepEqual(errors,[]);
 console.log('VIRTUAL',browser.browserType().name(),JSON.stringify(counts));
 await page.close()
}
module.exports=async browser=>{
 for(const width of [390,1440])await run(browser,width)
};
