// Exercise the real preview buttons. Render to memory, never to a speaker.
const assert=require('node:assert/strict');
module.exports=async function checkScannerAudio(page,browser){
 assert.equal(await page.locator('#testTones select, #testTones input[type=range]').count(),0);
 const render=rate=>page.evaluate(async rate=>{
  const frames=.4*rate;
  const toggle=document.getElementById('sound');
  const press=kind=>document.querySelector('[data-tone="'+kind+'"]').click();
  const context=()=>new OfflineAudioContext(1,frames,rate);
  let audio,now=0;
  window.AudioContext=class{
   constructor(){
    audio=context();
    this.destination=audio.destination;
    this.sampleRate=rate;
    this.createBuffer=(...args)=>audio.createBuffer(...args);
    this.createBufferSource=()=>audio.createBufferSource();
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
   const block=Math.round(rate*.02);
   let peak=0,sum=0,tail=0,power=0,maxPower=0,click=0;
   for(const [i,x] of samples.entries()){
    peak=Math.max(peak,Math.abs(x));sum+=x*x;
    power+=x*x;
    if(i>=block)power-=samples[i-block]**2;
    maxPower=Math.max(maxPower,power);
    // A hard start, stop or gap produces a sharp jump even below full scale.
    if(i>=3)click=Math.max(click,Math.abs(x-3*samples[i-1]+3*samples[i-2]-samples[i-3]));
    if(i>rate*.08)tail=Math.max(tail,Math.abs(x))
   }
   // Count full cycles in two 40 ms windows to check the audible pattern.
   const cycles=start=>{
    const from=Math.round(start*rate);
    let n=0;
    for(let i=from;i<from+Math.round(.04*rate);i++)if(samples[i-1]<=0&&samples[i]>0)n++;
    return n
   };
   return {peak,rms:Math.sqrt(sum/frames),tail,click,burst:Math.sqrt(maxPower/block),first:cycles(.04),second:cycles(.20)}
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
 },rate);
 for(const rate of [44100,48000]){
  const {levels,rapid,muted,resumed}=await render(rate);
  const {new:found,repeat,missing}=levels;
  assert.ok(found.actual.first>60&&found.actual.second===0,'one high chime');
  assert.ok(repeat.actual.first>44&&Math.abs(repeat.actual.first-repeat.actual.second)<=1,'two equal pulses');
  assert.ok(missing.actual.first>missing.actual.second&&missing.actual.second>20,'descending alert');
  const cues=Object.values(levels).map(row=>row.actual);
  for(const [kind,{actual,old}] of Object.entries(levels)){
   const db=20*Math.log10(actual.rms/old.rms);
   console.log('Scanner RMS dB vs 1.0.3',browser,rate,kind,db.toFixed(2),'peak',actual.peak.toFixed(3),'20ms RMS',actual.burst.toFixed(3),'edge',actual.click.toFixed(4));
   assert.ok(db>10,'keep the loud scanner cues')
  }
  for(const cue of [...cues,rapid,muted,resumed]){
   assert.ok(cue.click<.02,'avoid abrupt waveform discontinuities');
   assert.ok(cue.burst<.63,'rapid presses must not increase the peak RMS level');
   assert.ok(Math.abs(cue.peak-.86)<.001,'keep the same high level including rapid presses')
  }
  assert.ok(muted.tail<.0001,'mute cuts short a pending second pulse');
  assert.ok(Math.abs(resumed.peak-levels.new.actual.peak)<.001,'unmuting restores the same level')
 }
 await page.reload();
 await page.locator('main:not([inert])').waitFor();
};
