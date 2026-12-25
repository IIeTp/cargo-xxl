// Normalized cell coordinates of a 996 x 1280 reference sheet.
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
// Spreadsheet exports vary in row height. A dark logo can also make the
// short lines at the top look full-width. Match the entire sequence.
const billRules=[0,38,80,141,187,225,262,299,346,399,462];
function billGrid(canvas,edges=[]){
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
 const lengths=[1,.64,.64,1,1,.90,.90,1,.64,1,1];
 let best=null;
 for(const start of rows){
  if(start.width<Math.max(350,w*.40))continue;
  const aligned=rows.filter(r=>r.y>=start.y&&r.y<=start.y+start.width*.72&&
   Math.abs(r.left-start.left)<=Math.max(5,start.width*.012)&&r.width>start.width*.59);
  for(const end of aligned){
   const height=end.y-start.y;
   if(height<start.width*.36||Math.abs(end.width/start.width-1)>.035)continue;
   const fit=[],positions=[];
   let score=0;
   for(const [i,d] of billRules.entries()){
    const expected=start.y+d*height/462;
    let distance=height*.035,match=null;
    for(const row of aligned){
     const delta=Math.abs(row.y-expected);
     if(delta>=distance)continue;
     const ratio=row.width/start.width;
     if(Math.abs(ratio-lengths[i])>.035&&!(i<=2&&Math.abs(ratio-1)<.035))continue;
     match=row;distance=delta
    }
    if(match)fit.push(match);
    positions.push(match?.y??expected);
    score+=match?distance/height:.1
   }
   if(fit.length<10||best&&score>=best.score||positions.some((y,i)=>i&&y-positions[i-1]<height*.045))continue;
   const full=fit.filter(r=>r.width>start.width*.95);
   const mid=k=>full.map(r=>r[k]).sort((a,b)=>a-b)[Math.floor(full.length/2)];
   best={score,positions,rect:[mid('left'),start.y,mid('width'),height]}
  }
 }
 if(!best)throw new Error('Не вижу таблицу карго 8777. Выбери ровный снимок, где видны все строки от номера груза до даты отправки.');
 edges.push(...best.positions);
 return best.rect
}
async function billTable(file){
 if(!file||!/^image\/(jpeg|png|webp)$/.test(file.type)||file.size>20*1024*1024)
  throw new Error('Выбери JPG, PNG или WebP до 20 МБ.');
 const bitmap=await createImageBitmap(file).catch(()=>null);
 if(!bitmap)throw new Error('Не удалось открыть изображение. Выбери другой файл.');
 try{
  const source=billCanvas(1,1);
  let failure;
  for(const turn of [0,2,1,3]){
   const [bw,bh]=turn%2?[bitmap.height,bitmap.width]:[bitmap.width,bitmap.height];
   const w=Math.min(1600,bw),h=Math.round(w*bh/bw);
   if(w<500||h<230||h>4096)continue;
   source.width=w;source.height=h;
   const ctx=source.getContext('2d');
   ctx.fillStyle='white';ctx.fillRect(0,0,w,h);
   ctx.translate(w/2,h/2);ctx.rotate(turn*Math.PI/2);
   ctx.scale(w/bw,w/bw);
   ctx.drawImage(bitmap,-bitmap.width/2,-bitmap.height/2);
   const edges=[];
   let rect;
   try{rect=billGrid(source,edges)}catch(error){failure=error;continue}
   const [left,top,width,height]=rect,canvas=billCanvas(width,height);
   canvas.getContext('2d').drawImage(source,-left,-top);
   return {canvas,edges:edges.map(y=>y-top)}
  }
  throw failure||new Error('Выбери изображение накладной крупнее, без длинных полей.');
 }finally{bitmap.close()}
}
function billCrop({canvas,edges},key){
 // Crop the original pixels first. Resizing the whole sheet twice can
 // erase a decimal separator or turn a single zero into multiple digits.
 const col=x=>Math.round((x-13)*canvas.width/971),row=y=>edges[billRules.indexOf(y-403)];
 const [x,y,right,bottom]=billCells[key];
 const dx=Math.round(canvas.width*.007),dy=Math.round(canvas.width*.006);
 const w=col(right)-col(x)-2*dx,h=row(bottom)-row(y)-2*dy;
 const scale=Math.max(2,Math.round(3300/canvas.width));
 const tile=billCanvas(w*scale+32,h*scale+32),ctx=tile.getContext('2d');
 ctx.fillStyle='white';ctx.fillRect(0,0,tile.width,tile.height);
 ctx.imageSmoothingQuality='high';
 ctx.drawImage(canvas,col(x)+dx,row(y)+dy,w,h,16,16,w*scale,h*scale);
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
   if((!data.text.trim()||data.confidence<85)&&!signal.aborted){
    // Retry an unreadable cell separately, never guess that a blank is zero.
    const crop=billInk(tile);
    if(crop!==tile){
     const retry=(await worker.recognize(crop)).data;
     if(retry.text.trim()&&(!data.text.trim()||retry.confidence>data.confidence))data=retry
    }
   }
   const raw=data.text.trim().replace(/\s+/gu,'');
   values[key]=key==='date'&&raw?raw.split('.').reverse().map(n=>n.padStart(2,'0')).join('.'):raw;
   if(!raw||data.confidence<85)uncertain.push(key);
   progress(++count,keys.length)
  }
  return {values,uncertain}
 }finally{
  signal.removeEventListener('abort',stop);
  if(!signal.aborted)stop()
 }
}
