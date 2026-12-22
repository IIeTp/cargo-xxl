const assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const source=file=>fs.readFileSync(__dirname+'/../app/'+file+'.js','utf8');
const sandbox={currencyText:(n,unit)=>n/100+' '+unit};
const {parseBillField:parse,billMath:calc,billInsurance:coverage,billGrid,billCells,billFields}=
 vm.runInNewContext(source('waybill-ocr')+'\n'+source('waybill').split('const billDialog=')[0]+
 '({parseBillField,billMath,billInsurance,billGrid,billCells,billFields})',sandbox);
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
console.log('PASS: waybill template, quantities, day/month, USD totals, insurance, density and blank sheets.');
