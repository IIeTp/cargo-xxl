function recipientAvatar(name,avatar=el('span','avatar')){
 avatar.setAttribute('aria-hidden','true');
 avatar.textContent=name?Array.from(name)[0].toLocaleUpperCase('ru'):'?';
 avatar.dataset.color=name?name.codePointAt(0)%7%4:'none';
 return avatar
}
// The extension hands off the order list to this page. Only Cargo XXL sees names.
const recipientNames=new Set(initialState.recipients||[]);
for(const entry of Object.values(saved))if(entry.who?.trim())recipientNames.add(entry.who.trim());
const newRecipient='\u0001'; // Control characters are not valid recipient names.
function recipientPicker(label,current,onPick,names=recipientNames){
 const box=el('div','recipient-picker'),select=el('select'),line=el('div','recipient-entry'),input=el('input');
 const button=el('button','link','Добавить');
 button.type='button';line.hidden=true;
 select.setAttribute('aria-label',label);
 input.type='text';input.autocomplete='off';input.maxLength=64;
 input.placeholder='Имя';input.setAttribute('aria-label','Новое имя · '+label);
 line.append(input,button);box.append(select,line);
 const option=(text,value)=>{const o=el('option','',text);o.value=value;return o};
 function choose(value){
  const match=Array.from(select.options).find(o=>o.value===value);
  if(match)match.selected=true
 }
 function fill(){
  const previous=select.options.length?select.value:current;
  select.replaceChildren(option('Не назначен',''),option('+ Новый получатель',newRecipient),
   ...[...names].sort((a,b)=>a.localeCompare(b,'ru')).map(n=>option(n,n)));
  choose(previous)
 }
 function set(name){
  current=name;
  if(line.hidden&&select.value!==name)choose(name)
 }
 function accept(){
  const text=input.value.trim().replace(/\s+/gu,' ');
  if(!text||/[\x00-\x1f\x7f]/.test(text)){
   input.setCustomValidity('Введи имя получателя');input.reportValidity();input.focus();return false
  }
  const key=text.toLocaleLowerCase('ru');
  const name=[...names].find(n=>n.toLocaleLowerCase('ru')===key)||text;
  if(!names.has(name)){
   names.add(name);
   for(const node of document.querySelectorAll('.recipient-picker')){
    if(node.names===names)node.fill()
   }
  }
  line.hidden=true;input.value='';set(name);onPick(name);return true
 }
 box.names=names;box.fill=fill;fill();
 select.onchange=()=>{
  line.hidden=select.value!==newRecipient;
  if(!line.hidden){input.focus();return}
  current=select.value;input.value='';onPick(current)
 };
 button.onclick=accept;
 input.oninput=()=>input.setCustomValidity('');
 input.onkeydown=e=>{
  if(e.key==='Enter'){e.preventDefault();accept()}
  if(e.key==='Escape'){e.preventDefault();e.stopPropagation();line.hidden=true;set(current);select.focus()}
 };
 return {box,set,finish:()=>line.hidden||accept()}
}
