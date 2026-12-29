// Sample only the dedicated load stack, inside the recorded test windows.
import {readFile,writeFile} from 'node:fs/promises'
import assert from 'node:assert/strict'
const inputs=process.argv.slice(2)
assert(inputs.length)
const paced=inputs.every(path=>/^evidence\/paced-\d+[-\w]*\.json$/.test(path))
assert(paced || inputs.every(path=>!path.includes('paced-')),'Keep paced and burst evidence separate')
const reports=[]
for(const path of inputs) {
  const {startedAt,durationMs}=JSON.parse(await readFile(path))
  const start=Date.parse(startedAt)/1000,end=start+durationMs/1000
  const samples=[]
  for(const [metric,query] of Object.entries({
    targets:'sum(up{job="relay"})',
    sockets:'sum(relay_live_active{job="relay"})',
    heapMiB:'sum(jvm_memory_used_bytes{job="relay",area="heap"})/1048576',
    processCpuSum:'sum(process_cpu_usage{job="relay"})'
  })) {
    const url=new URL('http://127.0.0.1:19091/api/v1/query_range')
    url.search=new URLSearchParams({query,start,end,step:5})
    const response=await fetch(url,{redirect:'error',signal:AbortSignal.timeout(7000)})
    assert(response.ok)
    const result=(await response.json()).data.result
    assert.equal(result.length,1,metric)
    for(const [i,[at,value]] of result[0].values.entries()) {
      samples[i]??={at:new Date(at*1000).toISOString()}
      samples[i][metric]=Math.round(Number(value)*1000)/1000
    }
  }
  reports.push({path,startedAt,durationMs,samples})
  console.log(path,'samples',samples.length,'peak sampled sockets',Math.max(...samples.map(s=>s.sockets)),
    'peak sampled JVM heap MiB',Math.max(...samples.map(s=>s.heapMiB)))
}
await writeFile(paced?'evidence/paced-resources.json':'evidence/writer-resources.json',JSON.stringify({
  note:'Prometheus, five-second steps, both Java replicas combined. Scrape times may differ by replica. CPU sums two process usage ratios. Excludes worker, database, proxy and driver.',
  reports},null,2)+'\n')
