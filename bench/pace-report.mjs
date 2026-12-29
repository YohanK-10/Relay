import {readFile,writeFile} from 'node:fs/promises'
import assert from 'node:assert/strict'
import {summarize} from './pace-summary.mjs'
import {percentiles} from '../web/load-protocol.mjs'

const read=async file=>JSON.parse(await readFile('evidence/'+file,'utf8'))
const {reports}=await read('paced-resources.json')
const groups=[]
const detail=[]
const rows=[]
for (const refresh of [40,300]) {
  for (const writers of [50,100]) {
    const runs=[],trials=[]
    for (const num of [1,2,3]) {
      const trial=(refresh===40?'demo-':'')+'r'+num
      const file='paced-'+writers+'-'+trial+'.json'
      const run=await read(file)
      assert.equal(run.trial,trial)
      assert.equal(run.writers,writers)
      assert(run.workload.includes(' '+refresh+' ms'))
      const resources=reports.find(r=>r.path==='evidence/'+file)
      assert(resources && resources.startedAt===run.startedAt)
      const valid=resources.samples.filter(s=>s.targets===2)
      assert(valid.length,'Missing samples for '+file)
      const heap=Math.round(Math.max(...valid.map(s=>s.heapMiB)))
      const cpu=Math.max(...valid.map(s=>s.processCpuSum))
      const stat=summarize([run])
      const bins=Array.from({length:6},(_,n)=>{
        const block=run.samples.slice(n*5*writers,(n+1)*5*writers)
        return ['ackMs','peerMs','scheduledPeerMs'].map(k=>percentiles(block.map(s=>s[k])).p95)
      })
      detail.push('| '+[refresh,writers,'['+num+']('+file+')',run.writersOnA+'/'+(writers-run.writersOnA),run.observer,
        run.elapsedMs,stat.lag.p95,stat.ack.p95,stat.peer.p95,stat.scheduled.p95,heap,cpu,stat.pass?'Pass':'Miss'].join(' | ')+' |')
      trials.push({num,bins,pass:stat.pass,ack:stat.ack.p95,peer:stat.peer.p95,scheduled:stat.scheduled.p95})
      runs.push(run)
    }
    const stat=summarize(runs)
    rows.push('| '+[refresh,writers,stat.edits,stat.ack.p95,stat.peer.p50,stat.peer.p95,stat.peer.p99,stat.scheduled.p95,
      stat.overOrEqual500,trials.filter(t=>t.pass).length+'/3'].join(' | ')+' |')
    groups.push({refresh,writers,trials,stat,host:runs[0].host})
  }
}
const host=groups[0].host
const md=`# Relay · Sustained writes and peer visibility

Three 30-second trials per configuration. Each HTTP writer submits one edit per second on a fixed staggered schedule. The reader watches a WebSocket on one replica, fetches changes over HTTP and merges them into a local Yjs document. All 27,000 measured edits passed the final content checks. This is a local protocol test. It excludes browser debounce, rendering and external network latency.

## Results in milliseconds

The goal is p95 below 500 ms from POST start to the reader seeing the edit. The scheduling check requires p95 below 500 ms from the intended start as well. A trial must satisfy both. Every trial must pass to call a configuration consistent. The pooled columns combine raw edit samples, so a good pooled p95 can coexist with a missed trial.

| Refresh | Writers | Edits | Save p95 | Peer p50 | Peer p95 | Peer p99 | Scheduled to peer p95 | Peer ≥500 ms | Trials passed |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
${rows.join('\n')}

## Individual trials and raw measurements

Each trial number links to its samples. The 40 ms refresh is the ordinary demo setting. The 300 ms interval reduces frequent broadcasts during very large bursts. Each series starts after the application servers start. Run order was 50, 100, 100, 50, 50, 100. No warm-up edits were discarded. The 300 ms series ran first. JIT compilation, driver scheduling, machine load and document growth can affect the measurements. The experiment cannot isolate their individual contributions.

| Refresh | Writers | Trial | Writers A/B | Reader | Elapsed | Start lag p95 | Save p95 | Peer p95 | Scheduled p95 | Heap MiB | CPU sum | Goal |
|---:|---:|---:|---:|---|---:|---:|---:|---:|---:|---:|---:|---|
${detail.join('\n')}

[Prometheus samples](paced-resources.json) use five-second steps. The heap and CPU columns show maxima of the two Java processes' combined heap and combined process CPU ratios for samples with both replicas up. These exclude the worker, database, proxy and driver. Hardware was ${host.cpu}, ${host.memoryGiB} GiB RAM and Node ${host.node}.

## Correctness and scope

The [driver](../web/paced.mjs) allocates separate signed-in writer accounts, sessions and Yjs documents. Each writer updates the same paragraph, waits for its own receipt and reads back the new changes before its next scheduled edit. If the driver is late, start lag records the delay. Marker numbers and schedules are deterministic. Account IDs, operation IDs, Yjs IDs and replica routing can vary.

Every trial requires all contiguous revision receipts, every expected marker exactly once and identical text and version on the live reader, all writers and a fresh viewer. There is one live observer, so this measures that reader's experience. Writers use HTTP for their own reads. It does not measure every pair of peers, a browser session per user or an extended soak test.

See the [reproduction commands](../bench/writers.md) and [interactive chart](Paced.html).
`
await writeFile('evidence/Paced.md',md)
console.log(rows.join('\n'))
const template=await readFile('bench/pace-template.html','utf8')
await writeFile('evidence/Paced.html',template.replace('/*DATA*/[]',JSON.stringify(groups)))
