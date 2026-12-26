module.exports=function art(n){
 // Opaque edges and a centred subject make gutters and cropping visible in phone captures.
 if(n===0)return `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="600" viewBox="0 0 300 300">
 <defs>
  <radialGradient id="wall"><stop stop-color="#fff6e8"/><stop offset="1" stop-color="#eaded5"/></radialGradient>
  <radialGradient id="shade" cx=".68" cy=".2" r=".75"><stop stop-color="#f99756"/><stop offset=".4" stop-color="#de6525"/><stop offset=".84" stop-color="#a33b13"/><stop offset="1" stop-color="#7b3016"/></radialGradient>
  <linearGradient id="stem"><stop stop-color="#8f3010"/><stop offset=".28" stop-color="#c8490e"/><stop offset=".76" stop-color="#fa7923"/><stop offset="1" stop-color="#d9601f"/></linearGradient>
  <linearGradient id="light" x2="0" y2="1"><stop stop-color="#fff7a6"/><stop offset=".14" stop-color="#ffbc47" stop-opacity=".85"/><stop offset="1" stop-color="#ffa540" stop-opacity="0"/></linearGradient>
  <filter id="blur" x="-60%" width="220%" y="-300%" height="700%"><feGaussianBlur stdDeviation="7"/></filter>
 </defs>
 <rect width="300" height="300" fill="url(#wall)"/>
 <ellipse cx="145" cy="260" rx="80" ry="7" filter="url(#blur)" fill="#774127" opacity=".37"/>
 <ellipse cx="150" cy="143" rx="103" ry="9" fill="#ffe598"/>
 <path d="M115 137h70v118c0 11-70 11-70 0z" fill="url(#stem)"/>
 <path d="M115 137h70v77h-70z" fill="url(#light)"/>
 <path d="M47 143a103 103 0 0 1 206 0q-103-8-206 0" fill="url(#shade)"/>
 </svg>`;
 const colors=[null,'#748565','#3a6496','#b79574'];
 const shapes=[null,'M45 146a105 105 0 0 1 210 0h-26a79 79 0 0 0-158 0zM40 143h65v96H40zM195 143h65v96h-65z','M93 70h114l-15 189h-84zM85 42h130v22H85z','M54 134a96 96 0 0 1 192 0v118H54z'];
 return '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="300"><rect width="300" height="300" fill="#efe9e2"/><path fill="'+colors[n]+'" d="'+shapes[n]+'"/></svg>'
};
