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
if(scene.startsWith('owner')){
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
 const pictures=()=>scrollTo(0,grid.getBoundingClientRect().top+scrollY-document.querySelector('.shell').offsetHeight-7);
 await document.fonts.ready;
 pictures();
 if(scene==='assign'){
  $('assignOwner').click();
  $('ownerList').querySelector('input[value="Илья"]').click()
 }
}
document.activeElement?.blur()
