import {createHash} from 'node:crypto'
import {mkdir,readFile,writeFile,mkdtemp,rename} from 'node:fs/promises'
import {dirname,join} from 'node:path'

// Never copy from a working directory recursively. Keep credentials, account
// fixtures and DB state out of the portable runtime, even on a reused runner.
const files=[
  'target/relay-1.4.0.jar','target/worker.mjs','compose.yaml','ops/bootstrap.mjs',
  'ops/Caddyfile','ops/metrics/prometheus.yml','ops/metrics/dashboards/relay.json',
  'ops/metrics/provisioning/dashboards/relay.yml','ops/metrics/provisioning/datasources/prometheus.yml',
  'ops/Runbook.md'
]
await mkdir('.local',{recursive:true})
const staging=await mkdtemp('.local/bundle-')
const hashes=[]
for(const file of files) {
  const data=await readFile(file)
  if(!data.length) throw Error('Empty runtime file '+file)
  const dest=join(staging,file)
  await mkdir(dirname(dest),{recursive:true})
  await writeFile(dest,data,{flag:'wx'})
  hashes.push(createHash('sha256').update(data).digest('hex')+'  '+file)
}
await writeFile(join(staging,'SHA256SUMS'),hashes.join('\n')+'\n')
await rename(staging,'.local/runtime-1.4.0')
console.log('Packaged',files.length,'runtime files in .local/runtime-1.4.0')
