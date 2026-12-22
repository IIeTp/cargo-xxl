const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const assert=require('node:assert/strict'),{execFileSync:run}=require('node:child_process');
const moduleText=fs.readFileSync(path.join(__dirname,'../app/reader.min.js'),'utf8');
const {scan}=vm.runInNewContext(moduleText+';ParcelCode',{TextDecoder,TextEncoder});
function label(type,text) {
 return run('zint',['-b',type,'--notext','--quietzones','--scale=2','--direct','--filetype=PNG','-d',text]);
}
function read(png,angle,live=false) {
 const input=run('magick',['png:-','-background','white','-rotate',String(angle),'-depth','8','pam:-'],{input:png,maxBuffer:16000000});
 const n=input.indexOf('ENDHDR\n')+7, h=input.subarray(0,n).toString();
 const [w,height,depth]=['WIDTH','HEIGHT','DEPTH'].map(k=>Number(h.match(new RegExp(k+' (\\d+)'))[1]));
 const pixels=new Uint8ClampedArray(w*height*4);
 for(let i=0;i<w*height;i++){
  const lum=input[n+i*depth];
  pixels.set([lum,lum,lum,255],i*4);
 }
 return scan(pixels,w,height,live);
}
for (const [type,code] of [['CODE128','JT001230567823'],['CODE39','SF01234567'],['CODE93','YT032178654'],['C25INTER','00123412345678']]){
 const png=label(type,code);
 for (const angle of [0,90,180,270,3,-4])assert.equal(read(png,angle),code,type+' photo '+angle);
 assert.equal(read(png,0,true),code,type+' camera');
 console.log(type,'OK');
}
assert.equal(read(label('QRCODE','JT001230567823'),0),'');
assert.equal(scan(new Uint8ClampedArray(200*200*4),200,200,false),'');
// A small, off-centre label surrounded by dark wrapping. Simulate a cast
// shadow on one half of the label and an unevenly inked thermal print.
function shadowTest(text){
 const raw=run('magick',['png:-','-alpha','on','-depth','8','pam:-'],{input:label('CODE128',text),maxBuffer:8000000});
 const offset=raw.indexOf('ENDHDR\n')+7,hdr=raw.subarray(0,offset).toString();
 const [w,h,depth]=['WIDTH','HEIGHT','DEPTH'].map(key=>Number(hdr.match(new RegExp(key+' (\\d+)'))[1]));
 const width=w+232,height=h*3,pixels=new Uint8ClampedArray(width*height*4);
 for(let y=0;y<height;y++)for(let x=0;x<width;x++){
  const u=x-115,v=y-2*h+25;
  const white=u>=0&&u<w&&v>=0&&v<h;
  const lum=white?(raw[offset+(v*w+u)*depth]?(u<w/2?105:241):(u<w/2?18:139)):43;
  pixels.set([lum,lum,lum,255],(y*width+x)*4)
 }
 assert.equal(scan(pixels,width,height,false),text);
 // Erasing an entire group of symbols must not turn it into another parcel.
 for(let y=0;y<height;y++)pixels.fill(255,4*(y*width+Math.floor(width/2)-48),4*(y*width+Math.floor(width/2)+48));
 assert.equal(scan(pixels,width,height,false),'')
}
shadowTest('SF1000000038294');
shadowTest('012345678901234');
console.log('PASS: shaded Code 128 labels, leading zero, missing bars and unreadable codes.');
if(process.argv[2]){
 const html=fs.readFileSync(process.argv[2],'utf8');
 assert.ok(html.includes(moduleText));
 assert.ok(html.includes('ParcelCode.scan('));
}
if(process.argv[3]){
 const html=fs.readFileSync(process.argv[3],'utf8');
 const png=Buffer.from(html.match(/data:image\/png;base64,([A-Za-z0-9+/=]+)/)[1],'base64');
 const sample=read(png,0);
 const orders=JSON.parse(html.match(/\nconst data=(.*);\n/)[1]);
 assert.ok(sample&&orders.some(o=>o[9]===sample&&o[7]!=null),'Embedded barcode must open a paid order');
 for(const row of orders.filter(r=>r[9]&&r[7]!=null)){
  const png=label('CODE128',row[9]);
  assert.ok(read(png,0,true)===row[9]&&read(png,90)===row[9]);
 }
 console.log('The included sample and the tracking numbers from the snapshot passed.');
}
console.log('28 positive tests and two negative tests passed.');
