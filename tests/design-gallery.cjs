// Render only generated design files. The preview has no access to the server.
const {chromium,firefox}=require('playwright');
const assert=require('node:assert/strict');
const path=require('node:path');
const origin='http://127.0.0.1:18770';
async function run(engine,out){
 const browser=await engine.launch();
 try{
  const page=await browser.newPage({viewport:{width:1290,height:1040}});
  const errors=[];
  page.setDefaultTimeout(7500);
  page.on('pageerror',err=>errors.push(err.message));
  await page.route('**/*',route=>{
   const url=new URL(route.request().url());
   if(url.origin===origin&&['/index.html','/app.html','/live.html'].includes(url.pathname)){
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
  await image('gallery');
  await page.locator('#reference').click();
  await frame(2).locator('#ownerSheet[open]').waitFor();
  assert.match(page.url(),/reference#gallery/);
  await page.goto(origin+'/live.html?screen=many');
  await page.locator('#rows.windowed .order-recipient').first().waitFor();
  assert.match(await page.locator('#orderCount').textContent(),/1200 из 1200/);
  await image('desktop');
  assert.deepEqual(errors,[]);
  console.log('PASS',engine.name(),'design gallery, original, new recipient, virtual list')
 }finally{await browser.close()}
}
module.exports=async out=>{for(const engine of [chromium,firefox])await run(engine,out)};
