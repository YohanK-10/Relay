// Run only on the dedicated local Relay Compose stack after failover.mjs.
import {request} from 'playwright-core'
import {execFileSync} from 'node:child_process'
import {writeFile} from 'node:fs/promises'
import assert from 'node:assert/strict'
import {setTimeout as delay} from 'node:timers/promises'

const baseURL='http://127.0.0.1:18800'
const password=process.env.RELAY_OWNER_PASSWORD
assert(password,'Use node --env-file=.env web/restart.mjs')
const compose=(...args)=>execFileSync('docker',['compose','-f','compose.yaml',...args],{windowsHide:true,timeout:220000})
async function read(ctx,path) {
  const res=await ctx.get('/api/'+path)
  assert.equal(res.status(),200)
  return res.json()
}
async function owner(){
  const ctx=await request.newContext({baseURL,timeout:9000})
  const csrf=await read(ctx,'csrf')
  const res=await ctx.post('/api/login',{headers:{[csrf.headerName]:csrf.token},form:{username:'alice',password}})
  assert.equal(res.status(),204)
  return ctx
}
const original=await owner()
const journal=(await read(original,'documents')).find(d=>d.title==='First light at the lake')
assert(journal,'Run the failover scenario first')
const path='documents/'+journal.id
const documented=await read(original,path)
const history=await read(original,path+'/revisions')
assert(documented.version>=6 && history.length>0)
const started=Date.now()
try {
  compose('stop','a','b','redis','db')
  assert.equal(compose('ps','--services','--status','running','a','b','redis','db').toString().trim(),'')
} finally {
  compose('up','-d','--wait','--wait-timeout','170')
}
for(let n=0;n<12;n++){
  const res=await original.get('/api/'+path)
  if(res.status()>=500 && n<11) {await delay(600);continue}
  assert.equal(res.status(),401)
  break
}
assert.equal((await original.get('/api/'+path+'/live-ticket')).status(),401)
const fresh=await owner()
assert.deepEqual(await read(fresh,path),documented)
assert.deepEqual(await read(fresh,path+'/revisions'),history)
for(const entry of history) {
  const snapshot=await read(fresh,path+'/revisions/'+entry.version)
  assert.equal(snapshot.version,entry.version)
  assert.equal(snapshot.title,entry.title)
  if(snapshot.version===documented.version) assert.deepEqual(snapshot,documented)
}
await writeFile('evidence/restart.json',JSON.stringify({started:new Date(started),durationMs:Date.now()-started,
  revision:documented.version,historyEntries:history.length,oldSessionRead:401,oldSessionTicket:401,
  restarted:['a','b','redis','db'],identicalDocument:true,identicalHistoryMetadata:true},null,2)+'\n')
console.log('PASS restarted applications, database and Redis. Old session denied, identical document and history after login.')
await Promise.all([original.dispose(),fresh.dispose()])
