// Recipient links run before the administrator data is loaded. Keep media rendering independent of it.
function parcelImage(item,onMissing){
 const img=el('img','thumbnail'),path=item.path||item.photo;
 img.width=375;img.height=375;img.alt='';img.draggable=false;
 img.loading='lazy';img.decoding='async';img.referrerPolicy='no-referrer';
 const url=item.url||'https://img.pddpic.com/'+path;
 const fallback=()=>img.replaceWith(el('span','image-missing','Нет фото'));
 if(!path&&!item.url)return el('span','image-missing','Нет фото');
 img.onerror=()=>{img.onerror=onMissing||fallback;img.src=url};
 img.src=item.thumb||url+'?imageMogr2/format/webp/quality/90/thumbnail/512x9999%3E';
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
function parcelCard(items,{kind,open,select,interactive=false,bodyClass='card-body',onMissing,ignore}){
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
