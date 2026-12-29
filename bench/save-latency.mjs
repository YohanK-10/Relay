import {readFile,writeFile} from 'node:fs/promises'
import assert from 'node:assert/strict'
import {percentiles} from '../web/load-protocol.mjs'
const read=async name=>JSON.parse(await readFile('evidence/'+name+'.json','utf8'))
const before=await read('writers-before-10-100-500-1000-warm')
const after=await read('writers-after-10-100-500-1000-warm')
const oldPeak=await read('writers-3000-wave-warm')
const newPeak=await read('writers-batched-3000-wave-warm')
const failed=await read('writers-batched-3000-wave-warm-failed')
assert(failed.errors.length>0 && !failed.stages[0].verified)
const paced=await read('paced')
const table=[]
const plots=[]
function validate(report) {
  assert.deepEqual(report.errors,[])
  assert.equal(report.counts.length,report.stages.length)
  for(const s of report.stages) {
    assert(s.verified && s.preconnected && !s.unexpectedClosures)
    assert.equal(s.rounds.length,report.rounds)
    assert.equal(s.historyVerified,1+report.rounds*s.count)
    assert.equal(s.retryVersion,2)
    for (const r of s.rounds) {
      assert(r.freshViewerVerified && !r.postErrors)
      for (const value of [r.acknowledged,r.writersVerified,r.committed,r.samples.length]) assert.equal(value,s.count)
      assert.equal(new Set(r.samples.map(x=>x.version)).size,s.count)
      assert.equal(new Set(r.samples.map(x=>x.writer)).size,s.count)
    }
    assert.deepEqual(percentiles(s.rounds.flatMap(r=>r.samples.map(x=>x.ackMs))),s.ackMs)
  }
}
function compare(a,b) {
  validate(a)
  validate(b)
  assert.deepEqual(a.counts,b.counts)
  assert.equal(a.rounds,b.rounds)
  assert.deepEqual(a.host,b.host)
  for(const [i,s] of a.stages.entries()) {
    const t=b.stages[i]
    assert.equal(s.count,t.count)
    const p=s.ackMs.p95,q=t.ackMs.p95
    plots.push({n:s.count,before:s.ackMs,after:t.ackMs})
    const peak=x=>Math.max(...x.rounds.map(r=>r.maxRequestsInFlight))
    table.push('| '+[s.count,a.rounds,peak(s)+' / '+peak(t),p,q,(100*(1-q/p)).toFixed(1)+'%',t.ackMs.p50,t.ackMs.p99].join(' | ')+' |')
  }
}
compare(before,after)
compare(oldPeak,newPeak)
const r=newPeak.stages[0].rounds[0]
for(const key of ['peerMs','ackMs','lagMs'])assert.deepEqual(percentiles(paced.samples.map(x=>x[key])),paced[key])
assert.equal(paced.edits,paced.samples.length)
const output=`# Relay · Save latency

Each client inserts one four-character marker at the same position in its own copy of the document. All clients submit against the same revision. Each request carries a separate authenticated identity and operation ID. The driver requires all writers and a new reader to agree on the content, the order and exactly one occurrence of every marker. It also checks the author of every revision and retries the oldest request.

## Acknowledgement time in milliseconds

| Writers | Rounds | Peak overlapping requests before / after | Prior p95 | Batched p95 | p95 reduction | Batched p50 | Batched p99 |
|---:|---:|---:|---:|---:|---:|---:|---:|
${table.join('\n')}

The timer starts when the driver begins a POST and ends when it parses the acknowledgement. It includes client scheduling, network, contention and commit. Per-stage percentiles use nearest rank over all individual requests across all rounds. Large bursts share a queue, so individual timings are correlated.

The first four rows compare [a fresh run of the previous code](writers-before-10-100-500-1000-warm.json) and [the new code](writers-after-10-100-500-1000-warm.json). Each runs three rounds per level with preconnected clients, a 300 ms live refresh interval, the same dedicated database and a fresh document at each level. The 3,000 row compares the [earlier successful 1.4 run](writers-3000-wave-warm.json) with [one new burst](writers-batched-3000-wave-warm.json) under the same stress settings. Earlier [failed attempts](Writer-incident.md) remain available. The measurements share one laptop and background load varied. These are observed samples, with no production capacity or statistical significance claim.

The [first batched attempt at 3,000](writers-batched-3000-wave-warm-failed.json) with the separate demo replicas also active failed. Only 1,448 requests were acknowledged. There were 1,261 timeouts, 183 HTTP 502s, 107 HTTP 503s and one HTTP 403. The independent read saw 2,152 commits. A later database read saw 2,611. Free host memory fell below 100 MiB. The exact causes of the individual errors were not isolated. A timeout does not establish that the database rejected the operation.

The comparison uses successful isolated runs with the other demo replicas paused. All 3,000 writers were acknowledged by ${r.waveAckMs} ms. All live sockets had reached the final revision by ${r.waveNotifiedMs} ms. The driver finished checking each editor's local Yjs state at ${r.allVerifiedMs} ms, including the read batches of 16. The cold reader and history audit follow separately. Neither timing measures browser paint.

For the 1,000-writer stage, grouping the 3,000 new revision rows by their PostgreSQL transaction identifier (xmin) showed 3,000 transactions before and 104 after. The largest group contained 32 edits.

## A paced reader check

The [paced sample](paced.json) schedules 20 HTTP writers at one edit per second each, staggered 50 ms apart for 30 seconds. Each writer fetches the latest changes after each save. One additional viewer watches a WebSocket and reads the changes over HTTP. Its timer ends when the marker appears in its local Yjs text. The check verifies all 600 markers and identical final text across the 20 writers and reader.

- Scheduling lag p95 was ${paced.lagMs.p95} ms.
- POST to acknowledgement p95 was ${paced.ackMs.p95} ms.
- POST to the observer seeing the text p95 was ${paced.peerMs.p95} ms.

This sample uses the stress stack's 300 ms refresh. The ordinary demo uses 40 ms. Continuous typing by thousands of people, rendering, browser debounce and internet latency remain unmeasured.

## Reproduction

Use the [writer setup](../bench/writers.md) with Node ${after.host.node} on the same laptop for comparable runs. The measured host was ${after.host.cpu} with ${after.host.memoryGiB} GiB RAM. Keep the 60-second timeout, fresh documents and separate database. Use the same current driver for both builds, switching only the worker bundle and server jar between runs. The original implementation is the local v1.4.0 snapshot. Unset the preparation flag before measuring. Identities, operation IDs, server assignment and Yjs client IDs are generated at runtime. Marker text and release order are deterministic.

In PowerShell from the project root, choose the trial label for each build. Use a separate output directory or back up historical results before rerunning.

\`\`\`powershell
$env:WRITER_PORT='18801'
$env:WRITER_WARM='1'
$env:WRITERS='10,100,500,1000'
$env:WRITER_ROUNDS='3'
$env:WRITER_TRIAL='after'  # use 'before' with the original build
node --max-old-space-size=2800 --env-file=.env web/writers.mjs
$env:WRITERS='3000'
$env:WRITER_ROUNDS='1'
$env:WRITER_TRIAL='batched'
node --max-old-space-size=2800 --env-file=.env web/writers.mjs
node --env-file=.env web/paced.mjs
node bench/save-latency.mjs
\`\`\`
`
await writeFile('evidence/Save-latency.md',output)
console.log(table.join('\n'))
await writeFile('evidence/Save-latency.html',`<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Relay · Save latency</title>
<style>
*{box-sizing:border-box}body{max-width:980px;margin:auto;padding:4vw;background:#faf9f4;color:#252a26;font:16px/1.5 system-ui,sans-serif;font-variant-numeric:tabular-nums}
header,nav,.legend{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}
header{border-bottom:1px solid #c5c6bf;padding-bottom:15px;text-transform:uppercase;letter-spacing:1.6px;font-size:12px;font-weight:700}
h1{font:normal clamp(38px,6vw,66px)/1.07 Georgia;letter-spacing:-.04em;margin:28px 0 15px}
p{max-width:76ch}section{border:1px solid #dbdbd3;border-radius:16px;background:white;padding:clamp(12px,3vw,30px);margin:24px 0}
button{font:inherit;border:0;border-radius:7px;background:#eeefe9;padding:5px 12px;color:inherit;cursor:pointer}
button[aria-pressed=true]{background:#164f42;color:white}
.legend{font-size:14px;justify-content:start;margin:15px 0 6px}
.row{display:grid;grid-template-columns:63px 1fr 85px;align-items:center;gap:14px;padding:13px 0;border-top:1px solid #ecece7}
.line{display:flex;align-items:center;gap:8px;font-size:14px}
i{display:inline-block;height:11px;width:14px;min-width:2px;border-radius:2px;background:#bd582c}
.new{background:#18735c}strong{color:#17624f;text-align:right}small,footer{font-size:14px;color:#525c54}
.stats{display:flex;flex-wrap:wrap;gap:25px}.stats b{font:normal 32px Georgia;display:block}
@media(max-width:520px){.row{grid-template-columns:44px 1fr 52px;gap:7px;font-size:13px}.line{font-size:12px}.stats{gap:15px}.stats b{font-size:26px}}
</style>
<header><span>Relay / Engineering</span><span>Local benchmark</span></header>
<h1>How long does a save take?</h1>
<p>Every writer edits the same paragraph at once. The original server commits one edit at a time. The new server groups up to 32 waiting edits while keeping a separate revision and receipt for each writer.</p>
<section><nav><b>Save acknowledgements</b><div id="options"><button>p50</button> <button>p95</button> <button>p99</button></div></nav>
<div class="legend"><span><i></i> Original</span><span><i class="new"></i> Batched</span></div>
<div id="chart" aria-live="polite"></div>
<small>Writers on the left. Each pair uses its own scale. The right column shows the percentage change in waiting time. The clock stops when a writer receives the committed revision.</small>
</section>
<section><b>Steady traffic · 20 writers over 30 seconds</b>
<p>One reader checks for live notifications and fetches changes. All 600 edits reached the reader and every writer.</p>
<div id="stats" class="stats" aria-live="polite"></div></section>
<footer>Three bursts per level through 1,000 writers. At 3,000, the chart compares one successful isolated burst per build. Two previous v1.4 attempts failed. A batched attempt with both stacks active also failed, with 1,448 acknowledgements. Load varied on this laptop. Timings exclude rendering and internet latency. The paced sample uses one live reader and a 300 ms refresh setting.</footer>
<script>
const plots=${JSON.stringify(plots)},paced=${JSON.stringify({ack:paced.ackMs,peer:paced.peerMs})}
const buttons=document.querySelectorAll('button')
const fmt=v=>v<1000?Math.round(v)+' ms':(v/1000).toFixed(2)+' s'
function render(q){
  for(const button of buttons)button.setAttribute('aria-pressed',String(button.textContent===q))
  document.querySelector('#chart').innerHTML=plots.map(row=>{
    const x=row.before[q],y=row.after[q],max=Math.max(x,y)
    const bar=(n,style)=>'<div class="line"><i class="'+style+'" style="width:calc((100% - 65px) * '+(n/max)+')"></i>'+fmt(n)+'</div>'
    const change=100*(y/x-1)
    return '<div class="row"><b>'+row.n.toLocaleString('en')+'</b><div>'+bar(x,'')+bar(y,'new')+'</div><strong>'+(change>0?'+':'')+change.toFixed(1)+'%</strong></div>'
  }).join('')
  document.querySelector('#stats').innerHTML='<div><b>'+fmt(paced.ack[q])+'</b>Writer acknowledgement · '+q+'</div><div><b>'+fmt(paced.peer[q])+'</b>Reader sees edit · '+q+'</div>'
}
for(const button of buttons)button.onclick=()=>render(button.textContent)
render('p95')
</script></html>`)
