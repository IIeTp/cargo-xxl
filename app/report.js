// Both the personal link and its admin preview run on the recipient report alone.
// Keep this independent of the authenticated order list, including in the viewer.
const recipientStatuses={waiting:'Ждёт отправки',transit:'В пути',signed:'Вручено в Китае',completed:'Сделка закрыта',
  delivered:'Доставлена',arrived:'Прибыла',returned:'Возврат',lost:'Утеряна',cancelled:'Отменена'};
function renderPurchases(result){
 const panel=$('myBalance'),list=$('myItems');
 panel.replaceChildren();list.replaceChildren();
 $('myName').textContent=result.name+' · Мои покупки';
 let goods=0,shipping=0,priced=0,rated=0,billableItems=0;
 list.append(el('h2','','Покупки · '+result.items.length));
 const cards=result.items.map(recipientItem);
 for(const [index,item] of cards.entries()){
  if(item.charged){
   billableItems++;
   if(item.cost!==null){goods+=item.cost;priced++}
   if(item.shipping!==null){shipping+=item.shipping;rated++}
  }
  list.append(recipientCard(cards,index,'my-item'))
 }
 const due=goods+shipping-result.paid,totals=el('div','account-totals');
 for(const [label,n] of [['Товары',billableItems&&!priced?null:goods],['Доставка',billableItems&&!rated?null:shipping],['Внесено',result.paid],[due<0?'Аванс':'К доплате',Math.abs(due)]]){
  const block=el('div');block.append(el('small','',label),el('strong',label==='К доплате'?'outstanding':'',byn(n)));totals.append(block)
 }
 panel.append(totals);
 if(priced<billableItems||rated<billableItems){
  const note=rated<billableItems?'Доставка учитывается только после взвешивания и расчёта тарифа.':'';
  panel.append(el('p','dim',['Предварительный баланс.',priced<billableItems?'Часть цен ещё уточняется.':'',note].filter(Boolean).join(' ')))
 }
 if(!result.items.length)list.append(el('p','dim','Покупки появятся здесь после назначения.'));
 list.hidden=panel.hidden=false
}
function recipientItem(item){
 const charged=!['cancelled','returned','lost'].includes(item.status);
 const shipping=charged?measuredCharge(item.grams,item.delivery):null;
 const cost=item.cost??null;
 const total=shipping!==null&&cost!==null?cost+shipping:null;
 return {...item,charged,shipping,cost,total,statusLabel:recipientStatuses[item.status]||'В пути'}
}
function recipientPrice(item){
 const value=item.total??item.cost,price=el('span','recipient-price'),primary=el('strong');
 if(value===null){
  primary.className='unknown';primary.textContent='Цена уточняется'
 }else{
  primary.textContent=(value/100).toFixed(2).replace('.',',');
  primary.append(el('span','byn-unit',' BYN'))
 }
 price.append(primary);
 if(item.total!==null){
  const truck=document.querySelector('.delivery-truck').cloneNode(true);
  truck.removeAttribute('aria-hidden');truck.setAttribute('role','img');truck.setAttribute('aria-label','С доставкой');
  price.append(truck)
 }
 if(item.cny!=null)price.append(el('span','recipient-yuan',currencyText(item.cny,'¥')));
 return price
}
function recipientCard(items,index,kind){
 const item=items[index],card=el('button',kind+' recipient-card parcel-card');
 card.type='button';card.setAttribute('aria-haspopup','dialog');
 card.setAttribute('aria-label','Открыть карточку · '+item.title);
 const cover=parcelCover(item),body=el('span','recipient-body');
 cover.append(el('span','tag '+item.status,item.statusLabel));
 const caption=el('span','recipient-caption');
 caption.append(el('span','recipient-title',item.title));
 const variant=[item.variant,item.qty>1||!item.variant?item.qty+' шт.':''].filter(Boolean).join(' · ');
 caption.append(el('span','recipient-variant',variant));
 body.append(recipientPrice(item),caption);
 if(!item.charged)body.append(el('span','recipient-note','Не входит в долг'));
 if(item.charged||item.grams){
  const weight=el('span','recipient-weight');
  if(item.grams)weight.append(el('span','weight-prefix','Фактический вес · '),grams(item.grams));
  else weight.textContent=recipientWeight(item.grams);
  body.append(weight)
 }
 if(item.charged&&item.grams)body.append(el('span','recipient-charge',recipientDelivery(item.shipping)));
 card.append(cover,body);
 card.onclick=()=>openRecipientItem(items,index,card);
 return card
}
let recipientViewer;
function openRecipientItem(items,index,origin){
 if(!recipientViewer)recipientViewer=createRecipientViewer();
 recipientViewer(items,index,origin)
}
function createRecipientViewer(){
 const dialog=$('reportItem'),zoom=$('reportMagnified'),photo=$('reportPicture');
 const back=$('leaveReportItem'),prev=$('reportPrev'),next=$('reportNext');
 const stack=typeof history!=='undefined'&&typeof history.pushState==='function'?history:null;
 let items,index,session,origin;
 function show(layer,restore=false){
  if(layer.open)return;
  if(!restore)stack?.pushState({recipientView:session,layer:layer.id},'');
  layer.showModal()
 }
 function dismiss(layer){
  if(stack?.state?.recipientView===session&&stack.state.layer===layer.id)stack.back();
  else layer.close()
 }
 for(const layer of [dialog,zoom])layer.oncancel=e=>{e.preventDefault();dismiss(layer)};
 if(stack)window.addEventListener('popstate',event=>{
  const target=event.state?.recipientView===session&&origin?.isConnected&&!origin.closest('[hidden],dialog:not([open])')?event.state.layer:null;
  if(zoom.open&&target!==zoom.id)zoom.close();
  if(target===dialog.id||target===zoom.id){
   show(dialog,true);
   if(target===zoom.id)show(zoom,true)
  }else if(dialog.open)dialog.close()
 });
 function draw(){
  const item=items[index];
  $('reportStep').textContent=(index+1)+' из '+items.length;
  prev.disabled=next.disabled=items.length===1;
  $('reportTitle').textContent=item.title;
  $('reportVariant').textContent=item.variant||'';
  $('reportVariant').hidden=!item.variant;
  $('reportQty').textContent=item.qty+' шт.';
  setProductLink($('reportProductLink'),item.goodsId);
  $('reportStatus').textContent=item.statusLabel;
  $('reportStatus').className='tag '+item.status;
  $('reportWeight').textContent=item.grams?grams(item.grams):'Нет данных';
  $('reportPrice').replaceChildren(recipientPrice(item));
  const parts=$('reportBreakdown');
  parts.classList.toggle('final',item.total!==null);
  if(!item.charged)parts.textContent='Не входит в долг';
  else if(item.total!==null){
   const part=(title,amount)=>{
    const text=el('span','',title+' ');text.append(el('b','',byn(amount)));return text
   };
   parts.replaceChildren(part('Товар',item.cost),el('span','','+'),part('Доставка',item.shipping))
  }else parts.textContent=!item.grams?'Цена не окончательная':item.shipping===null?'Доставка ещё не рассчитана':'Доставка '+byn(item.shipping);
  const missing=()=>{photo.disabled=true;$('reportImage').replaceChildren(el('span','image-missing','Нет фото'))};
  photo.disabled=false;
  if(item.photo||item.path||item.url){
   const img=parcelImage(item,()=>{if(img.isConnected)missing()});
   img.loading='eager';img.alt=item.title;
   $('reportImage').replaceChildren(img)
  }else missing();
  dialog.scrollTop=0
 }
 dialog.onscroll=()=>dialog.classList.toggle('past-photo',dialog.scrollTop>=photo.offsetHeight-64);
 const step=delta=>{index=(index+delta+items.length)%items.length;draw()};
 prev.onclick=()=>step(-1);next.onclick=()=>step(1);
 back.onclick=()=>dismiss(dialog);
 dialog.onkeydown=e=>{
  if(e.key==='ArrowLeft'||e.key==='ArrowRight'){e.preventDefault();step(e.key==='ArrowLeft'?-1:1)}
 };
 photo.onclick=()=>{
  const item=items[index],img=el('img');
  img.alt=item.title;img.referrerPolicy='no-referrer';
  img.onerror=()=>{img.onerror=null;img.src=$('reportImage').querySelector('img').src};
  img.src=item.url||'https://img.pddpic.com/'+(item.photo||item.path);
  $('closeReportPhoto').replaceChildren(img);show(zoom)
 };
 $('closeReportPhoto').onclick=()=>dismiss(zoom);
 return (list,i,card)=>{
  items=list;index=i;origin=card;session=Date.now();
  draw();show(dialog)
 }
}
