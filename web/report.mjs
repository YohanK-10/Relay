import {readFileSync,writeFileSync} from 'node:fs'
import assert from 'node:assert/strict'
const data=['comparison','initial-comparison'].map(file=>JSON.parse(readFileSync('evidence/'+file+'.json','utf8')))
for(const d of data){
  assert.equal(d.errorCount,0)
  assert.deepEqual(d.runs.map(r=>r.mode),['poll','live'])
  for(const run of d.runs) assert.equal(run.samples.length,10)
}
const html = `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Relay · Live editing measurements</title>
<style>
*{box-sizing:border-box}body{margin:0;color:#242422;background:#f8f8f6;font:16px/1.5 "Segoe UI",sans-serif}main{max-width:920px;margin:auto;padding:36px 20px}
header,.switch,.numbers,.key,.meta{display:flex;align-items:center;gap:14px;flex-wrap:wrap}
header{margin-bottom:28px;justify-content:space-between;font-size:13px;color:#625f59}
header b{font-size:23px;letter-spacing:-.7px;color:#222}header i{display:inline-block;background:linear-gradient(to bottom,#ed532e 43%,transparent 43% 55%,#de411b 55%);width:18px;height:20px;transform:skew(-32deg);margin:0 12px 0 6px}
h1{font-size:clamp(28px,5vw,41px);line-height:1.13;letter-spacing:-.04em;margin:0}p{color:#5d5a56;margin:12px 0 24px}
.switch{gap:4px}button{background:none;border:1px solid #ccc9c2;border-radius:10px;font:600 14px "Segoe UI",sans-serif;color:#41403e;padding:10px 15px;cursor:pointer}button[aria-pressed=true]{color:white;background:#242422;border-color:#242422}
section{margin:14px 0 20px;border:1px solid #e1e0db;border-radius:18px;background:white;padding:clamp(13px,3vw,30px)}
.numbers{gap:5%;border-bottom:1px solid #e1e0db;padding-bottom:20px;align-items:start}
.numbers div{font-size:13px;color:#575450}.numbers b{font-size:clamp(21px,4vw,32px);display:block;letter-spacing:-1px;font-variant-numeric:tabular-nums;color:#242422}
.key{margin:20px 0 12px;gap:18px;color:#464542;font-size:14px}.key span:before{content:"";display:inline-block;width:10px;height:10px;background:#ca4b29;border-radius:50%;margin-right:6px}.key span+span:before{background:#167a6c}
.row{display:grid;grid-template-columns:26px 1fr 52px 52px;align-items:center;font-size:13px;font-variant-numeric:tabular-nums;gap:6px;height:30px}
.track{background:linear-gradient(90deg,#efeee9 1px,transparent 1px);background-size:25% 100%;height:100%;position:relative;border-right:1px solid #efeee9}
.track i{position:absolute;height:7px;top:6px;border-radius:0 3px 3px 0;background:#ca4b29}.track i+i{top:16px;background:#167a6c}
.row span{text-align:right;font-weight:600;color:#b24525}.row span+span{color:#146655}
.row:hover{background:#f8f8f6}.meta{font-size:13px;color:#605e58;margin-top:15px;justify-content:space-between}#note{margin:5px 0 0;font-size:14px}
h2{font-size:19px;margin:12px 0 6px}footer{font-size:14px;color:#63615d}details{margin-top:16px;font-size:13px}summary{cursor:pointer}
</style>
<main><header><b><i></i>Relay</b>Local experiment &nbsp; / &nbsp; Two Chrome sessions</header>
<h1>How quickly does a teammate see an edit?</h1>
<p>Alice adds a short line of text. Sam sees it after the server saves it. Each pair below uses the same pause before typing.</p>
<div class="switch"><button aria-pressed="true">Faster save path</button><button aria-pressed="false">Original save path</button></div>
<section><div class="numbers" id="numbers"></div><p id="note"></p>
<div class="key"><span>Polling</span><span>WebSocket notification</span></div>
<div id="plot"></div>
<div class="meta"><span>Input to second browser update · milliseconds</span><span id="counts"></span></div></section>
<h2>How to read this</h2>
<footer>Both modes save through the same HTTP endpoint. Polling checks every two seconds. A WebSocket announces committed revisions so the reader knows when to fetch. The measurement includes the delay before saving and ends at the visible editor’s DOM change, before pixel rendering. The samples were collected sequentially, with one warm-up per mode. Ten observations describe this run only. They cannot establish production performance.
<details><summary>Test environment and sample limits</summary><p id="system"></p></details></footer></main>
<script>
const data=${JSON.stringify(data).replaceAll('<','\\u003c')}
const get=id=>document.getElementById(id)
const buttons=[...document.querySelectorAll('button')]
function show(index){
  const d=data[index], [poll,live]=d.runs
  buttons.forEach((b,i)=>b.setAttribute('aria-pressed',String(index===i)))
  get('numbers').innerHTML=[['Median polling',poll.medianMs+' ms'],['Median live',live.medianMs+' ms'],['Median reduction',Math.round(100*(1-live.medianMs/poll.medianMs))+'%']].map(([label,value])=>'<div>'+label+'<b>'+value+'</b></div>').join('')
  get('note').textContent=index?'600 ms pause before saving. Every write fetches the latest document first.':'180 ms pause before saving. Writers skip the extra read unless a merge is needed.'
  get('plot').innerHTML=poll.samples.map((s,i)=>{
    const bars=[s.latencyMs,live.samples[i].latencyMs]
    return '<div class="row">'+(i+1)+'<div class="track">'+bars.map(v=>'<i style="width:'+100*v/Math.max(3000,...data.flatMap(d=>d.runs.map(r=>r.p95Ms)))+'%"></i>').join('')+'</div>'+bars.map(v=>'<span>'+v+'</span>').join('')+'</div>'
  }).join('')
  get('counts').textContent='20 edits · '+d.errorCount+' errors'
  const env=d.environment
  get('system').textContent=[d.startedAt,env.cpu.trim(),env.ramGiB+' GiB RAM',env.os+' '+env.release,'Chrome '+env.chrome,'Node '+env.node,'Seed '+d.seed,'Nearest-rank p95 is the maximum with this sample size.'].join(' · ')
}
buttons.forEach((b,i)=>b.onclick=()=>show(i))
show(0)
</script></html>`
writeFileSync('evidence/Latency.html',html)
