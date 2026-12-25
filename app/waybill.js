// Display units follow the slip. Only integer quantities cross the API.
const billGroups=[
 ['Груз',[
  ['number','Номер груза'],['date','Отправка, ДД.ММ'],
  ['pieces','Количество мест',0],['gross','Общий вес, кг',3],
  ['volume','Объём, м³',3],['density','Плотность, кг/м³',2]
 ]],
 ['Доставка в USD',[
  ['rate','Тариф за кг',2],['packing','Упаковка',2],['value','Стоимость товара',2],
  ['insurancePct','Страховой взнос, %',2],['insurance','Сумма страховки',2],['landing','Посадочный сбор',2],
  ['advance','Аванс',2],['discount','Скидка',2],['vat','НДС и расходы',2],
  ['inspection','Инспекционный сбор',2],['total','Итого за доставку, USD',2]
 ]]
];
const billFields=billGroups.flatMap(([,fields])=>fields);
const billUSD=n=>currencyText(n,'USD');
function billValue(n,places){
 if(places===undefined)return n;
 return (n/10**places).toFixed(places).replace('.',',')
}
function parseBillField(key,text,places){
 const s=text.trim();
 if(key==='number'){
  const code=s.toUpperCase();
  return /^[A-Z0-9-]{1,64}$/.test(code)&&/\d/.test(code)?code:null
 }
 if(key==='date'){
  const m=/^(\d{1,2})[./](\d{1,2})$/.exec(s);
  if(!m||+m[1]<1||+m[1]>[0,31,29,31,30,31,30,31,31,30,31,30,31][+m[2]]||+m[2]>12)return null;
  return m[1].padStart(2,'0')+'.'+m[2].padStart(2,'0')
 }
 const clean=s.replace(/\s/g,'');
 if(!/^\d+([.,]\d+)?$/.test(clean))return null;
 const [whole,fraction='']=clean.split(/[.,]/);
 if(fraction.length>places)return null;
 const n=Number(whole+fraction.padEnd(places,'0'));
 if(n>999999999||(!n&&['gross','pieces'].includes(key))||(key==='insurancePct'&&n>10000))return null;
 return n
}
// Keep litres and cents compatible with existing bills. Only add an exact
// integer when the printed value cannot be expressed in those units.
const billPrecision={volume:'volumeMl',landing:'landingMicros'};
function readBillField(b,key,text,places){
 const extra=billPrecision[key];
 b[key]=parseBillField(key,text,places);
 if(!extra)return;
 delete b[extra];
 if(b[key]!==null)return;
 const exact=parseBillField(key,text,6);
 if(exact===null)return;
 const scale=10**(6-places);
 b[key]=Math.floor((exact+scale/2)/scale);
 if(exact%scale)b[extra]=exact
}
function billFieldText(b,key,places){
 const exact=b[billPrecision[key]];
 return exact===undefined?billValue(b[key],places):billValue(exact,6).replace(/0+$/,'')
}
function billMath(b){
 const rounded=(a,c,scale)=>Number((BigInt(a)*BigInt(c)+BigInt(Math.floor(scale/2)))/BigInt(scale));
 const freight=rounded(b.gross,b.rate,1000),premium=rounded(b.value,b.insurancePct,10000);
 // Round the combined charge once when the landing fee has fractional cents.
 const landing=b.landingMicros===undefined?b.landing:
  Number((BigInt(b.gross)*BigInt(b.rate)*10n+BigInt(b.landingMicros)+5000n)/10000n)-freight;
 const other=b.packing+landing+b.vat+b.inspection-b.advance-b.discount;
 const sum=freight+b.insurance+other,problems=[];
 if(sum!==b.total)problems.push(['total','По расчёту получается '+billUSD(sum)+' вместо '+billUSD(b.total)+'.']);
 if((b.insurance===0)!==(b.insurancePct===0))problems.push(['insurance','Проверь сумму и процент страховки.']);
 else if(premium!==b.insurance)problems.push(['insurance','По ставке страховка составляет '+billUSD(premium)+'.']);
 const ml=b.volumeMl??b.volume*1000;
 if(ml&&Math.abs(rounded(b.gross,100000,ml)-b.density)>1)
  problems.push(['density','Плотность расходится с весом и объёмом.']);
 return {freight,other,sum,problems}
}
function billInsurance(b){
 if(b.insurance===null||b.insurancePct===null||(b.insurance===0)!==(b.insurancePct===0))return 'Проверить';
 return b.insurance?'Есть · '+(b.insurancePct/100).toLocaleString('ru-RU')+'%':'Нет'
}
const billDialog=$('billDialog'),billFile=$('billFile'),billTarget=$('billTarget');
let billJob=null,billImage=null,billEdit=false;
const billInput=key=>$('bill-'+key);
function chooseBill(){
 billFile.value='';billFile.click()
}
$('uploadBill').onclick=chooseBill;
$('billCancel').onclick=()=>billDialog.close();
billDialog.oncancel=e=>{if(loadBusy)e.preventDefault()};
billDialog.onclose=()=>{
 billJob?.abort();billJob=null;billImage=null;
 $('billTable').replaceChildren();$('billCell').replaceChildren();
 $('billInputs').replaceChildren();billFile.value=''
};
$('billAnother').onclick=()=>{billDialog.close();chooseBill()};
$('billManual').onclick=()=>{
 $('billSubtitle').textContent='Перенеси значения из накладной. Укажи ноль там, где нет начислений.';
 reviewBill({})
};
function beginBill(editing){
 billEdit=editing;
 $('billReading').hidden=editing;
 $('billReview').hidden=$('billFooter').hidden=true;
 $('billRetry').hidden=true;
 $('billProgress').hidden=false;$('billProgress').removeAttribute('value');
 $('billProgressText').textContent='Ищу таблицу на изображении…';
 $('billTitle').textContent=editing?'Изменить накладную':'Накладная карго 8777';
 $('billSubtitle').textContent=editing?'Карго 8777':'Фото обрабатывается в браузере и остаётся на устройстве.';
 $('billError').textContent='';$('billConfirm').checked=false;
 billDialog.showModal()
}
billFile.onchange=async()=>{
 const file=billFile.files[0];if(!file)return;
 beginBill(false);
 const job=billJob=new AbortController();
 try{
  const table=await billTable(file);
  if(job.signal.aborted)return;
  billImage=table;
  $('billProgressText').textContent='Загружаю модуль распознавания…';
  const {values,uncertain}=await readBill(table,job.signal,(current,total)=>{
   if(job.signal.aborted)return;
   $('billProgress').max=total;$('billProgress').value=current;
   $('billProgressText').textContent='Распознаю поля · '+current+' из '+total
  });
  if(!job.signal.aborted)reviewBill(values,uncertain)
 }catch(e){
  if(job.signal.aborted)return;
  $('billProgress').hidden=true;$('billRetry').hidden=false;
  $('billProgressText').textContent=billImage?'Не удалось запустить распознавание. Проверь подключение к серверу Cargo XXL и выбери файл ещё раз.':e.message
 }
};
function focusBillCell(key,title){
 if(!billImage)return;
 $('billZoomLabel').textContent=title+' на накладной';
 $('billCell').replaceChildren(billInk(billCrop(billImage,key)))
}
function reviewBill(values,uncertain=[]){
 const target=loads[selectedLoad]||sortedLoads().find(l=>l.waybill?.number===values.number)||
  sortedLoads().find(l=>!l.waybill&&l.name===values.number&&l.status!=='delivered');
 const targetId=target&&target.status!=='delivered'?target.id:0;
 billTarget.replaceChildren(optionFor(0,'Создать по номеру накладной',targetId),
  ...sortedLoads().filter(l=>l.status!=='delivered').map(l=>optionFor(l.id,loadName(l),targetId)));
 $('billDestination').hidden=!!selectedLoad;
 $('billSource').hidden=!billImage;
 if(billImage){
  $('billTable').replaceChildren(billImage.canvas);
  $('billConfidence').textContent=uncertain.length?'Проверь выделенные поля ('+uncertain.length+'). Нажми на поле, чтобы рассмотреть его на фото.':
   'Выбери поле, чтобы сверить его с фото.';
  $('billSubtitle').textContent='Проверь данные перед сохранением. На сервер попадут только значения полей.'
 }
 const inputs=$('billInputs');inputs.replaceChildren();
 for(const [heading,fields] of billGroups){
  const grid=el('div','bill-grid');inputs.append(el('h3','',heading),grid);
  for(const [key,title,places] of fields){
   const label=el('label','',title),input=el('input');
   label.htmlFor=input.id='bill-'+key;
   if(key==='total')label.className='bill-wide';
   input.value=billEdit?billFieldText(values,key,places):String(values[key]??'');
   if(!billEdit&&places!==undefined)input.value=input.value.replace('.',',');
   input.autocomplete='off';input.maxLength=places===undefined?64:14;
   if(places!==undefined)input.inputMode=places?'decimal':'numeric';
   if(key==='date')input.placeholder='ДД.ММ';
   if(uncertain.includes(key)){label.classList.add('bill-unsure');input.title='Сверь с оригиналом'}
   input.onfocus=()=>focusBillCell(key,title);
   input.oninput=()=>{
    label.classList.remove('bill-unsure');$('billConfirm').checked=false;
    $('billError').textContent='';checkBill()
   };
   label.append(input);grid.append(label)
  }
 }
 $('billReading').hidden=true;$('billReview').hidden=$('billFooter').hidden=false;
 $('billFields').scrollTop=0;$('billReview').scrollTop=0;
 focusBillCell(...billFields[0]);checkBill()
}
billTarget.onchange=()=>{$('billError').textContent='';checkBill()};
$('billConfirm').onchange=()=>checkBill();
function checkBill(){
 const b={carrier:'8777'},errors=[];
 for(const [key,title,places] of billFields){
  const input=billInput(key);
  readBillField(b,key,input.value,places);
  input.setAttribute('aria-invalid',String(b[key]===null));
  input.classList.remove('bill-mismatch');
  if(b[key]===null)errors.push(title)
 }
 $('billCoverage').textContent='Страховка · '+billInsurance(b)+(b.insurance?' · '+billUSD(b.insurance):'');
 const target=loads[selectedLoad||Number(billTarget.value)];
 const all=Object.values(loads);
 const used=all.find(l=>l.waybill?.number===b.number&&l!==target);
 const sameName=!target&&all.find(l=>l.name.toUpperCase()===b.number);
 const check=$('billCheck'),save=$('billSave');
 let issue='';
 if(errors.length)issue='Проверь поле «'+errors[0]+'».';
 else if(used)issue='Накладная уже в грузе «'+used.name+'». '+(used.status==='delivered'?'Он доставлен.':'Открой этот груз для обновления.');
 else if(sameName)issue='Груз с таким названием уже есть. Выбери его в списке.';
 const before=target?.waybill;
 $('billTargetNote').textContent=target?'Груз «'+target.name+'». '+(before&&!billEdit?'При сохранении накладная '+before.number+' будет заменена. ':'')+
   (configured(target)?'Сохранённые вес и оплата в BYN останутся без изменений.':''):
   'Название нового груза · '+(b.number||'из номера накладной');
 save.textContent=!target?'Создать груз':before?'Обновить накладную':'Сохранить накладную';
 const mismatches=errors.length?[]:billMath(b).problems;
 for(const [key] of mismatches)billInput(key).classList.add('bill-mismatch');
 $('billConfirmLine').hidden=!mismatches.length||!!issue;
 check.textContent=issue||mismatches.map(([,msg])=>msg).join(' ')||'Сумма сходится · '+billUSD(b.total);
 check.className=issue||mismatches.length?'bill-warning':'';
 save.disabled=!!issue||!!mismatches.length&&!$('billConfirm').checked;
 if(save.disabled)return null;
 return target?{action:'waybill',id:target.id,previous:before?.number,waybill:b}:{action:'create',name:b.number,waybill:b}
}
$('billForm').onsubmit=async e=>{
 e.preventDefault();
 if($('billReview').hidden)return;
 const request=checkBill();
 if(!request||!await submitLoad(request,$('billError')))return;
 billDialog.close();showLoads(selectedLoad);notify('Накладная сохранена')
};
const receipt=$('billReceipt');
$('dismissReceipt').onclick=()=>receipt.close();
function billBreakdown(b,group){
 const {freight,other,sum}=billMath(b);
 const info=$('receiptBody'),rows=el('div','bill-breakdown');
 info.replaceChildren(rows);
 function column(title){
  const section=el('section'),table=el('dl');
  section.append(el('h3','',title),table);rows.append(section);
  return table
 }
 function line(table,label,value,total=false){
  const row=el('div',total?'bill-line bill-total':'bill-line');
  row.append(el('dt','',label),el('dd','',value||'—'));
  table.append(row)
 }
 const parcel=column('Груз и страховка'),delivery=column('Доставка и сборы');
 for(const [key,title,places] of billFields){
  const money=places===2&&!['density','insurancePct'].includes(key);
  const text=money?(key==='landing'&&b.landingMicros!==undefined?billFieldText(b,key,places)+' USD':billUSD(b[key])):billFieldText(b,key,places);
  const cargo=!money||key==='value'||key==='insurance';
  line(cargo?parcel:delivery,title,text,key==='total');
  if(key==='rate')line(delivery,'Перевозка по весу',billUSD(freight))
 }
 if(!group.length||!group.every(weightOf)||weighed(group)>b.gross)return;
 const totals=new Map();
 for(const o of group){
  const key=whoKey(o)||'Без получателя';
  totals.set(key,(totals.get(key)||0)+weightOf(o))
 }
 const weights=[...totals.values()];
 const split=n=>n?splitMoney(n,weights):weights.map(()=>0);
 const shares=split(b.total),base=split(freight),insurance=split(b.insurance);
 info.append(el('h3','','По получателям в USD'),el('p','dim','Доли по весу всех взвешенных позиций. В баланс входит только фактическая оплата в BYN.'));
 [...totals.keys()].forEach((name,i)=>{
  const row=el('div','bill-share');
  row.append(el('b','',name),el('b','',billUSD(shares[i])));
  if(sum===b.total)row.append(el('small','','Перевозка '+billUSD(base[i])+' · Страховка '+billUSD(insurance[i])+
   (other||shares[i]!==base[i]+insurance[i]?' · Прочее с округлением '+billUSD(shares[i]-base[i]-insurance[i]):'')));
  info.append(row)
 });
}
function billIcon(shape){
 const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
 svg.setAttribute('class','section-icon');svg.setAttribute('viewBox','0 0 24 24');svg.setAttribute('aria-hidden','true');
 const path=document.createElementNS(svg.namespaceURI,'path');
 path.setAttribute('d',shape);
 svg.append(path);
 return svg
}
function billActions(tools,b,done){
 tools.replaceChildren();
 if(done)return;
 const edit=el('button','with-icon'),replace=el('button','with-icon');
 edit.append(document.querySelector('.shipment-edit').cloneNode(true),el('span','','Изменить'));
 replace.append($('uploadBill').querySelector('svg').cloneNode(true),el('span','','Загрузить заново'));
 for(const [button,label,run] of [[edit,'Изменить накладную',()=>{beginBill(true);reviewBill(b)}],
    [replace,'Загрузить заново',chooseBill]]){
  button.type='button';button.title=label;button.setAttribute('aria-label',label);
  button.onclick=()=>{if(receipt.open)receipt.close();run()};
  tools.append(button)
 }
}
function billFact(label,value){
 const row=el('div','bill-fact');
 row.append(el('dt','',label),el('dd','',value));
 return row
}
function billExtras(section,b){
 // Keep every non-zero amount in plain sight, even when the net effect is zero.
 const cost=section.querySelector('dl'),rest=el('dl');
 for(const [key,title] of billFields){
  if(!['advance','discount','vat','inspection'].includes(key))continue;
  (b[key]?cost:rest).append(billFact(title,billUSD(b[key])))
 }
 const n=rest.children.length;
 if(!n)return;
 const more=el('details','bill-extras'),toggle=el('summary');
 toggle.append(billIcon('m6 9 6 6 6-6'),'Ещё '+n+(n===1?' строка':' строки'),el('span','',billUSD(0)));
 more.append(toggle,rest);
 section.append(more)
}
function renderBill(l,group){
 const box=$('billSummary'),hint=$('billWeight'),b=l.waybill,done=l.status==='delivered';
 box.parentElement.classList.toggle('has-bill',!!b);box.hidden=!b;box.replaceChildren();hint.hidden=true;hint.replaceChildren();
 if(!b)return;
 const header=el('div','heading-tools'),lead=el('div'),tools=el('div','bill-actions');
 const title=el('h2','','Накладная');
 const file=billIcon('M5 3a1 1 0 0 1 1-1h8l5 5v14a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1zM14 2v6h5M9 12h6m-6 4h5');
 title.prepend(file);
 lead.append(title,el('p','dim',(b.number===l.name?'':b.number+' · ')+'Карго 8777 · Отправка '+b.date));
 billActions(tools,b,done);
 header.append(lead,tools);
 const facts=el('div','bill-snapshot');
 function column(title,pairs){
  const section=el('section'),table=el('dl');
  for(const [key,val] of pairs)table.append(billFact(key,val));
  section.append(el('h3','',title),table);
  facts.append(section);
  return section
 }
 const coverage=billInsurance(b);
 const cargo=column('Груз и страховка',[
  ['Количество мест',b.pieces],['Вес по накладной',billValue(b.gross,3)+' кг'],
  ['Объём',billFieldText(b,'volume',3)+' м³'],['Плотность',billValue(b.density,2)+' кг/м³'],
  ['Стоимость товара',billUSD(b.value)],['Страховка',coverage]
 ]);
 if(b.insurance&&coverage!=='Проверить'){
  const mark=cargo.querySelector('.bill-fact:last-child dd');
  mark.classList.add('bill-insured');
  mark.prepend(billIcon('M12 2 4 5v6q0 7 8 11 8-4 8-11V5zM8 11l3 3 5-5'))
 }
 const charges=[['Тариф за кг',billUSD(b.rate)],['Перевозка по весу',billUSD(billMath(b).freight)],
  ['Упаковка',billUSD(b.packing)],['Страховка',billUSD(b.insurance)],
  ['Посадочный сбор',billFieldText(b,'landing',2)+' USD']];
 billExtras(column('Доставка и сборы',charges),b);
 const sum=el('div','bill-amount');
 sum.append(el('span','','По накладной'),el('b','',billUSD(b.total)));
 box.append(header,facts);
 const warnings=billMath(b).problems;
 if(warnings.length)box.append(el('p','bill-warning',warnings.map(([,msg])=>msg).join(' ')));
 const footer=el('div','bill-footer'),open=el('button','with-icon','Все данные накладной');
 open.type='button';open.setAttribute('aria-haspopup','dialog');open.setAttribute('aria-controls',receipt.id);
 open.prepend(file.cloneNode(true));
 open.onclick=()=>{
  $('receiptNumber').textContent='№ '+b.number+' · Карго 8777';
  billBreakdown(b,group);
  billActions($('receiptActions'),b,done);
  receipt.showModal();receipt.scrollTop=0
 };
 footer.append(open,sum);
 box.append(footer);
 if(done)return;
 const left=b.gross-weighed(group),all=group.length&&group.every(weightOf);
 hint.hidden=false;
 if(configured(l)&&l.gross!==b.gross)hint.append(el('p','bill-warning','В накладной вес '+grams(b.gross)+'. В расчёте сохранён '+grams(l.gross)+'.'));
 if(left<0)hint.append(el('p','bill-warning','Вес позиций больше веса по накладной на '+grams(-left)+'. Проверь состав груза.'));
 else if(all){
  const apply=el('button','link','Подставить вес и упаковку');
  apply.type='button';apply.onclick=()=>{
   $('gross').value=b.gross;$('tare').value=left;previewDelivery();$('charge').focus()
  };
  hint.append(el('p','','Разница между весом по накладной и весом позиций · '+grams(left)+'. Проверь состав перед расчётом.'),apply)
 }else hint.append(el('p','','После взвешивания всех позиций здесь появится расчёт веса упаковки.'));
 hint.append(el('p','','По накладной '+billUSD(b.total)+'. Сумма в USD для справки. Укажи фактическую оплату карго в BYN с учётом допуслуг.'))
}
