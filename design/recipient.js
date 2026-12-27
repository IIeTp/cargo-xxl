// Offline demonstration. Reuse the four sample products from the design gallery.
{
 const params=new URLSearchParams(location.search),previous=params.has('last');
 const loads={
  1:{id:1,name:'Ноябрь · 02',status:'delivered',closed:'2026-11-25 16:00:00'},
  2:{id:2,name:'Октябрь · 01',status:'delivered',closed:'2026-10-28 15:00:00'},
  3:{id:3,name:'Декабрь · 01',status:previous?'closed':'open',closed:previous?'2026-12-10 15:00:00':null}
 };
 const items=demoData.orders.slice(0,4).map((row,i)=>({
  title:row[2],variant:row[3],qty:1,cny:row[7],photo:row[10],load:[3,3,1,2][i],
  cost:[1816,3590,1203,2230][i],grams:[420,260,340,540][i],delivery:[595,368,465,728][i],
  status:i<2?'arrived':'delivered'
 }));
 const report={name:'Анна',paid:10000,items,loads};
 if(params.has('single')){
  report.items=[{...items[0],grams:null,delivery:null,status:'transit'}];
  report.loads={3:loads[3]};
  report.paid=0
 }
 if(params.has('long')){
  report.name='Александра Ковалевская';
  loads[3].name='Большой декабрьский груз из Гуанчжоу';
  items[0].cost=12345678
 }
 history.replaceState(null,'','#recipient-example');
 window.fetch=async url=>url==='/api/report'?Response.json(report):new Response('',{status:404})
}
