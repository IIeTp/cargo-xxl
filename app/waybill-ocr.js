// Fixed 8777 layout, in coordinates of a 996 x 1280 reference sheet.
// Read only the table, never the address, terms or photo below it.
const billCells={
 number:[345,403,634,441],pieces:[217,590,345,628],volume:[345,590,440,628],
 gross:[440,590,522,628],density:[522,590,634,628],rate:[634,590,745,628],
 packing:[745,590,888,628],total:[888,590,984,702],advance:[13,665,93,702],
 discount:[93,665,217,702],value:[217,665,345,702],insurancePct:[345,665,522,702],
 insurance:[522,665,634,702],vat:[634,665,745,702],inspection:[745,665,888,702],
 landing:[217,749,440,802],date:[345,802,440,865]
};
function billCanvas(width,height){
 const c=el('canvas');c.width=width;c.height=height;return c
}
// Fit the sequence of horizontal rules, so whitespace, screenshots and
// different export sizes do not move the boxes relative to their labels.
function billGrid(canvas){
 const {width:w,height:h}=canvas,p=canvas.getContext('2d').getImageData(0,0,w,h).data;
 const rows=[];
 for(let y=0;y<h;y++){
  let first=0,last=-10,longest=0,left=0;
  for(let x=0;x<w;x++){
   if(p[(y*w+x)*4+1]>178)continue;
   if(x-last>6)first=x;
   last=x;
   if(x-first>longest){longest=x-first;left=first}
  }
  if(longest<w*0.32)continue;
  const prev=rows.at(-1),line={y,left,width:longest};
  if(prev&&y-prev.y<4){if(longest>prev.width)rows[rows.length-1]=line}
  else rows.push(line)
 }
 const rules=[[0,971],[38,621],[80,621],[141,971],[187,971],[225,875],[262,875],[299,971],[346,621],[399,971],[462,971]];
 for(const start of rows){
  for(const end of rows){
   const height=end.y-start.y;
   if(height<start.width*.39||height>start.width*.57)continue;
   const fit=rules.map(([d,length])=>rows.find(r=>Math.abs(r.y-start.y-d*height/462)<=4&&
     Math.abs(r.left-start.left)<6&&Math.abs(r.width-start.width*length/971)<9)).filter(Boolean);
   if(fit.length<10)continue;
   const full=fit.filter(r=>r.width>start.width*.95);
   const mid=k=>full.map(r=>r[k]).sort((a,b)=>a-b)[Math.floor(full.length/2)];
   return [mid('left'),start.y,mid('width'),height]
  }
 }
 throw new Error('Не вижу таблицу карго 8777. Выбери ровный снимок, где видны все строки от номера груза до даты отправки.')
}
async function billTable(file){
 if(!file||!/^image\/(jpeg|png|webp)$/.test(file.type)||file.size>20*1024*1024)
  throw new Error('Выбери JPG, PNG или WebP до 20 МБ.');
 const bitmap=await createImageBitmap(file).catch(()=>null);
 if(!bitmap)throw new Error('Не удалось открыть изображение. Выбери другой файл.');
 try{
  const w=Math.min(1600,bitmap.width),h=Math.round(w*bitmap.height/bitmap.width);
  if(w<500||h<230||h>4096)throw new Error('Выбери изображение накладной крупнее, без длинных полей.');
  const source=billCanvas(w,h),ctx=source.getContext('2d');
  ctx.fillStyle='white';ctx.fillRect(0,0,w,h);ctx.drawImage(bitmap,0,0,w,h);
  const table=billCanvas(971,462);
  table.getContext('2d').drawImage(source,...billGrid(source),0,0,971,462);
  return table
 }finally{bitmap.close()}
}
function billCrop(table,key){
 const [x,y,right,bottom]=billCells[key],w=right-x-8,h=bottom-y-8;
 const tile=billCanvas(w*3+30,h*3+30),ctx=tile.getContext('2d');
 ctx.fillStyle='white';ctx.fillRect(0,0,tile.width,tile.height);
 ctx.imageSmoothingQuality='high';
 ctx.drawImage(table,x-13+4,y-403+4,w,h,15,15,w*3,h*3);
 return tile
}
// A close-up of just the ink keeps even the tall total cell legible on a phone.
function billInk(tile){
 const {width:w,height:h}=tile,p=tile.getContext('2d').getImageData(0,0,w,h).data;
 let l=w,r=0,t=h,b=0;
 for(let y=0;y<h;y++)for(let x=0;x<w;x++){
  if(p[(y*w+x)*4+1]>165)continue;
  l=Math.min(l,x);r=Math.max(r,x);t=Math.min(t,y);b=Math.max(b,y)
 }
 if(r<=l||b<=t)return tile;
 const crop=billCanvas(r-l+25,b-t+25);
 crop.getContext('2d').drawImage(tile,12-l,12-t);
 return crop
}
async function readBill(table,signal,progress){
 if(!window.Tesseract)await new Promise((resolve,reject)=>{
  const script=el('script');script.src='/ocr/tesseract.min.js';
  script.onload=resolve;script.onerror=reject;document.head.append(script)
 });
 signal.throwIfAborted();
 const worker=await window.Tesseract.createWorker('eng',1,{
  workerPath:'/ocr/worker.min.js',corePath:'/ocr/tesseract-core-lstm.js',langPath:'/ocr',
  workerBlobURL:false,cacheMethod:'none',errorHandler:()=>{}
 });
 const stop=()=>worker.terminate();
 signal.addEventListener('abort',stop,{once:true});
 try{
  const values={},uncertain=[];
  const keys=Object.keys(billCells);
  let count=0;
  for(const key of keys){
   signal.throwIfAborted();
   await worker.setParameters({tessedit_pageseg_mode:7,tessedit_char_whitelist:
    key==='number'?'0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ-':'0123456789.'});
   const tile=billCrop(table,key);
   let {data}=await worker.recognize(tile);
   if(!data.text.trim()&&!signal.aborted){
    // Retry an unreadable cell separately, never guess that a blank is zero.
    const crop=billInk(tile);
    if(crop!==tile)data=(await worker.recognize(crop)).data
   }
   const raw=data.text.trim().replace(/\s+/gu,'');
   values[key]=key==='date'?raw.split('.').reverse().join('.'):raw;
   if(!raw||data.confidence<85)uncertain.push(key);
   progress(++count,keys.length)
  }
  return {values,uncertain}
 }finally{
  signal.removeEventListener('abort',stop);
  if(!signal.aborted)stop()
 }
}
