import Code128Reader from '@zxing/library/es2015/core/oned/Code128Reader';
const patterns=Code128Reader.CODE_PATTERNS;
// Estimate each edge halfway between adjacent extrema, so shadows and
// uneven label stock do not set one shared threshold for the entire row.
function transitions(line,minContrast) {
 const edges=[];
 let prev=0,peak=0,up=true;
 function add(){
  const mid=(line[prev]+line[peak])*.5;
  let k=peak;
  while(k>prev+1&&(line[k-1]>=mid)===up)k--;
  edges.push(k-1+(mid-line[k-1])/(line[k]-line[k-1]));
 }
 for(let x=1;x<line.length;x++){
  const delta=(line[x]-line[peak])*(up?1:-1);
  if(delta>=0){peak=x;continue}
  if(delta>-minContrast)continue;
  if(edges.length||!up)add();
  prev=peak;peak=x;up=!up
 }
 if(edges.length)add();
 if(edges.length%2)edges.pop();
 return edges
}
function symbol(edges,start,size,first){
 // A bar and its neighbouring space share the same ink spread.
 // Fit the six widths after estimating the common print gain.
 let best=first ? 0.95 : 1.55,index=-1;
 const widths=[];
 for(let j=0;j<6;j++)widths.push((edges[start+j+1]-edges[start+j])/size);
 for(let c=first?103:0;c<=(first?105:102);c++){
  const p=patterns[c];
  let gain=0;
  for(let j=0;j<6;j++)gain+=(widths[j]-p[j])*(j%2?-1:1);
  gain=Math.min(.65,Math.max(-.65,gain/6));
  let score=gain*gain*.4;
  for(let j=0;j<6;j++){
   const error=widths[j]-p[j]-(j%2?-gain:gain);
   score+=error*error;if(score>=best)break
  }
  if(score<best){best=score;index=c}
 }
 return index
}
function text128(codes){
 let sum=codes[0],set=sum-103,value='';
 for(let i=1;i<codes.length-1;i++){
  const c=codes[i];
  sum+=c*i;
  if(set===2&&c<100)value+=String(c).padStart(2,'0');
  else if(c===99)set=2;
  else if(c===100&&set!==1)set=1;
  else if(c===101&&set!==0)set=0;
  else if(set===1&&c<96||set===0&&c<64)value+=String.fromCharCode(c+32);
  else return ''
 }
 value=value.trim();
 return sum%103===codes[codes.length-1]&&/^[a-zA-Z0-9 -]{7,48}$/.test(value)?value:''
}
function decode(edges,n){
 for(let i=0;i+43<edges.length;i+=2){
  let unit=(edges[i+6]-edges[i])/11;
  if(unit<1.05||edges[i]-(edges[i-1]??0)<unit*2.7)continue;
  const first=symbol(edges,i,unit,true);
  if(first<0)continue;
  const codes=[first];
  for(let k=i+6;k+7<edges.length&&codes.length<=56;k+=6){
   const next=(edges[k+6]-edges[k])/11;
   if(next/unit<.74||next/unit>1.3)break;
   unit=next;
   if(codes.length>=6&&(edges[k+8]??n)-edges[k+7]>unit*2.7){
    const p=patterns[106];let error=0;
    for(let b=0;b<7;b++)error+=Math.abs((edges[k+b+1]-edges[k+b])/unit-p[b]);
    if(error<3.7){const candidate=text128(codes);if(candidate)return candidate}
   }
   const code=symbol(edges,k,unit,false);
   if(code<0)break;
   codes.push(code)
  }
 }
 return ''
}
// The backup pass compares shades of grey directly with normalised module
// profiles. A worn stripe may no longer generate two distinct edges.
const templates=patterns.map(r=>{
 const bars=[];
 for(let i=0;i<r.length;i++)for(let j=0;j<r[i];j++)bars.push(i%2?1:-1);
 const sum=bars.reduce((s,v)=>s+v,0)/bars.length;
 return bars.map(b=>(b-sum)/Math.sqrt(bars.length*(1-sum*sum)))
});
function matchBlock(line,x,unit,low,high){
 const block=[];
 let sum=0,sq=0;
 const n=low===106?13:11;
 for(let j=0;j<n;j++){
  const t=x+(j+.5)*unit,l=Math.floor(t);
  const v=line[l]+(t-l)*(line[l+1]-line[l]);
  block.push(v);sum+=v;sq+=v*v
 }
 const norm=Math.sqrt(Math.max(100,sq-sum*sum/n));
 let best=-1,id=-1;
 for(let c=low;c<=high;c++){
  const ref=templates[c];
  let dot=0;
  for(let j=0;j<n;j++)dot+=ref[j]*block[j];
  if(dot/norm>best){best=dot/norm;id=c}
 }
 return {id,best}
}

function fit(line,a,z,count){
 const step=(z-a)/(count*11+2),codes=[];
 let total=0,last=0;
 for(let b=0;b<count;b++){
  let best=-10,id=-1,loc;
  const first=b===0,end=b===count-1;
  for(let delta=-8;delta<=8;delta++){
   const shift=delta/5;
   if(Math.abs(shift-last)>1)continue;
   const x=a+(b*11+shift)*step;
   const r=matchBlock(line,x,step,first?103:end?106:0,first?105:end?106:102);
   const v=r.best-shift*shift*.04;
   if(v>best){best=v;id=r.id;loc=shift}
  }
  if(best<.68||((first||end)&&best<.81))return '';
  if(!end)codes.push(id);
  total+=best;last=loc
 }
 return total/count>=.88?text128(codes):''
}
// A hard shadow across a single character can be darker than the ink
// on the sunny side. Remove the local baseline only for plausible labels.
function removeShadow(line,unit){
 const radius=Math.round(2.5*unit),n=line.length;
 const result=new Float32Array(n);
 let sum=0;
 for(let i=0;i<radius;i++)sum+=line[i];
 for(let i=0;i<n;i++){
  if(i+radius<n)sum+=line[i+radius];
  if(i>radius)sum-=line[i-radius-1];
  result[i]=line[i]-sum/(Math.min(n,i+radius+1)-Math.max(0,i-radius))
 }
 return result
}
function profile(line,edges){
 const n=line.length;
 for(let i=0;i+39<edges.length;i+=2){
  const a=edges[i],unit=(edges[i+6]-a)/11;
  if(unit<1.25||a-(edges[i-1]??0)<unit*3||symbol(edges,i,unit,true)<0)continue;
  for(let j=i+39;j<edges.length&&j-i<344;j+=2){
   const z=edges[j];
   if((edges[j+1]??n)-z<unit*3)continue;
   // A Code 128 symbol has six runs over eleven modules. The stop
   // adds a final two-module bar. Allow a few lost or spurious edges.
   const count=Math.round((j-i-1)/6),pitch=(z-a)/(11*count+2);
   if(pitch<unit*.88||pitch>unit*1.12||Math.abs((z-edges[j-7])/pitch-13)>1.6)continue;
   const value=fit(line,a,z,count)||fit(removeShadow(line,pitch),a,z,count);
   if(value)return value
  }
 }
 return ''
}
export function adaptive128(bytes,w,h,live){
 const found=new Map();
 for(const vertical of live?[false]:[false,true]){
  const n=vertical?h:w,lines=vertical?w:h,step=vertical?w*4:4,stride=vertical?4:w*4;
  const line=new Float32Array(n);
  for(const [radius,contrast] of [[1,40],[1,20],[1,70],[5,40]]){
   const spacing=live&&radius===1?Math.max(3,Math.floor(lines/38)):4;
   for(let y=radius;y<lines-radius;y+=spacing){
    for(let x=0,i=y*stride;x<n;x++,i+=step){
     let sum=0;
     for(let j=i-radius*stride;j<=i+radius*stride;j+=stride)sum+=bytes[j]+2*bytes[j+1]+bytes[j+2];
     line[x]=sum/(4*(2*radius+1))
    }
    const edges=transitions(line,contrast);
    if(edges.length<40)continue;
    let value;
    if(radius>1){
     value=profile(line,edges);
     if(!value)value=profile(line.reverse(),edges.reverse().map(x=>n-1-x))
    }else value=decode(edges,n)||decode(edges.reverse().map(x=>n-1-x),n);
    if(!value)continue;
    if(!found.has(value))found.set(value,new Set());
    const set=found.get(value);set.add(vertical?-y:y);
    if(set.size>=2)return value
   }
  }
 }
 return ''
}
