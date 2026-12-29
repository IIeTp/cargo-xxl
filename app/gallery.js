// The records, not the mounted cards, own selection, filters and form values.
// Short lists and browsers without layout observers use the same renderer in full.
function canWindowList(items){
 return items.length>48&&typeof ResizeObserver==='function'&&typeof requestAnimationFrame==='function'
}
function createGallery(grid,render,{release,wide,cell=node=>node,canMeasure}={}){
 const mounted=new Map(),heading=grid.lastElementChild;
 let items=[],observer,frame,root,columns=0,width=0,gap=0,estimate=380;
 let measure=true,padding=0,starts=[],offsets=[],heights=[],first=0,last=0,visibleY=0;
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
 function invalidate(){measure=true;schedule()}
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
  window.removeEventListener('resize',invalidate);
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
  const virtual=canWindowList(all);
  const next=virtual?shown:all;
  if(virtual&&observer&&items.length===next.length&&items.every((item,i)=>item===next[i]))return;
  items=next;
  if(!virtual||!items.length){
   stop();
   reconcile(0,items.length,shown===all||virtual?null:new Set(shown));
   return
  }
  if(!observer){
   observer=new ResizeObserver(invalidate);
   grid.classList.add('windowed');
   grid.append(before,after);
   observer.observe(grid);
   document.addEventListener('scroll',onScroll,{capture:true,passive:true});
   window.addEventListener('resize',invalidate)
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
 function lookup(values,y){
  let lo=0,hi=values.length-1;
  while(lo+1<hi){
   const mid=(lo+hi)>>1;
   if(values[mid]<=y)lo=mid;else hi=mid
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
  // ResizeObserver will schedule layout when a hidden panel becomes visible.
  if(!observer||!grid.isConnected||canMeasure?.()===false||!grid.clientWidth)return;
  const previousRoot=root;
  let count=columns,reset=false;
  if(measure||!columns||width!==grid.clientWidth){
   const css=getComputedStyle(grid),rowGap=parseFloat(css.rowGap)||0;
   count=css.gridTemplateColumns.split(' ').length;
   reset=columns!==count||width!==grid.clientWidth||gap!==rowGap;
   width=grid.clientWidth;gap=rowGap;padding=parseFloat(css.paddingTop)||0;
   root=grid;
   while(root!==document.body&&!/auto|scroll/.test(getComputedStyle(root).overflowY)){
    if(root===pageScroll&&root.clientHeight)break; // Temporarily locked under a modal.
    root=root.parentElement
   }
   if(root===document.body)root=document.scrollingElement
  }
  const page=root===document.scrollingElement;
  const top=page?0:root.getBoundingClientRect().top+root.clientTop;
  const origin=heading?heading.getBoundingClientRect().bottom+gap:
   grid.getBoundingClientRect().top+grid.clientTop+padding-grid.scrollTop;
  const scroll=root.scrollTop,previous=top-origin;
  // When a resize switches the scroll container, the browser has already
  // reset its offset. Use the last visible row from the old layout.
  const switched=columns&&previousRoot!==root;
  let y=switched&&visibleY>0?visibleY:previous;
  if(reset){
   // Track a product across column changes, including rotation midway through a list.
   const preserve=columns&&y>0,old=preserve?lookup(offsets,y):0;
   const item=starts[old],inside=y-(offsets[old]||0);
   indexRows(count);
   if(preserve)y=offsets[lookup(starts,item)]+inside
  }
  const anchor=lookup(offsets,y),start=Math.max(0,anchor-2);
  const bottom=y+(page?window.innerHeight:root.clientHeight);
  const end=Math.min(starts.length-1,lookup(offsets,bottom)+3);
  const moved=start!==first||end!==last;
  visibleY=y;
  if(!moved&&!measure)return;
  // Removing a focused field may synchronously clamp a nested scroll area.
  // Remember the edge before replacing any cards, even when heights match.
  const atEnd=scroll>0&&end===starts.length-1&&scroll+root.clientHeight>=root.scrollHeight-1;
  if(moved){
   first=start;last=end;
   reconcile(starts[first],starts[last]);
   spacers();
   // At the top there is no scroll offset to preserve. Let the rest of
   // this render finish before asking for the newly mounted row heights.
   if(reset&&!scroll&&!switched&&anchor===0){
    measure=true;schedule();return
   }
  }
  // CSS Grid stretches each row to its tallest card. Measure the first cell of
  // each row, including wrapped names, translations and shared-track covers.
  measure=false;
  const prior=offsets[anchor],learn=reset||heights[first]===undefined&&first===0;
  let dirty=false;
  for(let r=first;r<last;r++){
   const h=cell(mounted.get(items[starts[r]])).getBoundingClientRect().height;
   if(h&&h!==heights[r]){heights[r]=h;dirty=true}
  }
  if(dirty){
   if(learn&&heights[first])estimate=heights[first];
   sumHeights();spacers();
   schedule()
  }
  visibleY+=offsets[anchor]-prior;
  const delta=visibleY-previous;
  if(atEnd&&(moved||dirty))root.scrollTop=root.scrollHeight;
  else if((previous>=0||switched)&&(delta||moved&&scroll!==root.scrollTop))root.scrollTop=scroll+delta
 }
 function reveal(item){
  if(observer&&!mounted.has(item)){
   layout();
   const index=items.indexOf(item);
   if(index<0||!columns)return;
   const row=lookup(starts,index);
   const y=grid.getBoundingClientRect().top-grid.scrollTop+offsets[row];
   const top=root===document.scrollingElement?0:root.getBoundingClientRect().top;
   root.scrollTop+=y-top;
   layout()
  }
  mounted.get(item)?.scrollIntoView?.({block:'nearest'})
 }
 return {set,clear,reveal,mounted}
}

// Keep one grid cell per item, even when a group wraps or only part of it is
// mounted. A group without items (e.g. an unmatched debit) gets a full row.
function createGroupedGallery(grid,render,describe){
 grid.classList.add('grouped-gallery');
 let columns=2,hasBands=false;
 function paint(row,{group,index,position}){
  const count=group.items.length,col=position%columns;
  row.querySelector('.gallery-band')?.remove();
  if(index&&col)return;
  const span=Math.min(count-index,columns-col);
  row.style.setProperty('--span',span);
  const band=describe(group,index,index+span);
  band.classList.add('gallery-band');
  row.append(band)
 }
 const gallery=createGallery(grid,entry=>{
  const {group,index}=entry;
  const card=render(group,group.items[index]);
  if(group.items.length<2)return card;
  const row=el('div','gallery-cell gallery-group');
  row.append(card);
  paint(row,entry);
  return row
 },{
  wide:entry=>!entry.group.items.length,
  cell:node=>node.classList.contains('gallery-cell')?node.firstElementChild:node
 });
 function syncColumns(){
  if(!hasBands||!grid.clientWidth)return;
  const count=getComputedStyle(grid).gridTemplateColumns.split(' ').length;
  if(count===columns)return;
  columns=count;
  for(const [entry,row] of gallery.mounted)if(entry.group.items.length>1)paint(row,entry)
 }
 if(typeof ResizeObserver==='function')new ResizeObserver(syncColumns).observe(grid);
 else window.addEventListener('resize',syncColumns);
 function set(groups){
  // Only a band spanning several cards depends on the column count.
  hasBands=false;
  const cells=[];
  let position=0;
  for(const group of groups){
   if(!group.items.length){cells.push({group});position=0;continue}
   if(group.items.length>1)hasBands=true;
   for(let index=0;index<group.items.length;index++)cells.push({group,index,position:position++})
  }
  syncColumns();
  gallery.set(cells)
 }
 return {set}
}
