import {execFileSync} from 'node:child_process'
import {resolve} from 'node:path'
import {writeFileSync} from 'node:fs'

if (!process.env.RELAY_OWNER_PASSWORD) throw Error('Run node --env-file=.env bench/http.mjs')
const output=execFileSync('docker',[
  'run','--rm','--network','relay-v1_default','-e','RELAY_K6_PROXY=compose',
  '-e','RELAY_OWNER_PASSWORD','-v',resolve('bench/http.js')+':/bench.js:ro',
  'grafana/k6:1.2.3','run','--quiet','--no-usage-report','--no-color','/bench.js'
],{encoding:'utf8',timeout:85000,windowsHide:true})
writeFileSync('evidence/k6.txt',output)
console.log(output)
