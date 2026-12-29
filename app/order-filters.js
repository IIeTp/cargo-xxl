// Native selects own the filter values. Use one top-layer list for all filter bars.
function setupOrderFilters(){
 const list=$('orderOptions');
 if(!list.showPopover)return ()=>()=>{};
 let owner,button,items=[],cursor=0,prefix='',lastKey=0;
 function place(){
  const rect=button.getBoundingClientRect(),width=document.documentElement.clientWidth;
  const edge=width<=380?10:16,space=width-2*edge;
  const size=width<=600?space:Math.min(space,Math.max(250,rect.width));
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
  // A modal makes all elements outside it inert, including a body-level popover.
  const host=select.closest('dialog')||document.body;
  if(list.parentElement!==host)host.append(list);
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
  for(const port of [window,pageScroll,list.parentElement])port.addEventListener('scroll',place)
 }
 list.addEventListener('beforetoggle',e=>{
  if(e.newState!=='closed')return;
  button.setAttribute('aria-expanded','false');
  window.removeEventListener('resize',place);
  for(const port of [window,pageScroll,list.parentElement])port.removeEventListener('scroll',place);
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
 return root=>{
  const controls=Array.from(root.querySelectorAll('.order-field select'),select=>{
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
    if(select.parentElement.classList.contains('order-sort'))continue;
    const china=select.id==='chinaFilter'||select.dataset.field==='china';
    const compact=china?({all:'Китай · Все',pending:'Не на складе'}[select.value]||label):
     select.id==='loadFilter'&&select.value==='current'?'Актуальные':label;
    const text=china?'Китай · '+(select.value==='pending'?'Не на складе':label):label;
    if(text===compact)trigger.textContent=text;
    else trigger.replaceChildren(el('span','full',text),el('span','compact',compact))
   }
  }
 }
}
const refreshOrderFilters=connectFilters($('ordersPage'));
refreshOrderFilters();

// A list owns its inputs and its selection. Only option labels and the popup
// are shared, so changing one screen never changes another screen's query.
function listFilters(prefix,change,{placeholder='Товар, трек или имя',primary,fields,sort,host=$(prefix+'Filters')}){
 host.classList.add('list-filters');
 host.setAttribute('role','group');host.setAttribute('aria-label','Поиск и фильтры');
 const bar=el('div','filter-row'),more=el('div','filter-more');
 const search=host.querySelector('input')||el('input');
 if(!search.id){
  search.id=prefix+'Search';search.type='search';search.placeholder=placeholder;
  search.setAttribute('aria-label',placeholder);search.autocomplete='off'
 }
 const box=el('div','order-search');
 box.append($('orderSearch').previousElementSibling.cloneNode(true),search);
 const toggle=$('toggleFilters').cloneNode(true);
 toggle.id=prefix+'Toggle';toggle.type='button';toggle.className='filter-toggle';
 more.id=prefix+'More';toggle.setAttribute('aria-controls',more.id);
 const expand=value=>toggle.setAttribute('aria-expanded',String(value));
 expand(false);
 toggle.onclick=()=>expand(toggle.getAttribute('aria-expanded')!=='true');
 const reset=el('button','filter-reset','Сбросить');
 reset.id=prefix+'ResetFilters';reset.type='button';reset.setAttribute('aria-label','Сбросить фильтры');
 const controls=[];
 function field(name,label,options,icon='loadFilter'){
  const wrap=el('div','order-field'+(name==='sort'?' order-sort':''));
  const select=el('select');
  select.id=prefix+name[0].toUpperCase()+name.slice(1);
  select.dataset.field=name;select.setAttribute('aria-label',label);
  wrap.append($(icon).previousElementSibling.cloneNode(true),select);
  const control={name,select,options};
  controls.push(control);
  select.onchange=change;
  return wrap
 }
 bar.append(box);
 if(primary)bar.append(field(...primary));
 for(const spec of fields)more.append(field(...spec));
 more.append(reset);
 bar.append(toggle,more,field('sort','Сортировка',sort,'orderSort'));
 host.replaceChildren(bar);
 const paint=connectFilters(host);
 function read(){
  const state={query:search.value.trim().toLocaleLowerCase('ru'),filtered:false};
  for(const control of controls){
   const {name,select,options}=control;
   const source=typeof options==='function'?options():options;
   if(control.source!==source){
    const value=select.value;
    control.source=source;
    select.replaceChildren(...source.map(([key,title])=>optionFor(key,title,value)));
    if(!select.value)select.options[0].selected=true
   }
   state[name]=select.value||source[0][0];
   if(name!=='sort'&&state[name]!==source[0][0])state.filtered=true
  }
  paint();
  toggle.classList.toggle('active',state.filtered);
  reset.disabled=!state.query&&!state.filtered&&state.sort===sort[0][0];
  return state
 }
 function clear(){
  search.value='';
  for(const {select} of controls)if(select.options.length)select.options[0].selected=true;
  expand(false)
 }
 reset.onclick=()=>{clear();change();search.focus()};
 search.oninput=change;
 return {read,clear,host}
}
function sortByAmount(items,key,amount){
 if(key!=='price'&&key!=='low')return items;
 const direction=key==='price'?-1:1;
 return items.sort((a,b)=>{
  const left=amount(a),right=amount(b);
  if(left==null||right==null)return Number(left==null)-Number(right==null);
  return direction*(left-right)
 })
}
function filterText(query,...values){
 return !query||values.join(' ').toLocaleLowerCase('ru').includes(query)
}

// Use the pause between focus and typing. Pasting immediately, changing a
// filter or running without idle callbacks still uses the normal search path.
function prepareSearch(input,entries,text){
 if(typeof requestIdleCallback!=='function')return;
 let job;
 input.addEventListener('focus',()=>{
  const rows=entries();
  let i=0;
  function prepare(deadline){
   if(input.value||entries()!==rows)return;
   const end=performance.now()+5;
   while(i<rows.length&&deadline.timeRemaining()>1&&performance.now()<end){
    const row=rows[i++];
    row.search??=text(row)
   }
   if(i<rows.length)job=requestIdleCallback(prepare)
  }
  job=requestIdleCallback(prepare)
 });
 input.addEventListener('blur',()=>cancelIdleCallback(job))
}
