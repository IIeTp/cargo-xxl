// The examples below exercise the actual gallery, its history and the owner sheet.
$('storeStatus').textContent='Демо';
const unavailable=e=>{
 e.preventDefault();e.stopImmediatePropagation();
 notify('В макете внешние сервисы отключены')
};
for(const id of ['openPdf','ledgerAdd','pickStatement','uploadBill','take','choose','syncSingle','syncSelected','syncPdd','runAI','pddFileBtn','logout','loadModels','openPreview','copyPreview','copyReport','rotateReport','savePerson','productLink','commit','removePerson','live']){
 $(id)?.addEventListener('click',unavailable,true)
}
for(const id of ['aiKey','cfAccount'])if($(id))$(id).readOnly=true;
// Exercise the real scanner UI with demo labels and in-memory receipts only.
const demoFetch=window.fetch;
let nextReceipt=Math.max(0,...Array.from(arrivals.values(),r=>r.id))+1;
window.fetch=async (url,options)=>{
 if(url!=='/api/arrivals')return demoFetch(url,options);
 const {tracking,action}=JSON.parse(options.body),items=matches(tracking);
 if(!items.length)return Response.json({kind:'missing'});
 if(items.every(delivered))return Response.json({kind:'delivered'});
 if(!items.some(activeParcel))return Response.json({kind:'inactive',status:parcelState(items[0])});
 if(action==='undo')return Response.json({kind:'undone'});
 const receipt=arrivals.get(tracking);
 return Response.json(receipt?{kind:'repeat',receipt}:{kind:'new',receipt:{id:nextReceipt++,stamp:'2026-11-19 10:00:00'}})
};
if(['scan','weight','arrivals'].includes(scene)){
 $('live').removeEventListener('click',unavailable,true);
 $('live').onclick=()=>{
  if(flowMode){
   const next=orders.find(o=>o.tracking&&activeParcel(o)&&!receiptOf(o))||orders[0];
   return recordScan(next.tracking)
  }
  $('result').replaceChildren();$('lens').hidden=false;camera.showModal();cameraTitle();
  renderParcel(orders[0]);showWeight();
  sheet.addEventListener('close',()=>{camera.close();$('lens').hidden=true;initial()},{once:true})
 };
 if(scene==='weight')$('live').click()
}
if(scene==='refund'){
 switchPage('Bank');
 openRefund({id:100,date:'2026-11-18',cny:10000,byn:4540,free:4540,pdd:true});
 $('refundSave').onclick=()=>{
  $('refundDialog').close();
  notify('Демо · Возврат не записан')
 }
}else if(['product','edit','status','translate','compare','itemFirst','trackingFirst'].includes(scene)){
 orderView.dataset.example=scene;
 showOrder(orders[0]);
 if(scene==='itemFirst'){
  const avatar=el('span','avatar'),name=detailOwner.querySelector('.owner-name');
  const updateAvatar=()=>recipientAvatar(name.textContent==='Без получателя'?'':name.textContent,avatar);
  detailOwner.prepend(avatar);
  updateAvatar();
  new MutationObserver(updateAvatar).observe(name,{childList:true})
 }
 if(scene==='trackingFirst'){
  const person=el('span');
  person.innerHTML='<svg aria-hidden="true" viewBox="0 0 24 24"><circle cx="12" cy="8" r="4"/><path d="M4.5 21v-1a7.5 6 0 0 1 15 0v1"/></svg>';
  detailOwner.prepend(person)
 }
 if(scene==='edit')$('editOrder').click();
 if(scene==='status')$('detailStatus').click();
 if(scene==='translate')$('translateOrder').click()
}else if(scene.startsWith('owner')){
 showOrder(orders[0]);
 if(scene!=='ownerCard'){
  $('detailOwner').click();
  if(scene==='ownerNew'){
   $('ownerList').querySelector('.owner-new label').click();
   $('ownerName').value='Екатерина';
   $('ownerName').oninput()
  }else{
   $('ownerList').querySelector('input[value="Илья"]').click()
  }
 }
}else if(['gallery','selected','assign'].includes(scene)){
 if(scene!=='gallery'){
  for(const order of shownOrders.slice(0,3))order.selected=true;
  updateOrderSelection()
 }
 const pictures=()=>pageScroller().scrollTo(0,grid.getBoundingClientRect().top+pageOffset()-(pageScroll.clientHeight?pageScroll.getBoundingClientRect().top:document.querySelector('.shell').offsetHeight)-7);
 await document.fonts.ready;
 pictures();
 if(scene==='assign'){
  $('assignOwner').click();
  $('ownerList').querySelector('input[value="Илья"]').click()
 }
}
document.activeElement?.blur()
