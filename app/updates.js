if(account?.super&&account.updates){
 const banner=$('updateBanner'),details=$('updateDetails'),button=$('installUpdate');
 const link=$('releaseLink'),summary=$('updateSummary');
 let updateTimer,offered='',waiting=false,checking=true;
 async function refresh(){
  try{
   const response=await fetch('/api/updates',{headers:requestHeaders,cache:'no-store',signal:AbortSignal.timeout(6000)});
   if(!response.ok)throw Error();
   const info=await response.json();
   if(waiting&&info.current===offered){location.reload();return}
   checking=info.enabled&&!info.checked;
   offered=info.latest;
   const pending=info.phase==='installing';
   if(!pending&&info.error)waiting=false;
   button.hidden=!info.installable;
   button.disabled=waiting;
   link.hidden=!offered;
   link.href='https://github.com/IIeTp/cargo-xxl/releases/tag/v'+offered;
   const state=!info.enabled?'Проверка обновлений отключена':pending?'Сохраняем резервную копию и обновляем сервер…':
    info.error==='install'?'Установить обновление не удалось. Сохранена прежняя версия.':
    info.error==='check'?'Проверить обновления не удалось. Следующая попытка через сутки.':
    offered?'Доступна версия '+offered+(info.container?'. Обновите образ, сохранив том с данными.':''):
    info.checked?'Установлена последняя версия':'Проверяем обновления…';
   summary.textContent='Сервер '+info.current+' · '+state;
   summary.hidden=false;
   details.textContent=state;
   banner.hidden=!offered&&!pending&&info.error!=='install'
  }catch{
   checking=false;
   if(waiting)details.textContent='Ожидаем перезапуска сервера…'
  }finally{clearTimeout(updateTimer);updateTimer=setTimeout(refresh,waiting||checking?3000:60000)}
 }
 button.onclick=async()=>{
  if(!offered||waiting||!confirm('Установить Cargo XXL '+offered+'? Сервер создаст резервную копию и перезапустится. Сохраните изменения во всех открытых вкладках.'))return;
  button.disabled=true;
  try{
   await postAccount('updates',{version:offered});
   waiting=true;clearTimeout(updateTimer);updateTimer=setTimeout(refresh,2000);details.textContent='Скачиваем и проверяем обновление…'
  }catch{details.textContent='Не удалось запустить обновление. Обновите страницу.';button.disabled=false}
 };
 refresh()
}
