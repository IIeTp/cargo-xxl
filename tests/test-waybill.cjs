const assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const source=file=>fs.readFileSync(__dirname+'/../app/'+file+'.js','utf8');
const sandbox={currencyText:(n,unit)=>n/100+' '+unit};
const {parseBillField:parse,billMath:calc,billInsurance:coverage,billGrid,billCells,billFields,readField,fieldText}=
 vm.runInNewContext(source('waybill-ocr')+'\n'+source('waybill').split('const billDialog=')[0]+
 '({parseBillField,billMath,billInsurance,billGrid,billCells,billFields,readField:globalThis.readBillField,fieldText:globalThis.billFieldText})',sandbox);
assert.deepEqual(Object.keys(billCells).sort(),Array.from(billFields,x=>x[0]).sort());
assert.equal(Object.keys(billCells).length,17);
assert.equal(parse('gross','42,35',3),42350);
assert.equal(parse('pieces','2.3',0),null);
assert.equal(parse('discount','',2),null);
assert.equal(parse('total','12.345',2),null);
assert.equal(parse('date','2.9'),'02.09');
assert.equal(parse('date','29.02'),'29.02');
assert.equal(parse('date','31.06'),null);
assert.equal(parse('number','04-08-test7-1'),'04-08-TEST7-1');
const b={gross:4600,volume:100,density:4600,rate:300,packing:100,total:1580,advance:100,discount:50,
 value:10000,insurancePct:100,insurance:100,vat:50,inspection:20,landing:80};
assert.equal(calc(b).sum,1580);
assert.equal(calc(b).problems.length,0);
assert.equal(coverage(b),'Есть · 1%');
assert.equal(coverage({...b,insurance:0,insurancePct:0}),'Нет');
assert.equal(coverage({...b,insurance:0}),'Проверить');
assert.equal(calc({...b,insurance:0}).problems.length,2);
assert.equal(calc({...b,density:7}).problems[0][0],'density');
const w=1200,h=800,data=new Uint8ClampedArray(w*h*4).fill(255);
const sample={width:w,height:h,getContext:()=>({getImageData:()=>({data})})};
assert.throws(()=>billGrid(sample),/таблицу/);
for(const [y,x] of [[0,971],[38,621],[80,621],[141,971],[187,971],[225,875],[262,875],[299,971],[346,621],[399,971],[462,971]]){
 const row=(y+105)*w+90;
 data.fill(0,row*4,(row+x+1)*4)
}
assert.deepEqual(Array.from(billGrid(sample)),[90,105,971,462]);
// Taller export, edge-to-edge rules and photo inside a merged cell.
for(const [width,height,margin] of [[796,459,0],[895,524,40],[629,361,140]]){
 data.fill(255);
 const lines=[0,80,198,315,416,495,575,654,752,864,1000];
 lines.forEach((offset,i)=>{
  const y=70+Math.round(height*offset/1000);
  const length=Math.round(width*([1,2,8].includes(i)?.64:[5,6].includes(i)?.90:1));
  data.fill(0,4*(y*w+margin),4*(y*w+margin+length+1))
 });
 assert.deepEqual(Array.from(billGrid(sample)),[margin,70,width,height])
}
const fine={...b,gross:15300,density:12399,rate:300,packing:0,total:4677,
 advance:0,discount:0,insurancePct:0,insurance:0,vat:0,inspection:0};
readField(fine,'volume','0,1234',3);
readField(fine,'landing','0.76542',2);
assert.equal(fine.volume,123);
assert.equal(fine.volumeMl,123400);
assert.equal(fine.landing,77);
assert.equal(fine.landingMicros,765420);
assert.equal(fieldText(fine,'volume',3),'0,1234');
assert.equal(fieldText(fine,'landing',2),'0,76542');
assert.equal(fieldText(b,'volume',3),'0,100');
assert.equal(calc(fine).problems.length,0);
assert.equal(calc({...fine,gross:15301,rate:301,total:4692,density:12400}).sum,4682);
readField(fine,'landing','0.1234567',2);
assert.equal(fine.landing,null);
console.log('PASS: waybill template, quantities, day/month, USD totals, insurance, density and blank sheets.');
