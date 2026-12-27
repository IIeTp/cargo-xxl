// Exercise the narrow directory with a long public name and a five-digit advance.
if(scene==='people'&&new URLSearchParams(location.search).has('long')){
 demoData.profiles={'Анна':'Анна Александровна Ковалевская'};
 demoData.payments.push({name:'Анна',amount:1234567,day:'2026-11-18',note:'Аванс'})
}
// Populate the long-list example with synthetic copies of the four sample products.
if(scene==='many'){
 const products=demoData.orders.slice(0,4);
 demoData.orders=[];demoData.ledger=[];demoData.bankLinks={};
 demoData.saved={};demoData.membership={};demoData.arrivals={};demoData.delivery={};demoData.pdd={};
 for(let i=0;i<1200;i++){
  const n=String(i+1).padStart(4,'0'),id='261116-'+String(10000000000001+i);
  const k=(i+Math.floor(i/4))%4,item=products[k].slice();
  item[0]='2026-11-16 11:00:00';item[1]=id;item[2]+=' №'+n;item[9]='DEMO'+n;
  const cost=[1816,3590,1203,2230][k];
  demoData.orders.push(item);
  demoData.saved[id]={cost,currency:'BYN',who:demoData.recipients[i%3]};
  demoData.pdd[id]={stage:['transit','signed','waiting','signed','transit'][i%5]};
  if(i<900)demoData.membership[id]=3;
  demoData.ledger.push({id:i+1,date:'2026-11-16',posted:'2026-11-17',cny:-item[7],byn:-cost,pdd:true,retail:true});
  demoData.bankLinks[id]={payment:i+1,kind:'exact',share:cost}
 }
}
