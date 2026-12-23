// The records, not the mounted cards, own selection, filters and form values.
// Short lists and browsers without layout observers use the same renderer in full.
function createGallery(grid,render,{release,wide,cell=node=>node}={}){
 const mounted=new Map();
 let items=[],observer,frame,root,columns=0,width=0,gap=0,estimate=380;
 let measure=true,starts=[],offsets=[],heights=[],first=0,last=0;
 const space=()=>{
  const block=el('div','gallery-space');
  block.setAttribute('aria-hidden','true');
  return block
 };
 const before=space(),after=space();
 function discard(item,node){
  observer?.unobserve(cell(node));
  node.remove();mounted.delete(item);release?.(item,node)
 }
 function reconcile(from,to,visible){
  const keep=new Set(items.slice(from,to));
  for(const [item,node] of mounted)if(!keep.has(item))discard(item,node);
  let next=observer?after:null;
  for(let i=to-1;i>=from;i--){
   const item=items[i];
   let node=mounted.get(item);
   if(!node){
    node=render(item,i);
    mounted.set(item,node);
    observer?.observe(cell(node));
    if(grid.classList.contains('selecting'))setCardInert(node,true)
   }
   node.hidden=!!visible&&!visible.has(item);
   if(node.parentNode!==grid||node.nextSibling!==next)grid.insertBefore(node,next);
   next=node
  }
 }
 function onScroll(event){
  if(event.target===root||event.target===document&&root===document.scrollingElement)schedule()
 }
 function schedule(){
  if(!frame)frame=requestAnimationFrame(()=>{frame=0;layout()})
 }
 function stop(){
  if(!observer)return;
  observer.disconnect();observer=null;
  document.removeEventListener('scroll',onScroll,true);
  window.removeEventListener('resize',schedule);
  if(frame)cancelAnimationFrame(frame);
  frame=0;before.remove();after.remove();
  grid.classList.remove('windowed')
 }
 function clear(){
  stop();
  for(const [item,node] of mounted)discard(item,node);
  items=[];starts=[];heights=[];offsets=[]
 }
 function set(all,shown=all){
  const virtual=all.length>48&&typeof ResizeObserver==='function'&&typeof requestAnimationFrame==='function';
  const next=virtual?shown:all;
  if(virtual&&observer&&items.length===next.length&&items.every((item,i)=>item===next[i]))return;
  items=next;
  if(!virtual||!items.length){
   stop();
   reconcile(0,items.length,shown===all||virtual?null:new Set(shown));
   return
  }
  if(!observer){
   observer=new ResizeObserver(()=>{measure=true;schedule()});
   grid.classList.add('windowed');
   grid.append(before,after);
   observer.observe(grid);
   document.addEventListener('scroll',onScroll,{capture:true,passive:true});
   window.addEventListener('resize',schedule)
  }
  columns=0;
  layout()
 }
 function indexRows(count){
  columns=count;starts=[0];heights=[];offsets=[0];first=last=0;
  for(let i=0;i<items.length;){
   let end=i+1;
   if(!wide?.(items[i]))while(end<items.length&&end-i<count&&!wide?.(items[end]))end++;
   starts.push(end);i=end
  }
  sumHeights()
 }
 function sumHeights(){
  for(let i=0;i<starts.length-1;i++)offsets[i+1]=offsets[i]+(heights[i]??estimate)+gap
 }
 function rowAt(y){
  let lo=0,hi=starts.length-1;
  while(lo+1<hi){
   const mid=(lo+hi)>>1;
   if(offsets[mid]<=y)lo=mid;else hi=mid
  }
  return lo
 }
 function reserve(node,size){
  node.hidden=size<=0;
  if(size>0)node.style.height=size+'px'
 }
 function spacers(){
  reserve(before,offsets[first]-gap);
  reserve(after,offsets.at(-1)-offsets[last]-gap)
 }
 function layout(){
  if(!observer||!grid.isConnected||!grid.clientWidth)return;
  const css=getComputedStyle(grid),count=css.gridTemplateColumns.split(' ').length;
  const rowGap=parseFloat(css.rowGap)||0;
  const reset=columns!==count||width!==grid.clientWidth||gap!==rowGap;
  if(reset){
   width=grid.clientWidth;gap=rowGap;
   root=grid;
   while(root!==document.body&&!/auto|scroll/.test(getComputedStyle(root).overflowY))root=root.parentElement;
   if(root===document.body)root=document.scrollingElement;
   indexRows(count)
  }
  const origin=grid.getBoundingClientRect().top+grid.clientTop+parseFloat(css.paddingTop)-grid.scrollTop;
  const page=root===document.scrollingElement;
  const top=page?0:root.getBoundingClientRect().top+root.clientTop;
  const bottom=top+(page?window.innerHeight:root.clientHeight);
  const anchor=rowAt(top-origin),start=Math.max(0,anchor-2),end=Math.min(starts.length-1,rowAt(bottom-origin)+3);
  const moved=start!==first||end!==last;
  if(moved){
   first=start;last=end;
   reconcile(starts[first],starts[last]);
   spacers()
  }
  // CSS Grid stretches each row to its tallest card. Measure the first cell of
  // each row, including wrapped names, translations and shared-track covers.
  if(!moved&&!measure)return;
  measure=false;
  const prior=offsets[anchor];
  let dirty=false;
  for(let r=first;r<last;r++){
   const h=cell(mounted.get(items[starts[r]])).getBoundingClientRect().height;
   if(h&&h!==heights[r]){heights[r]=h;dirty=true}
  }
  if(dirty){
   if(reset&&heights[first])estimate=heights[first];
   sumHeights();spacers();
   const delta=offsets[anchor]-prior;
   if(delta&&top>=origin)root.scrollTop+=delta;
   schedule()
  }
 }
 function reveal(item){
  if(observer&&!mounted.has(item)){
   layout();
   const index=items.indexOf(item);
   if(index<0||!columns)return;
   const row=starts.findIndex(start=>start>index)-1;
   const y=grid.getBoundingClientRect().top-grid.scrollTop+offsets[row];
   const top=root===document.scrollingElement?0:root.getBoundingClientRect().top;
   root.scrollTop+=y-top;
   layout()
  }
  mounted.get(item)?.scrollIntoView?.({block:'nearest'})
 }
 return {set,clear,reveal,mounted}
}
