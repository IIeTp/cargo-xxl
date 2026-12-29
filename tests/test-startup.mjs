// Run inline scripts in parser order, including a failed request that settles
// while the browser is still reading the page.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {setImmediate as flush} from 'node:timers/promises';
import {parseHTML} from 'linkedom';
import {fixture} from './test-virtual-gallery.cjs';

const html=fs.readFileSync('public/index.html','utf8');
const scriptsBeforeMain=(html.slice(0,html.indexOf('<main')).match(/<script>/g)||[]).length;
for(const mode of ['login','offline','recipient']){
 const {window,document}=parseHTML(html);
 const location=new URL('http://127.0.0.1:8777/'+(mode==='recipient'?'#recipient-example':'#orders'));
 const requests=[],errors=[];
 const context=vm.createContext({document,window,location,URL,URLSearchParams,AbortSignal,TextDecoder,TextEncoder,
  atob,Blob,setTimeout:()=>0,clearTimeout,console:{...console,error:e=>errors.push(e)},
  fetch:async(url,options)=>{
   requests.push({url,options});
   if(mode==='offline')throw Error('offline');
   return Response.json({setup:false},{status:mode==='recipient'?404:401})
  }});
 const scripts=[...document.querySelectorAll('script')];
 for(const script of scripts.slice(0,scriptsBeforeMain))await vm.runInContext(script.textContent,context);
 await flush();
 assert.deepEqual(requests.map(r=>r.url),mode==='recipient'?[]:['/api/state']);
 for(const script of scripts.slice(scriptsBeforeMain))await vm.runInContext(script.textContent,context);
 assert.deepEqual(requests.map(r=>r.url),[mode==='recipient'?'/api/report':'/api/state']);
 const {options}=requests[0];
 assert.equal(options.headers['X-Cargo'],'8777');
 assert.equal(options.headers['X-Cargo-State'],mode==='recipient'?undefined:'rows-v1');
 assert.equal(options.cache,'no-store');
 if(mode==='login'){
  assert.equal(document.getElementById('gate').hidden,false);
  assert.equal(errors.length,0)
 }else if(mode==='offline'){
  assert.equal(errors.length,1);
  assert.match(document.querySelector('main').textContent,/Повторить/)
 }else{
  assert.deepEqual(JSON.parse(options.body),{token:'example'});
  assert.match(document.getElementById('myName').textContent,/Ссылка недействительна/)
 }
 let reloads=0;
 location.reload=()=>reloads++;
 const event=(type,persisted)=>window.dispatchEvent(Object.assign(new window.Event(type),{persisted}));
 event('pageshow',false);
 assert.equal(reloads,0);
 event('pagehide',true);
 assert.ok(document.documentElement.hidden,'hide personal data before freezing the document');
 event('pageshow',true);
 assert.equal(reloads,1,'restore using a fresh session check');
}
// Saving a manual parcel from an unknown scan reloads the scanner and
// restores the parcel before the first screen finishes opening.
{
 const {window,document}=parseHTML(html);
 const location=new URL('http://127.0.0.1:8777/#scan');
 const batch='mp-12345678',history={state:{manual:batch,action:'scan'},replaceState(state){this.state=state}};
 const state=fixture(2),id=state.orders[0][1];
 state.manual={[id]:{batch,shop:'Dewu',reference:'ABCDE',product:''}};
 state.arrivals={TRACK0:{id:1,stamp:'2026-11-18 10:00:00'}};
 delete state.bankLinks[id];
 const context=vm.createContext({document,window,location,history,URL,AbortSignal,TextDecoder,TextEncoder,innerWidth:1000,
  atob,Blob,setTimeout:()=>0,clearTimeout,console,fetch:async()=>Response.json(state)});
 for(const script of document.querySelectorAll('script'))await vm.runInContext(script.textContent,context);
 assert.equal(history.state,null);
 assert.equal(document.getElementById('track').value,'TRACK0');
 assert.ok(document.querySelector('#result .weigh input'),'the initial prompt replaced the restored weight editor');
 assert.match(document.getElementById('result').textContent,/Товар 0000/)
}
// Reading the scroll container after switching visible panels forces layout.
// Only an actual tab change needs to reset a previous scroll position.
for(const phone of [false,true]){
 const {window,document}=parseHTML(html);
 const get=id=>document.getElementById(id);
 const scroll=get('pageScroll'),reads=[];
 Object.defineProperty(scroll,'clientHeight',{get(){
  reads.push(get('ordersPage').hidden?'other':'orders');
  return phone?760:0
 }});
 const target=phone?scroll:window,offset=phone?'scrollTop':'scrollY';
 target[offset]=0;
 target.scrollTo=(x,y)=>{target[offset]=y};
 const location=new URL('http://127.0.0.1:8777/#orders');
 const navigations=[];
 const history={replaceState(state,title,path){
  navigations.push([path,get('ordersPage').hidden,get('peoplePage').hidden]);
  this.state=state;
  location.href=new URL(path,location).href
 }};
 const state=fixture(6),events=[];
 state.marketDetails=[];
 let indexed=0,tracks=0,singletons=0;
 class TrackIndexes extends Map{
  set(key,value){
   if(value?.id===key&&value?.qty&&value.tracking)indexed++;
   const first=Array.isArray(value)?value[0]:value;
   if(key&&first?.trackKey===key){
    if(!this.has(key))tracks++;
    if(Array.isArray(value)&&value.length===1)singletons++
   }
   return super.set(key,value)
  }
 }
 state.orders[1][9]='  ｔＲ-aＣ k０ ';
 state.saved[state.orders[0][1]].grams=1234567;
 // Initialize the shared formatter while the state request is in flight.
 const intl=Object.create(Intl);
 intl.NumberFormat=class extends Intl.NumberFormat{
  constructor(...args){super(...args);if(args[0]==='ru-RU')events.push('format')}
 };
 const context=vm.createContext({document,window,location,history,URL,AbortSignal,TextDecoder,TextEncoder,innerWidth:1000,
  atob,Blob,setTimeout:()=>0,clearTimeout,console,Intl:intl,Map:TrackIndexes,fetch:async()=>{
   events.push('request');
   return {ok:true,status:200,json:async()=>{events.push('decode');return state}}
  }});
 for(const script of document.querySelectorAll('script'))await vm.runInContext(script.textContent,context);
 assert.equal(get('ordersPage').hidden,false);
 assert.equal(indexed,0,'no ID map for a list without marketplace allocations');
 assert.equal(tracks,0,'defer scan groups while opening the order list');
 assert.deepEqual(reads,[],'no scroll lookup while opening the first page');
 assert.deepEqual(navigations,[],'preserve the initial import or navigation hash');
 target[offset]=170;
 get('goPeople').click();
 assert.equal(get('peoplePage').hidden,false);
 assert.deepEqual(navigations,[['/#people',false,true]],'save browser history before invalidating layout');
 assert.equal(location.hash,'#people');
 get('goPeople').click();
 assert.equal(navigations.length,1,'no duplicate history entry on the active page');
 assert.equal(get('totalGrams').textContent,(1234567).toLocaleString('ru-RU')+' г всего');
 assert.deepEqual(events,['request','format','decode']);
 assert.equal(target[offset],0);
 assert.ok(reads.length>0&&reads.every(page=>page==='orders'),'read scroll position before changing pages');
 get('goScan').click();
 assert.match(get('result').textContent,/Треков в списке · 5/);
 assert.equal(tracks,5,'index each normalized label once');
 assert.equal(singletons,0,'only shared labels need an array in the index');
 get('track').value=' ｔＲＡＣＫ-０ ';
 get('searchBox').onsubmit({preventDefault(){}});
 assert.equal(get('track').value,'TRACK0');
 assert.equal(get('result').querySelectorAll('.parcel-header').length,2,'shared normalized label');
 get('goOrders').click();get('goScan').click();
 assert.equal(tracks,5,'reuse scan groups when returning to the scan tab');
 assert.equal(get('result').querySelectorAll('.parcel-header').length,2,'retain the previous lookup');
 assert.equal(state.orders[1][9],'  ｔＲ-aＣ k０ ','preserve the original label')
}
console.log('PASS early state request, retry, login, isolated recipient reports and tab scrolling');
