// Both Dewu handoff and JSON exports use the same order-level paid amount.
// Only fields from this projection can reach /api/orders or the translator.
async function decodeDewu(packet){
 if(packet.version!==1||packet.market!=='dewu'||packet.timeZone!=='Asia/Shanghai'||
    packet.demo||!Array.isArray(packet.orders)||packet.orders.length>100000)return null;
 if(!globalThis.crypto?.subtle)throw Error('Для импорта Dewu открой Cargo XXL по HTTPS или на 127.0.0.1.');
 const token=s=>typeof s==='string'&&/^[a-zA-Z0-9_-]{1,36}$/.test(s);
 const product=s=>typeof s==='string'&&/^[1-9]\d{0,31}$/.test(s)?s:undefined;
 const money=n=>Number.isSafeInteger(n)&&n>0&&n<=999999999;
 const text=v=>typeof v==='string'?v.replace(/\s+/gu,' ').trim():'';
 const enc=new TextEncoder();
 async function identify(order,line){
  const bytes=await crypto.subtle.digest('SHA-256',enc.encode('dewu/main/'+order+'/'+line));
  return 'dw-'+Array.from(new Uint8Array(bytes,0,16),v=>v.toString(16).padStart(2,'0')).join('')
 }
 const stages=new Map([['待发货','waiting'],['待收货','transit'],['已发货','transit'],['已签收','signed'],['交易成功','completed'],
  ['Ждёт отправки','waiting'],['Отправлен','transit'],['В пути','transit'],['Вручён','signed'],['Завершён','completed']]);
 const excluded=new Set(['待付款','交易关闭','已取消','已退款','退款成功','Ждёт оплаты','Закрыт','Отменён']);
 const rows=[],warnings=[];
 let skipped=0,allocated=0,uncertain=0,photos=0;
 function orderRows(order){
  const {orderId,items,shipments=[],createdChina:date,status,paidCny100:total}=order||{};
  if(!token(orderId)||!money(total)||order.paid===false||excluded.has(status))return null;
  if(typeof date!=='string'||!/^20\d\d-\d\d-\d\d \d\d:\d\d:\d\d$/.test(date))return null;
  const time=new Date(date.replace(' ','T')+'Z');
  if(!Number.isFinite(+time)||time.toISOString().slice(0,19).replace('T',' ')!==date)return null;
  if(!Array.isArray(items)||!items.length||items.length>1000||!Array.isArray(shipments))return null;
  const routes=new Map(),counts=new Map();
  for(const s of shipments){
   if(!token(s?.subOrderId)||routes.has(s.subOrderId))return null;
   routes.set(s.subOrderId,s)
  }
  for(const item of items){
   if(!item||item.subOrderId!=null&&!token(item.subOrderId))return null;
   counts.set(item.subOrderId,(counts.get(item.subOrderId)||0)+1)
  }
  const lines=[],seen=new Set();
  for(const item of items){
   const {subOrderId,qty,listedUnitCny100:unit}=item;
   const goodsId=product(item.goodsId),skuId=product(item.skuId);
   if(!Number.isInteger(qty)||qty<1||qty>9999||items.length>1&&!money(unit))return null;
   // Prefer a stable Dewu suborder. Never use array indices, names or tracks
   // as item identifiers, even when two rows are sent in the opposite order.
   const sub=subOrderId||(routes.size===1?shipments[0].subOrderId:undefined);
   const lineId=sub&&counts.get(subOrderId)===1?sub:skuId?'sku-'+skuId:goodsId?'spu-'+goodsId:null;
   if(!token(lineId)||seen.has(lineId))return null;
   seen.add(lineId);
   const s=routes.get(sub);
   const raw=text(s?.tracking).replace(/[\s-]/g,'').toUpperCase();
   const ambiguous=s?.trackingConflict===true||raw&&!/^[A-Z0-9]{6,48}$/.test(raw)||!s&&routes.size>0;
   const tracking=ambiguous?'':raw;
   const carrier=tracking?text(s?.carrier):'';
   const stage=!ambiguous&&s?.receivedInChina===true?'signed':stages.get(status)||(tracking?'transit':undefined);
   const path=typeof item.photo==='string'&&marketImage('dewu',item.photo)?item.photo:'';
   const row={market:'dewu',account:'main',orderId,lineId,date,original:text(item.original),sku:text(item.sku),
    qty,paid:true,goodsId,skuId,path,carrier,tracking,stage};
   if(!row.original||row.original.length>512||row.sku.length>512||carrier.length>96)return null;
   lines.push({row,ambiguous,weight:items.length===1?1n:BigInt(unit)*BigInt(qty)})
  }
  // Largest remainders with a deterministic tie break. No floating-point
  // currency arithmetic and no repeated checkout total on individual items.
  const sum=lines.reduce((n,x)=>n+x.weight,0n);
  let left=total;
  for(const line of lines){
   const amount=BigInt(total)*line.weight;
   line.row.cny=Number(amount/sum);
   line.remainder=amount%sum;left-=line.row.cny
  }
  const sorted=[...lines].sort((a,b)=>a.remainder===b.remainder?(a.row.lineId<b.row.lineId?-1:1):a.remainder>b.remainder?-1:1);
  for(let i=0;i<left;i++)sorted[i].row.cny++;
  if(lines.some(x=>x.row.cny<1))return null;
  return lines
 }
 for(const order of packet.orders){
  const lines=orderRows(order);
  if(!lines){skipped++;continue}
  if(lines.length>1)allocated++;
  for(const {row,ambiguous} of lines){
   if(ambiguous)uncertain++;
   if(!row.path)photos++;
   rows.push(row)
  }
  if(rows.length>100000)return null
 }
 for(let i=0;i<rows.length;i+=64){
  await Promise.all(rows.slice(i,i+64).map(async r=>{r.id=await identify(r.orderId,r.lineId)}))
 }
 if(allocated)warnings.push('Оплата распределена по товарам в заказах · '+allocated);
 if(uncertain)warnings.push('Трек требует проверки · '+uncertain);
 if(photos)warnings.push('Без фото · '+photos);
 if(skipped)warnings.push('Пропущено заказов без подтверждённой оплаты или однозначного состава · '+skipped);
 return {source:'Dewu',rows,skipped:0,warnings}
}
