// Exercise the real preview buttons. Render to memory, never to a speaker.
const assert=require('node:assert/strict');
const fs=require('node:fs');
module.exports=async function checkScannerAudio(page,browser){
 const results=await page.evaluate(async capture=>{
  const rate=48000,frames=.4*rate;
  const volume=document.getElementById('scanVolume'),toggle=document.getElementById('sound');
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
  async function measure(ctx,save=false){
   const samples=(await ctx.startRendering()).getChannelData(0);
   let peak=0,sum=0,tail=0;
   for(const [i,x] of samples.entries()){
    peak=Math.max(peak,Math.abs(x));sum+=x*x;
    if(i>rate*.08)tail=Math.max(tail,Math.abs(x))
   }
   return {peak,rms:Math.sqrt(sum/frames),tail,pcm:save&&capture?Array.from(samples,x=>Math.round(x*32767)):undefined}
  }
  const initial=volume.value,levels={};
  for(const kind of ['new','repeat','missing']){
   const row=levels[kind]={old:await measure(reference(kind),true)};
   for(const level of ['quiet','medium','loud']){
    volume.value=level;volume.dispatchEvent(new Event('change'));
    press(kind);row[level]=await measure(audio,true)
   }
  }
  press('missing');now=.045;press('repeat');now=.08;press('new');
  const rapid=await measure(audio);
  now=0;press('repeat');now=.045;toggle.click();press('missing');
  const muted=await measure(audio);
  return {initial,levels,rapid,muted}
 },process.env.GITHUB_EVENT_NAME==='pull_request'&&browser==='chromium');
 const {initial,levels,rapid,muted}=results;
 assert.equal(initial,'medium');
 for(const [kind,row] of Object.entries(levels)){
  const db=level=>20*Math.log10(row[level].rms/row.old.rms);
  console.log('Scanner RMS dB vs 1.0.3',browser,kind,'medium',db('medium').toFixed(2),'loud',db('loud').toFixed(2),'peak',row.loud.peak.toFixed(3));
  assert.ok(row.quiet.rms<row.medium.rms&&row.medium.rms<row.loud.rms);
  assert.ok(db('medium')>6&&db('loud')>10);
  assert.ok(row.loud.peak>.8&&row.loud.peak<.9)
 }
 assert.ok(rapid.peak>.8&&rapid.peak<.9,'rapid presses must not clip');
 assert.ok(muted.peak>.8&&muted.tail<.0001,'mute cuts short a pending second pulse');
 if(levels.new.old.pcm){
  const pcm=Object.values(levels).flatMap(row=>['old','medium','loud'].map(level=>row[level].pcm));
  fs.mkdirSync('/tmp/parcel-tour',{recursive:true});
  fs.writeFileSync('/tmp/parcel-tour/tones-48k-s16le.pcm',Buffer.from(Int16Array.from(pcm.flat()).buffer))
 }
 await page.reload();
 await page.locator('main:not([inert])').waitFor();
 const volume=page.locator('#scanVolume');
 assert.equal(await volume.inputValue(),'loud');
 await volume.evaluate(el=>{el.value='medium';el.dispatchEvent(new Event('change'))})
};
