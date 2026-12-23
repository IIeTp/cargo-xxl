// Native selects own the filter values. Use one top-layer list for the four controls.
function setupOrderFilters(){
 const list=$('orderOptions');
 if(!list.showPopover)return ()=>{};
 let owner,button,items=[],cursor=0,prefix='',lastKey=0;
 function place(){
  const rect=button.getBoundingClientRect(),width=document.documentElement.clientWidth;
  const edge=width<=380?10:16,space=width-2*edge;
  const size=width<=600?space:Math.min(space,owner.id==='orderSort'?260:rect.width);
  const below=innerHeight-rect.bottom-16,above=rect.top-16;
  const flip=below<320&&above>below;
  list.style.width=size+'px';
  list.style.left=Math.max(edge,Math.min(rect.left,width-edge-size))+'px';
  list.style.maxHeight=Math.min(404,Math.max(below,flip?above:0))+'px';
  list.style.top=flip?'auto':rect.bottom+6+'px';
  list.style.bottom=flip?innerHeight-rect.top+6+'px':'auto'
 }
 function point(index,keyboard){
  items[cursor]?.removeAttribute('data-cursor');
  cursor=index;
  const item=items[index];
  list.setAttribute('aria-activedescendant',item.id);
  if(keyboard)item.setAttribute('data-cursor','');
  if(item.offsetTop<list.scrollTop)list.scrollTop=item.offsetTop-6;
  else if(item.offsetTop+item.offsetHeight>list.scrollTop+list.clientHeight)
   list.scrollTop=item.offsetTop+item.offsetHeight-list.clientHeight+6
 }
 function choose(index){
  const select=owner,changed=select.selectedIndex!==index;
  select.selectedIndex=index;
  list.hidePopover();
  if(changed)select.dispatchEvent(new Event('change',{bubbles:true}))
 }
 function open(select,trigger,keyboard){
  if(owner===select){list.hidePopover();return}
  if(owner)list.hidePopover();
  owner=select;button=trigger;prefix='';
  list.setAttribute('aria-label',select.getAttribute('aria-label'));
  list.replaceChildren();
  let group;
  items=Array.from(select.options,(option,i)=>{
   const parent=option.parentElement;
   if(parent!==group&&parent.tagName==='OPTGROUP'){
    const title=el('div','option-group',parent.label);
    title.setAttribute('role','presentation');list.append(title)
   }
   group=parent;
   const item=el('div','',option.textContent);
   item.id='orderOption-'+i;item.dataset.value=option.value;
   item.setAttribute('role','option');item.setAttribute('aria-selected',String(option.selected));
   item.onclick=()=>choose(i);
   list.append(item);return item
  });
  button.setAttribute('aria-expanded','true');
  place();list.showPopover();list.scrollTop=0;
  point(select.selectedIndex,keyboard);
  list.focus({preventScroll:true});
  window.addEventListener('resize',place);
  for(const port of [window,pageScroll])port.addEventListener('scroll',place)
 }
 list.addEventListener('beforetoggle',e=>{
  if(e.newState!=='closed')return;
  button.setAttribute('aria-expanded','false');
  window.removeEventListener('resize',place);
  for(const port of [window,pageScroll])port.removeEventListener('scroll',place);
  owner=null
 });
 list.onkeydown=e=>{
  if(e.altKey||e.ctrlKey||e.metaKey)return;
  if(e.key==='Tab'){list.hidePopover();return}
  if(e.key==='Enter'||e.key===' '){e.preventDefault();choose(cursor);return}
  const last=items.length-1,move={ArrowDown:Math.min(last,cursor+1),ArrowUp:Math.max(0,cursor-1),Home:0,End:last};
  if(Object.hasOwn(move,e.key)){e.preventDefault();point(move[e.key],true);return}
  if(e.key.length!==1)return;
  const now=performance.now();
  prefix=(now-lastKey>600?'':prefix)+e.key.toLocaleLowerCase('ru');lastKey=now;
  const i=items.findIndex(o=>o.textContent.toLocaleLowerCase('ru').startsWith(prefix));
  if(i>=0)point(i,true)
 };
 const controls=Array.from(document.querySelectorAll('.order-field select'),select=>{
  const trigger=el('button');
  trigger.type='button';trigger.id=select.id+'Button';
  trigger.setAttribute('aria-haspopup','listbox');trigger.setAttribute('aria-controls',list.id);
  trigger.setAttribute('aria-expanded','false');
  trigger.popoverTargetElement=list;
  trigger.onclick=e=>{e.preventDefault();open(select,trigger,!e.detail)};
  trigger.onkeydown=e=>{
   if(e.key==='ArrowDown'||e.key==='ArrowUp'){e.preventDefault();open(select,trigger,true)}
  };
  select.hidden=true;select.after(trigger);
  return {select,trigger}
 });
 return ()=>{
  for(const {select,trigger} of controls){
   const selected=select.options[select.selectedIndex];
   if(!selected||(trigger.dataset.value===selected.value&&trigger.title===selected.textContent))continue;
   const label=selected.textContent;
   trigger.title=label;trigger.dataset.value=selected.value;
   trigger.setAttribute('aria-label',select.getAttribute('aria-label')+' · '+label);
   trigger.toggleAttribute('data-active',select.selectedIndex!==0);
   if(select.id==='orderSort')continue;
   const china=select.id==='chinaFilter';
   const compact=china?({all:'Китай · Все',pending:'Не на складе'}[select.value]||label):
    select.id==='loadFilter'&&select.value==='current'?'Актуальные':label;
   const text=china?'Китай · '+(select.value==='pending'?'Не на складе':label):label;
   if(text===compact)trigger.textContent=text;
   else trigger.replaceChildren(el('span','full',text),el('span','compact',compact))
  }
 }
}
const refreshOrderFilters=setupOrderFilters();
refreshOrderFilters();
