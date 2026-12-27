// Compare the real UI on deterministic examples only. Never connect to a Cargo server.
const {chromium,firefox}=require('playwright');
const {PNG}=require('pngjs');
const fs=require('node:fs');
const path=require('node:path');
const assert=require('node:assert/strict');

const origin='http://127.0.0.1:18770';
const out='build/audit';
const widths=[320,390,600,601,768,1024,1440,2560];
const scenes=[
 ['orders','Покупки','#ordersPage','#rows .parcel-card'],
 ['product','Карточка товара','#orderView','#detailTitle'],
 ['people','Пользователи','#peoplePage','#peopleTitle'],
 ['loads','Грузы','#freightPage','#freightTitle'],
 ['bank','Списания','#bankPage','#bankTitle'],
 ['refund','Возврат','#refundDialog','#refundRows .parcel-card'],
 ['scan','Приёмка','#scanPage','#scanTitle'],
 ['weight','Взвешивание','#weightSheet','#weightTitle'],
 ['recipient','Личная страница','#myPurchases','#myItems .my-item']
];
const samples=[],issues=[],pictures=[];
const baseRef=process.env.DESIGN_BASE||'v1.0.25',revision=process.env.GITHUB_SHA||'';
const files=new Map();
for(const [version,root] of [['base','design-base'],['pr','.']]){
 for(const name of ['live','recipient']){
  files.set('/'+version+'/'+name+'.html',fs.readFileSync(path.join(root,'build/design',name+'.html')))
 }
}

// Ignore isolated rounding of photo channels, but report a wider change in tint
// or a single larger change. Text styles are always compared independently.
function pixelsChanged(before,after){
 if(before.equals(after))return false;
 const a=PNG.sync.read(before),b=PNG.sync.read(after);
 if(a.width!==b.width||a.height!==b.height)return true;
 const tolerance=Math.floor(a.width*a.height/1000);
 let differences=0;
 for(let i=0;i<a.data.length;i+=4){
  let delta=0;
  for(let j=i;j<i+4;j++)delta=Math.max(delta,Math.abs(a.data[j]-b.data[j]));
  if(!delta)continue;
  differences++;
  if(delta>3||differences>tolerance)return true
 }
 return false
}

async function measure(scope){
 await document.fonts.ready;
 const visible=e=>e.getClientRects().length&&getComputedStyle(e).visibility==='visible';
 const first=selector=>[...scope.querySelectorAll(selector)].find(visible);
 const frame=()=>new Promise(done=>requestAnimationFrame(()=>done()));
 const page=scope.closest('#pageScroll');
 const reset=()=>{
  window.scrollTo(0,0);
  if(page)page.scrollTop=0;
  scope.scrollTop=0
 };
 // Scroll anchoring and virtualisation can change the initial position as fonts load.
 reset();await frame();await frame();
 // Firefox cannot decode lazy images outside the viewport. Wait for the actual
 // visible set, including any newly mounted cards, without forcing a lazy load.
 const deadline=performance.now()+5000;
 for(let ready=0;ready<2;){
  reset();await frame();
  const pending=[...scope.querySelectorAll('img')].filter(img=>{
   if(!visible(img)||img.complete&&img.naturalWidth)return false;
   const r=img.getBoundingClientRect();
   return r.width&&r.height&&r.top<innerHeight&&r.bottom>0&&r.left<innerWidth&&r.right>0
  });
  if(pending.length&&performance.now()>deadline)throw Error('Не загружены видимые фото · '+pending.length);
  ready=pending.length?0:ready+1
 }
 const roles={
  heading:'h1,h2',title:'.card-name',variant:'.card-meta,#detailVariant',
  price:'.cardcost strong,.recipient-price strong,.ledger-item .ledger-amount b,.load-cost b',amount:'#detailPrice strong,.refund-summary strong',
  field:'input:not([type=checkbox],[type=radio],[type=hidden])'
 };
 const type={};
 for(const [role,selector] of Object.entries(roles)){
  const node=first(selector);
  if(!node)continue;
  const css=getComputedStyle(node);
  type[role]={family:css.fontFamily.split(',')[0].replaceAll('"',''),size:parseFloat(css.fontSize),
   weight:css.fontWeight,line:css.lineHeight,spacing:css.letterSpacing,numbers:css.fontVariantNumeric}
 }
 const compactText=new Set();
 for(const node of scope.querySelectorAll('small,button,label,span,p')){
  if(!visible(node)||!node.textContent.trim())continue;
  const size=parseFloat(getComputedStyle(node).fontSize);
  if(size<13)compactText.add(size+'px '+(node.id?'#'+node.id:node.className||node.localName))
 }
 // Gallery rows intentionally extend into the margins of their section.
 // Measure the document and its scroll containers, not the inner section.
 const containers=[document.documentElement,page,scope].filter(el=>el&&el.clientWidth&&
  (el===document.documentElement||getComputedStyle(el).overflowX!=='visible'));
 return {
  type,compactText:[...compactText].sort(),
  firstRowY:Math.round(first('.parcel-card,.account-row')?.getBoundingClientRect().top??0),
  fontLoaded:[...document.fonts].some(f=>f.family.includes('Adwaita UI')&&f.status==='loaded'),
  overflow:Math.max(0,...containers.map(el=>el.scrollWidth-el.clientWidth))
 }
}

async function accessibility(page,selector){
 await page.addScriptTag({path:require.resolve('axe-core/axe.min.js')});
 return page.evaluate(async root=>{
  const rules=['button-name','label','image-alt','select-name','link-name','nested-interactive',
   'color-contrast','target-size','scrollable-region-focusable','aria-valid-attr-value'];
  const {violations}=await axe.run(document.querySelector(root),{runOnly:{type:'rule',values:rules}});
  return violations.map(v=>({rule:v.id,impact:v.impact,targets:v.nodes.map(n=>n.target.join(' '))}))
 },selector)
}

async function tryScreens(page,engine){
 const smoke={gaps:{},checks:[]};
 const visit=async (key,selector)=>{
  const path=key==='recipient'?'recipient.html':'live.html?screen='+key;
  await page.goto(origin+'/pr/'+path);
  await page.locator(selector).first().waitFor();
  await page.evaluate(()=>document.fonts.ready)
 };
 for(const width of [320,360,375,386,390,412,600]){
  await page.setViewportSize({width,height:844});
  await visit('orders','#rows .parcel-card');
  const gap=await page.evaluate(()=>{
   const title=document.createRange();
   title.selectNodeContents(document.querySelector('#ordersTitle'));
   return document.querySelector('#openPdf').getBoundingClientRect().left-title.getBoundingClientRect().right
  });
  smoke.gaps[width]=Math.round(gap);
  if(gap<4)issues.push(engine.name()+' orders heading gap '+width+': '+gap)
 }
 await page.setViewportSize({width:390,height:844});
 await visit('bank','#statementRows .parcel-card');
 await page.click('#statement summary');
 await page.waitForSelector('#statementStats strong');
 await page.click('#statement summary');
 await page.click('#filterOther');
 await page.waitForSelector('#filterOther[aria-pressed=true]');
 await page.click('#filterMatch');
 await page.waitForSelector('#statementRows .parcel-card');
 smoke.checks.push('Bank details and filters');
 await visit('people','#accountRows .account-row');
 await page.click('#peoplePage .report-account summary');
 await page.waitForSelector('#accountPaid');
 await page.click('#peopleScope [data-scope=all]');
 await page.waitForSelector('#peopleScope [data-scope=all][aria-pressed=true]');
 smoke.checks.push('People details and scope');
 const links=page.locator('#accountRows .account-orders');
 await links.first().waitFor();
 for(const width of [861,1024,1160,1161,1440]){
  await page.setViewportSize({width,height:900});
  const misplaced=await links.evaluateAll(buttons=>buttons.filter(button=>{
   const name=button.parentElement.querySelector('.account-edit');
   const label=document.createRange();
   label.selectNodeContents(button);
   return Math.abs(button.getBoundingClientRect().left-name.getBoundingClientRect().left)>1 ||
    label.getClientRects().length!==1
  }).length);
  assert.equal(misplaced,0,'Purchase links under recipient names at '+width+'px')
 }
 await page.setViewportSize({width:390,height:844});
 smoke.checks.push('Desktop purchase links line up with recipient names');
 await visit('recipient','#myItems .my-item');
 const debt=await page.textContent('#myBalance summary strong');
 await page.click('#myBalance summary');
 await page.waitForSelector('#myBalance .report-payments strong');
 const subtotal=await page.textContent('#myBalance .selection-total strong');
 await page.click('#myScope [data-scope=all]');
 await page.waitForSelector('#myScope [data-scope=all][aria-pressed=true]');
 assert.equal(await page.textContent('#myBalance summary strong'),debt);
 assert.notEqual(await page.textContent('#myBalance .selection-total strong'),subtotal);
 smoke.checks.push('Recipient scope changes subtotal but not balance');
 await visit('refund','#refundRows .parcel-card');
 const left=await page.textContent('#refundLeft');
 await page.locator('#refundRows .card-name').first().click();
 await page.locator('#refundRows .refund-entry input').first().fill('5,00');
 assert.notEqual(await page.textContent('#refundLeft'),left);
 smoke.checks.push('Return amount changes the available balance');
 await visit('product','#detailTitle');
 await page.click('#orderView .delete-options summary');
 await page.waitForSelector('#orderRemoval button');
 smoke.checks.push('Removal controls expand without deletion');
 fs.writeFileSync(out+'/checks-'+engine.name()+'.json',JSON.stringify(smoke))
}

async function inspect(engine){
 const browser=await engine.launch();
 try{
  const page=await browser.newPage({deviceScaleFactor:1,reducedMotion:'reduce',timezoneId:'Europe/Minsk',locale:'ru-RU',serviceWorkers:'block'});
  page.setDefaultTimeout(7500);
  page.on('pageerror',error=>issues.push(engine.name()+' '+error.message));
  await page.route('**/*',route=>{
   const url=new URL(route.request().url()),body=files.get(url.pathname);
   if(url.origin===origin&&body)return route.fulfill({body,contentType:'text/html; charset=utf-8'});
   return route.abort()
  });
  for(const width of widths){
   await page.setViewportSize({width,height:width<=600?844:900});
   const capture=engine===chromium&&[390,1440].includes(width);
   for(const [key,name,scope,ready] of scenes){
    const row={key,name,width,engine:engine.name()};
    const id=[row.engine,width,key].join('-');
    try{
     let before;
     for(const version of ['base','pr']){
      const url=key==='recipient'?'recipient.html':'live.html?screen='+key;
      await page.goto(origin+'/'+version+'/'+url);
      await page.locator(ready).first().waitFor();
      const panel=page.locator(scope);
      await panel.waitFor();
      row[version]=await panel.evaluate(measure);
      if(!capture)continue;
      const shot=await page.screenshot({animations:'disabled',caret:'hide'});
      if(version==='base'){before=shot;continue}
      const changed=pixelsChanged(before,shot);
      fs.writeFileSync(out+'/'+id+'.png',shot);
      if(changed)fs.writeFileSync(out+'/'+id+'-base.png',before);
      pictures.push({name,width,id,changed});
      row.accessibility=await accessibility(page,scope)
     }
     if(!row.pr.fontLoaded)issues.push(id+' — не загрузился Adwaita UI');
     if(row.pr.overflow>Math.max(1,row.base.overflow))issues.push(id+' — новое переполнение на '+row.pr.overflow+' px');
     row.typeChanged=JSON.stringify(row.base.type)!==JSON.stringify(row.pr.type);
     samples.push(row)
    }catch(error){
     throw new Error(id+' — '+error.message,{cause:error})
    }
   }
   console.log(engine.name(),width,'px',scenes.length,'screens')
  }
  await tryScreens(page,engine)
 }finally{await browser.close()}
}

async function main(){
 for(const engine of [chromium,firefox])await inspect(engine);
 const diff=samples.filter(r=>r.typeChanged);
 const lines=['## Cargo XXL · проверка интерфейса','',
  'Проверено '+samples.length+' сочетаний экрана, ширины и браузера. Каждый пример открыт в обеих версиях.',
  'Различия в стилях текста — '+diff.length+'. Изменившиеся снимки — '+pictures.filter(p=>p.changed).length+' из '+pictures.length+'.','',
  'Снимки и проверки axe относятся к Chromium на ширине 390 и 1440 px. Заметки о мелком тексте и результаты статического анализа требуют проверки человеком.','',
  '| Экран | Типографика изменилась | Переполнение | Правила axe с замечаниями |',
  '| --- | --- | --- | --- |'];
 for(const [key,name] of scenes){
  const rows=samples.filter(r=>r.key===key);
  const tags=new Set(rows.flatMap(r=>(r.accessibility||[]).map(v=>v.rule)));
  lines.push('| '+[name,rows.filter(r=>r.typeChanged).length,Math.max(...rows.map(r=>r.pr.overflow))+' px',[...tags].join(', ')||'—'].join(' | ')+' |')
 }
 lines.push('','Подробности находятся в артефакте **design-audit**. Откройте index.html после распаковки.','',...issues.map(i=>'- '+i));
 if(process.env.GITHUB_STEP_SUMMARY)fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY,lines.join('\n')+'\n');
 assert.equal(samples.length,scenes.length*widths.length*2);
 assert.equal(issues.length,0,issues.join('\n'))
}
main().catch(e=>{console.error(e);issues.push(e.message);process.exitCode=1}).finally(()=>{
 fs.mkdirSync(out,{recursive:true});
 const data=JSON.stringify({baseRef,revision,samples,issues,pictures});
 fs.writeFileSync(out+'/audit.json',data);
 const template=fs.readFileSync('tests/design-report.html','utf8');
 fs.writeFileSync(out+'/index.html',template.replace('/*RESULTS*/',()=>data.replaceAll('<','\\u003c')))
});
