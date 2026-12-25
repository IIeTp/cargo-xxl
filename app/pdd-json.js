// Adapted field mapping from isaldin/pdd-status (src/parse.ts, src/model.ts)
// and aqni/pdd-order-export (src/export.ts). See PDD-LICENSES.txt for MIT notices.
// Project only order fields in the browser. Never post third-party JSON files.
function decodePddExport(packet){
 if(packet?.format==='cargoxxl/market-1'&&Array.isArray(packet.rows)){
  return {source:'Cargo XXL · Маркетплейсы',rows:packet.rows,skipped:0,prices:0,multiple:0}
 }
 if(['cargoxxl/pdd-1','cargo8777/pdd-1'].includes(packet?.format)&&Array.isArray(packet.rows)){
  return {source:'Cargo XXL',rows:packet.rows,skipped:0,prices:0,multiple:0}
 }
 const clean=v=>typeof v==='string'?v.replace(/\s+/gu,' ').trim():'';
 const field=(obj,key)=>obj?.[key]??obj?.[key.replace(/_([a-z0-9])/g,(_,letter)=>letter.toUpperCase())];
 // The first page may send orderAmount in yuan as text ("6.08" or "6"),
 // whereas numeric amounts are already hundredths. Check every supplied total.
 function orderPrice(o){
  const display=field(o,'display_amount'),cent=field(o,'order_amount_cent'),raw=field(o,'order_amount');
  const cny=display??cent??raw;
  if(!Number.isSafeInteger(cny)||cent!=null&&cent!==cny)return null;
  if(typeof raw!=='string')return raw==null||raw===cny?cny:null;
  const parts=raw.match(/^(\d{1,7})(?:\.(\d{1,2}))?$/);
  if(!parts)return null;
  const amount=Number(parts[1])*100+Number((parts[2]||'').padEnd(2,'0'));
  return amount===cny?cny:null
 }
 function indexDetailFields(list){
  const values=new Map();
  if(Array.isArray(list))for(const pair of list){
   const key=clean(pair?.key).replace(/[：:]$/,'').trim();
   if(key&&!values.has(key))values.set(key,clean(pair.value))
  }
  return values
 }
 function localTime(time){
  // order_time is in seconds, pdd-status uses ISO UTC. Restore PDD's UTC+8
  // wall time before matching the operation date in the bank statement.
  const ms=Number.isSafeInteger(time)?time*1000:typeof time==='string'&&/(?:Z|[+-]\d\d:\d\d)$/.test(time)?Date.parse(time):NaN;
  if(!Number.isFinite(ms)||ms<1420070400000||ms>4102444799000)return '';
  return new Date(ms+28800000).toISOString().slice(0,19).replace('T',' ')
 }
 function photo(url){
  if(typeof url!=='string')return '';
  try{
   const u=new URL(url,'https://mobile.yangkeduo.com/');
   if(!['img.pddpic.com','himg.pddugc.com','t00img.yangkeduo.com'].includes(u.hostname)||!/^https?:$/.test(u.protocol)||u.username||u.password||u.port)return '';
   return u.pathname.slice(1)
  }catch{return ''}
 }
 const isStatus=packet?.orders&&typeof packet.orders==='object'&&!Array.isArray(packet.orders);
 const entries=isStatus?Object.values(packet.orders):packet;
 if(!Array.isArray(entries)||!entries.length||!entries.some(e=>isStatus?e?.sn&&e?.orderTime:e?.order&&field(e.order,'order_sn')))return null;
 const rows=[];
 let prices=0,multiple=0;
 for(const entry of entries){
  const o=isStatus?entry:entry?.order;
  if(!o)continue;
  const status=isStatus?o.pddStatus:field(o,'combined_order_status');
  const prompt=clean(isStatus?o.statusPrompt:field(o,'order_status_prompt'));
  const pay=isStatus?null:field(o,'pay_status');
  const refunded=status===7&&pay===4&&prompt==='退款成功';
  if(!refunded&&(![2,3,4].includes(status)||/退款|取消|关闭|退货|售后|待付款/.test(prompt)||isStatus&&o.stage==='closed'||pay!=null&&pay!==2))continue;
  const goods=isStatus?[o]:field(o,'order_goods');
  if(!Array.isArray(goods)||!goods[0]||goods.length!==1){multiple++;continue}
  const item=goods[0],details=indexDetailFields(entry.detail?.orderDescList);
  const cny=isStatus?o.amountFen:orderPrice(o);
  if(cny==null){prices++;continue}
  const row={
   id:clean(isStatus?o.sn:field(o,'order_sn')),
   date:details.get('下单时间')||localTime(isStatus?o.orderTime:field(o,'order_time')),
   original:clean(isStatus?o.titleOrig:field(item,'goods_name')),sku:clean(item.spec),
   qty:isStatus?o.qty:field(item,'goods_number'),path:photo(isStatus?o.thumbUrl:field(item,'thumb_url')),
   cny,tracking:clean(isStatus?o.tracking:field(o,'tracking_number')||details.get('快递单号')).replace(/\s/g,''),
   stage:refunded?'refunded':/已签收|已妥投/.test(prompt)?'signed':({2:'waiting',3:'transit',4:'completed'})[status],
   carrier:details.get('物流公司')||'',paid:true
  };
  const goodsId=field(item,'goods_id');
  if((typeof goodsId==='string'||Number.isSafeInteger(goodsId))&&/^[1-9]\d{0,31}$/.test(goodsId))row.goodsId=String(goodsId);
  if(isStatus&&clean(o.titleRu))row.title=clean(o.titleRu).slice(0,512);
  if(validPdd(row))rows.push(row)
 }
 return {source:isStatus?'pdd-status':'pdd-order-export',rows,skipped:entries.length-rows.length,prices,multiple}
}
