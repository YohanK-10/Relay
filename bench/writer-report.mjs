import {readFile,writeFile} from 'node:fs/promises'
import assert from 'node:assert/strict'
import {percentiles} from '../web/load-protocol.mjs'

const files=process.argv.slice(2)
assert(files.length,'Supply raw writer reports in ascending order')
const failures=[]
const stages=[]
for(const file of files) {
  const report=JSON.parse(await readFile(file))
  for(const s of report.stages) {
    if(!s.verified) {
      const last=s.rounds.at(-1)
      failures.push('At '+s.count.toLocaleString('en')+' writers, '+(last?.acknowledged??0)+' edits were acknowledged. This attempt failed and is excluded from the chart.')
      continue
    }
    const n=s.count
    assert(n>(stages.at(-1)?.n || 0))
    assert.equal(s.rounds.length,report.rounds)
    assert.equal(s.historyVerified,n*report.rounds+1)
    assert.equal(s.retryVersion,2)
    assert.equal(s.unexpectedClosures,0)
    const waves=s.rounds.map(r=>{
      assert(r.freshViewerVerified && !r.postErrors && r.writersVerified===n && r.committed===n)
      assert.equal(r.samples.length,n)
      assert.equal(new Set(r.samples.map(x=>x.writer)).size,n)
      assert.equal(new Set(r.samples.map(x=>x.version)).size,n)
      return [r.maxRequestsInFlight,r.ackMs.p95,r.waveNotifiedMs,r.allVerifiedMs]
    })
    const stats=percentiles(s.rounds.flatMap(r=>r.samples.map(x=>x.ackMs)))
    assert.deepEqual(stats,s.ackMs)
    stages.push({n,waves,stats,split:[s.writersByNode.a,s.writersByNode.b]})
  }
}
assert(stages.length)
const html=`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Relay · Concurrent writers</title>
<style>
*{box-sizing:border-box}body{margin:0 auto;padding:4vw;max-width:1010px;background:#f5f5ee;color:#153e37;font:16px/1.48 system-ui,sans-serif}
header{display:flex;justify-content:space-between;font-size:12px;text-transform:uppercase;letter-spacing:2px;font-weight:700;border-bottom:1px solid #adbfb6;padding-bottom:15px}
h1{font:normal clamp(36px,6vw,65px)/1.08 Georgia;margin:34px 0 15px;letter-spacing:-.03em}p{max-width:70ch;margin:12px 0 24px}section{border:1px solid #ccdad0;padding:clamp(14px,3vw,30px);background:#fff;border-radius:16px}
h2{font-size:18px;margin:0}select{font:inherit;padding:5px;color:inherit;background:white;border:1px solid #adbfb6;border-radius:6px}
aside{display:flex;justify-content:space-between;align-items:center;margin-bottom:16px;flex-wrap:wrap;gap:8px}
button{color:inherit;background:transparent;display:grid;grid-template-columns:58px 1fr 85px;align-items:center;gap:10px;text-align:right;width:100%;border:0;font:inherit;font-variant-numeric:tabular-nums;padding:7px;cursor:pointer;border-radius:6px}
button:hover,button[aria-pressed=true]{background:#e2f1e8}i{height:12px;background:#277964;border-radius:2px;min-width:2px}button[aria-pressed=true] i{background:#ce582b}
small,footer{font-size:14px;color:#456359}article{overflow:auto;margin:20px 0}table{width:100%;text-align:right;font-size:14px;font-variant-numeric:tabular-nums;border-collapse:collapse}
th,td{padding:9px 5px;border-bottom:1px solid #ccdad0}th:first-child,td:first-child{text-align:left}
@media(max-width:500px){button{grid-template-columns:42px 1fr 73px;font-size:14px}table{font-size:12px}}
</style>
<header><span>Relay / 1.4</span><span>Local experiment</span></header>
<h1>Everyone edits one paragraph.</h1>
<p>Each writer has an account, a live connection and a separate copy of the document. At the signal, all writers submit one edit against the same revision. Select a row to inspect the burst.</p>
<section><aside><h2>Save acknowledgement</h2><label>Percentile <select id="q"><option>p50</option><option selected>p95</option><option>p99</option></select></label></aside>
<small>Writers on the left · elapsed time on the right</small><div id="chart"></div>
<article id="details" aria-live="polite"></article>
<small>Peak counts overlapping requests awaiting response headers. All notified includes waiting for the last save and every socket. All checked adds reads in batches of 16 and local Yjs verification. The fresh reader and audit follow separately.</small></section>
<p>Every plotted run passed. All editors and a fresh reader agreed on the order and saw every marker once. The test also checked every revision's author and retried the earliest edit.</p>
${failures.length?'<p><b>Failed attempts</b> · '+failures.join(' ')+' See the <a href="Writer-incident.md">incident report</a>.</p>':''}
<footer>Two Spring Boot replicas, one PostgreSQL database and one Yjs worker on a single laptop. These are synchronized bursts by synthetic clients. The experiment excludes continuous typing, browser rendering and internet latency. Larger stages run once because the document has a size limit.</footer>
<script>
const data=${JSON.stringify(stages)},q=document.querySelector('#q'),chart=document.querySelector('#chart'),details=document.querySelector('#details')
let selected=data.length-1
const fmt=x=>x<1000?Math.round(x)+' ms':(x/1000).toFixed(2)+' s'
function select(i){
  selected=i
  Array.from(chart.children).forEach((el,k)=>el.setAttribute('aria-pressed',k===i))
  const s=data[i]
  details.innerHTML='<h2>'+s.n.toLocaleString('en')+' writers · '+s.stats.count.toLocaleString('en')+' edits</h2><small>Server A hosted '+s.split[0]+' writers and B hosted '+s.split[1]+'.</small><table><thead><tr><th>Round</th><th>Peak</th><th>Save p95</th><th>All notified</th><th>All checked</th></tr></thead><tbody>'+s.waves.map(([peak,p95,n,c],j)=>'<tr><td>'+(j+1)+'</td><td>'+peak+'</td><td>'+fmt(p95)+'</td><td>'+fmt(n)+'</td><td>'+fmt(c)+'</td></tr>').join('')+'</tbody></table>'
}
function draw(){
  const max=Math.max(...data.map(x=>x.stats[q.value]))
  chart.replaceChildren(...data.map((s,i)=>{
    const b=document.createElement('button'),v=s.stats[q.value]
    b.innerHTML='<b>'+s.n.toLocaleString('en')+'</b><i style="width:'+100*v/max+'%"></i>'+fmt(v)
    b.onclick=()=>select(i)
    return b
  }))
  select(selected)
}
q.onchange=draw
draw()
</script></html>`
await writeFile('evidence/Writers.html',html)
console.table(stages.map(({n,waves,stats})=>({n,rounds:waves.length,peak:Math.max(...waves.map(w=>w[0])),...stats})))
