// Embedded at build time. There is no request for a separate Wasm file.
function loadCargoCore(base64) {
    try {
        const bytes = Uint8Array.from(atob(base64), c => c.charCodeAt(0));
        const core = new WebAssembly.Instance(new WebAssembly.Module(bytes)).exports;
        if (core.cargo_delivery(65001,50800,4000,350) !== 486n) return null;
        return core;
    } catch { return null; }
}
const cargoCore = loadCargoCore('CARGO_WASM_BASE64');
function cargoRate(shipment) {
    const {charge, gross, tare} = shipment;
    if (cargoCore) return Number(cargoCore.cargo_rate(charge, gross, tare)) / 10000;
    const net = BigInt(gross - tare);
    return Number((BigInt(charge)*100000n + net/2n)/net) / 10000;
}
function cargoParts(shipment, weights) {
    const {charge, gross, tare} = shipment;
    const grams = weights.reduce((s,n)=>s+n,0);
    if (!weights.length || !weights.every(n=>Number.isSafeInteger(n)&&n>0) ||
        !Number.isSafeInteger(grams) || grams>gross-tare) return null;
    if (cargoCore && weights.length<=cargoCore.cargo_capacity()) {
        const total = Number(cargoCore.cargo_delivery(charge,gross,tare,grams));
        if (total<0) return null;
        new Int32Array(cargoCore.memory.buffer,cargoCore.cargo_weights(),weights.length).set(weights);
        if (!cargoCore.cargo_distribute(total,weights.length)) return null;
        return Array.from(new Int32Array(cargoCore.memory.buffer,cargoCore.cargo_shares(),weights.length));
    }
    const net = BigInt(gross-tare);
    const total = Number((BigInt(charge)*BigInt(grams)+net/2n)/net);
    return total ? splitMoney(total,weights) : weights.map(()=>0);
}
function cargoExchange(byn100,cny100) {
    if(!Number.isSafeInteger(byn100)||byn100<0||!Number.isSafeInteger(cny100)||cny100<=0)return null;
    const b=BigInt(byn100),y=BigInt(cny100);
    const rate=cargoCore ? cargoCore.cargo_exchange(b,y) : (b*100n+y/2n)/y;
    return rate<0n ? null : Number(rate)/100;
}
