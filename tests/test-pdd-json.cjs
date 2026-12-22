const assert=require('node:assert/strict');
const fs=require('node:fs'),vm=require('node:vm');
const info=fs.readFileSync('app/import.js','utf8');
const read=vm.runInNewContext(info.slice(info.indexOf('function validPdd'),info.indexOf('function importSelected'))+
 '\n'+fs.readFileSync('app/pdd-json.js','utf8')+'\ndecodePddExport',{URL});
const id='260414-999999999999999',time='2026-04-13T17:10:30.000Z';
const image='https://img.pddpic.com/test/a.jpeg?imageMogr2/thumbnail/123x';
const order={order_sn:id,order_goods:[{goods_name:'Shoes',goods_number:2,spec:'Blue',thumb_url:image}],
 display_amount:608,order_amount:608,combined_order_status:4,pay_status:2,order_time:Date.parse(time)/1000};
const detail={orderDescList:[{key:' 物流公司：',value:'快递'},{key:'快递单号:',value:'JT12345678'},{key:'Other',value:'Excluded'}]};
for(const host of ['himg.pddugc.com','t00img.yangkeduo.com']){
 const from=domain=>read([{order:{...order,order_goods:[{...order.order_goods[0],thumb_url:image.replace('img.pddpic.com',domain)}]}}]).rows;
 assert.equal(from(host)[0]?.path,'test/a.jpeg');
 assert.equal(from(host+'.example.org').length,0);
 assert.equal(from(host+':8000').length,0)
}
const sample=read([{order,detail}]);
const withId=goods_id=>read([{order:{...order,order_goods:[{...order.order_goods[0],goods_id}]}}]).rows[0];
assert.equal(withId(123456789012).goodsId,'123456789012');
assert.equal(withId('9007199254740993').goodsId,'9007199254740993');
assert.equal(withId(Number.MAX_SAFE_INTEGER+1).goodsId,undefined);
assert.equal(withId('12&test=4').goodsId,undefined);
const refund={...order,combined_order_status:7,pay_status:4,order_status_prompt:'退款成功'};
assert.equal(read([{order:refund}]).rows[0].stage,'refunded');
for(const patch of [{pay_status:0},{order_status_prompt:'退款中'},{order_status_prompt:'部分退款成功'}])
 assert.equal(read([{order:{...refund,...patch}}]).rows.length,0);
assert.equal(sample.source,'pdd-order-export');
assert.equal(sample.rows.length,1);
assert.deepEqual(JSON.parse(JSON.stringify(sample.rows[0])),{id,date:'2026-04-14 01:10:30',cny:608,paid:true,
 stage:'completed',path:'test/a.jpeg',tracking:'JT12345678',carrier:'快递',original:'Shoes',qty:2,sku:'Blue'});
for(const [amount,total] of [['6.08',608],['6',600],['6.8',680],['0.01',1]]){
 const check={...order,order_amount:amount,order_amount_cent:total,display_amount:total};
 assert.equal(read([{order:check}]).rows[0].cny,total);
 assert.equal(read([{order:{...check,order_amount_cent:total+1}}]).rows.length,0);
 assert.equal(read([{order:{...check,order_amount:'8.08'}}]).rows.length,0)
}
const extra=read([{order,detail},{order:{...order,order_amount:655}},{order:{...order,order_goods:[...order.order_goods,...order.order_goods]}},
 {order:{...order,combined_order_status:5}},{order:{...order,pay_status:0}},{order:{...order,order_status_prompt:'退款成功'}}]);
assert.equal(extra.rows.length,1);assert.equal(extra.prices,1);assert.equal(extra.multiple,1);assert.equal(extra.skipped,5);
const camel=read([{order:{orderSn:id,orderGoods:[{goodsName:'Box',goodsNumber:1,thumbUrl:image}],combinedOrderStatus:2,displayAmount:200,orderTime:Date.parse(time)/1000}}]);
assert.equal(camel.rows.length,1);
assert.equal(camel.rows[0].tracking,'');
assert.equal(read([{order,detail:{orderDescList:[{key:'下单时间',value:'2026-04-15 01:23:02'}]}}]).rows[0].date,'2026-04-15 01:23:02');
const state={orders:{[id]:{sn:id,titleOrig:'Simple',titleRu:'Коробка',spec:'Green',thumbUrl:image,qty:1,pddStatus:3,stage:'china',orderTime:time,
 tracking:'YT11111111',kzTrack:'JY22222222',amountFen:400,notes:'Excluded'}},metadata:'Excluded'};
state.orders[id].goodsId='7890';
const snapshot=read(state);
assert.equal(snapshot.rows[0].goodsId,'7890');
assert.equal(snapshot.source,'pdd-status');assert.equal(snapshot.rows[0].date,'2026-04-14 01:10:30');
assert.equal(snapshot.rows[0].title,'Коробка');assert.equal(snapshot.rows[0].tracking,'YT11111111');
assert.ok(!JSON.stringify(snapshot).includes('Excluded'));
delete state.orders[id].tracking;
assert.equal(read(state).rows[0].tracking,'');
state.orders[id].stage='closed';assert.equal(read(state).rows.length,0);
assert.equal(read({orders:{other:1}}),null);
assert.equal(read({format:'cargo8777/pdd-1',rows:sample.rows}).rows.length,1);
assert.equal(read({format:'cargoxxl/pdd-1',rows:sample.rows}).source,'Cargo XXL');
console.log('PASS: Cargo XXL, pdd-order-export, pdd-status, Chinese time, price ambiguity, original Chinese tracking and order-only fields.');
