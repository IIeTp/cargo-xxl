function marketplaceName(shop){
 if(shop?.startsWith('manual:'))return shop.slice(7)||'Вручную';
 return shop==='dewu'?'Dewu':shop==='1688'?'1688':shop==='taobao'?'Taobao':'Pinduoduo'
}
function shopPhoto(path,width=0){
 if(!path)return '';
 if(path.startsWith('https://'))return path;
 return 'https://img.pddpic.com/'+path+(width?'?imageMogr2/format/webp/quality/90/thumbnail/'+width+'x9999%3E':'')
}
function shopNumber(o){return o.orderId||o.id}
function shopReference(o){
 return o.market?marketplaceName(o.market)+' · '+shopNumber(o)+(o.parts>1?' · Часть '+o.part+' из '+o.parts:''):o.id
}
// Recipient links run before the administrator data is loaded. Keep media rendering independent of it.
function parcelImage(item,onMissing){
 const img=el('img','thumbnail'),path=item.path||item.photo;
 img.width=375;img.height=375;img.alt='';img.draggable=false;
 img.loading='lazy';img.decoding='async';img.referrerPolicy='no-referrer';
 const fallback=()=>img.replaceWith(el('span','image-missing','Нет фото'));
 if(!path&&!item.url)return el('span','image-missing','Нет фото');
 img.onerror=()=>{img.onerror=onMissing||fallback;img.src=item.url||shopPhoto(path)};
 img.src=item.thumb||item.url||shopPhoto(path,item.thumbWidth||512);
 return img
}
function parcelCover(item,open,onMissing){
 const photo=el(open?'button':'span','photo parcel-cover');
 if(open){
  photo.type='button';photo.setAttribute('aria-haspopup','dialog');
  photo.setAttribute('aria-label','Открыть карточку · '+item.title);
  if(typeof open==='function')photo.onclick=open
 }
 photo.append(parcelImage(item,onMissing));
 return photo
}
// The caller supplies the visible items and actions. No account data is read here.
// Use a native button for details, a label for pickers, and an article for mixed controls.
function parcelCard(items,{kind,open,select,interactive=false,bodyClass='card-content',onMissing,ignore}){
 const item=items[0],mixed=interactive||!!(open&&select);
 const card=el(mixed?'article':open?'button':'label','parcel-card '+kind);
 const cover=parcelCover(item,mixed&&!!open,onMissing);
 if(items.length>1){
  cover.classList.add('group-cover');
  for(const other of items.slice(1,open?4:items.length))cover.append(parcelImage(other));
  if(open&&mixed)cover.setAttribute('aria-label','Открыть посылку · позиций '+items.length)
 }
 const body=el(mixed?'div':'span',bodyClass);
 card.append(cover);
 let check=null;
 if(select){
  check=el('input');check.type='checkbox';check.checked=!!select.checked;
  if(item.id)check.value=item.id;
  check.setAttribute('aria-label',select.label||'Выбрать · '+item.title);
  if(select.change)check.onchange=()=>select.change(check.checked);
  const corner=el('span','check');corner.append(check);card.append(corner)
 }
 card.append(body);
 if(!mixed&&open){
  card.type='button';card.setAttribute('aria-haspopup','dialog');
  card.onclick=()=>open(card)
 }else if(open){
  card.onclick=e=>{
   if(e.target.closest('.check'))return;
   if(check&&card.closest('.selecting')){
    e.preventDefault();check.click();return
   }
   if((ignore&&e.target.closest(ignore))||window.getSelection?.()?.toString())return;
   open(card)
  }
 }else if(mixed&&check)cover.onclick=()=>{if(!check.disabled)check.click()};
 return {card,cover,body,check}
}
function syncSelectAll(input,selected,total){
 input.disabled=!total;
 input.checked=total>0&&selected===total;
 input.indeterminate=selected>0&&selected<total
}
function setGallerySelection(grid,active){
 if(grid.classList.contains('selecting')===active)return;
 grid.classList.toggle('selecting',active);
 setCardInert(grid,active)
}
function setCardInert(grid,active){
 for(const part of grid.querySelectorAll('.photo,.card-content,.card-body,button.tag'))part.inert=active
}

// These slots are shared with read-only reports, which run without the admin workspace.
function productCaption(title,variant,{action=false,titleClass='',variantClass=''}={}){
 const caption=el('span','gallery-name');
 const name=el(action?'button':'span','card-name '+titleClass);
 name.append(el('span','caption-text',title));
 name.title=title;
 caption.append(name,el('span','card-meta '+variantClass,variant));
 return caption
}
function productPrices(cny,{block=false,...values}={}){
 const tag=block?'div':'span',box=el(tag,'cardcost'),goods=el(tag,'goods-price');
 goods.append(el('strong'),el('small','goods-yuan',cny==null?'—':currencyText(cny,'¥')));
 box.append(goods,el(tag,'total-price'));
 updateProductPrices(box,values);
 return box
}
// Keep both price cells mounted when weighing, editing or recalculating a shipment.
function updateProductPrices(box,{cost=null,total=null,charged=true,refund='',unknown='Нет цены в BYN'}){
 function money(value,amount){
  value.classList.toggle('unknown',amount===null);
  value.textContent=amount===null?unknown:(amount/100).toFixed(2).replace('.',',');
  if(amount!==null)value.append(el('span','byn-unit',' BYN'))
 }
 const summary=box.lastElementChild;
 money(box.firstElementChild.firstElementChild,cost);
 summary.hidden=total===null&&!refund;
 summary.classList.toggle('shipped-price',total!==null&&charged&&!refund);
 summary.replaceChildren();
 if(summary.hidden)return;
 const price=el('strong');
 summary.append(price);
 if(refund){
  price.textContent=refund;
  summary.append(el('small','','Возврат'));
  return
 }
 money(price,total);
 if(charged){
  const icon=el('span','delivery-icon');
  icon.setAttribute('role','img');icon.setAttribute('aria-label','С доставкой');icon.title='С доставкой';
  icon.append(document.querySelector('.delivery-truck').cloneNode(true));
  summary.append(icon)
 }
 summary.append(el('small','',charged?'С доставкой':'Вне долга'))
}
