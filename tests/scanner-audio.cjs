// Exercise the real preview buttons. Render to memory, never to a speaker.
const assert=require('node:assert/strict');
module.exports=async function checkScannerAudio(page,browser){
 assert.equal(await page.locator('#testTones select, #testTones input[type=range]').count(),0);
 const results=await page.evaluate(async ()=>{
  const rate=48000,frames=.4*rate;
  const toggle=document.getElementById('sound');
  const press=kind=>document.querySelector('[data-tone="'+kind+'"]').click();
  const context=()=>new OfflineAudioContext(1,frames,rate);
  let audio,now=0;
  window.AudioContext=class{
   constructor(){
    audio=context();
    this.destination=audio.destination;
    this.createOscillator=()=>audio.createOscillator();
    this.createGain=()=>audio.createGain()
   }
   get currentTime(){return now}
   get state(){return audio.state==='closed'?'closed':'running'}
  };
  // Reference envelope and frequencies from server 1.0.3. Use the same sample
  // rate and 400 ms window (including rests) for every RMS comparison.
  function reference(kind){
   const ctx=context();
   const notes={new:[[990,0,.17]],repeat:[[785,0,.085],[785,.13,.085]],missing:[[330,0,.13],[196,.14,.21]]};
   for(const [hz,delay,duration] of notes[kind]){
    const wave=ctx.createOscillator(),gain=ctx.createGain(),t=.01+delay;
    wave.type=kind==='missing'?'triangle':'sine';wave.frequency.value=hz;
    gain.gain.setValueAtTime(.0001,t);
    gain.gain.exponentialRampToValueAtTime(kind==='missing'?.32:.22,t+.009);
    gain.gain.setValueAtTime(.16,t+duration*.55);
    gain.gain.exponentialRampToValueAtTime(.0001,t+duration);
    wave.connect(gain);gain.connect(ctx.destination);
    wave.start(t);wave.stop(t+duration+.01)
   }
   return ctx
  }
  async function measure(ctx){
   const samples=(await ctx.startRendering()).getChannelData(0);
   let peak=0,sum=0,tail=0;
   for(const [i,x] of samples.entries()){
    peak=Math.max(peak,Math.abs(x));sum+=x*x;
    if(i>rate*.08)tail=Math.max(tail,Math.abs(x))
   }
   return {peak,rms:Math.sqrt(sum/frames),tail}
  }
  const levels={};
  for(const kind of ['new','repeat','missing']){
   press(kind);
   levels[kind]={actual:await measure(audio),old:await measure(reference(kind))}
  }
  press('missing');now=.045;press('repeat');now=.08;press('new');
  const rapid=await measure(audio);
  now=0;press('repeat');now=.045;toggle.click();press('missing');
  const muted=await measure(audio);
  now=0;toggle.click();press('new');
  return {levels,rapid,muted,resumed:await measure(audio)}
 });
 const {levels,rapid,muted,resumed}=results;
 for(const [kind,{actual,old}] of Object.entries(levels)){
  const db=20*Math.log10(actual.rms/old.rms);
  console.log('Scanner RMS dB vs 1.0.3',browser,kind,db.toFixed(2),'peak',actual.peak.toFixed(3));
  assert.ok(db>10);
  assert.ok(Math.abs(actual.peak-.86)<.001)
 }
 assert.ok(rapid.peak>.8&&rapid.peak<.9,'rapid presses must not clip');
 assert.ok(muted.peak>.8&&muted.tail<.0001,'mute cuts short a pending second pulse');
 assert.ok(Math.abs(resumed.peak-.86)<.001,'unmuting restores high volume');
 await page.reload();
 await page.locator('main:not([inert])').waitFor();
};
