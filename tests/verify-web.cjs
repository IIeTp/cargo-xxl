const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),assert=require('node:assert/strict');
const root=path.join(__dirname,'..');
const base64=fs.readFileSync(path.join(root,'build/cargo.wasm')).toString('base64');
const code=fs.readFileSync(path.join(root,'web/delivery.js'),'utf8').replace('CARGO_WASM_BASE64',base64);
const exportsJS=';({cargoRate,cargoExchange,cargoParts,cargoCore})';
const core=vm.runInNewContext(code+exportsJS,{atob});
assert.ok(core.cargoCore);
assert.equal(core.cargoExchange(225,500),0.45);
assert.equal(core.cargoExchange(0,0),null);
const sample={gross:50800,tare:4000,charge:65001};
assert.equal(core.cargoRate(sample),13.8891);
assert.deepEqual(Array.from(core.cargoParts(sample,[350])),[486]);
assert.equal(core.cargoParts(sample,[46801]),null);
assert.deepEqual(Array.from(core.cargoParts({gross:3,tare:0,charge:2},[1,1,1])),[1,1,0]);
let tested=0;
for(let n=1;n<=104;n++){
  const weights=Array.from({length:n},(_,i)=>1+(313*i+7*n)%3329);
  const sum=weights.reduce((a,b)=>a+b,0);
  for(const charge of [0,1,222,65001,999999999]){
    for (const net of [sum,sum+700]){
      const parts=Array.from(core.cargoParts({gross:net+5,tare:5,charge},weights));
      const target=Number((BigInt(charge)*BigInt(sum)+BigInt(net>>1))/BigInt(net));
      assert.equal(parts.length,n);
      assert.equal(parts.reduce((a,b)=>a+b,0),target);
      for(let i=0;i<n;i++)assert.ok(Math.abs(parts[i]-target*weights[i]/sum)<1);
      tested++;
    }
  }
}
if(process.argv[2]){
 const html=fs.readFileSync(process.argv[2],'utf8');
 assert.ok(html.includes(code)&&html.includes("const costs=cargoParts(shipment,items.map(weightOf))"));
 assert.ok(!/<script[^>]+\bsrc\s*=/i.test(html));
 assert.ok(!html.includes('CARGO_WASM_BASE64'));
}
console.log('WebAssembly and browser adapter passed '+tested+' allocation checks.');
