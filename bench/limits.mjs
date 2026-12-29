// Measure how a paused worker, a history flood and many busy notes affect other
// requests. Use only an isolated Compose stack. See bench/limits.md.
import {execFileSync} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {writeFile} from 'node:fs/promises'
import {setTimeout as wait} from 'node:timers/promises'
import assert from 'node:assert/strict'
import {agent,login,prepare} from '../web/writers-client.mjs'
import {replica,seed} from '../web/writers-protocol.mjs'
import {percentiles} from '../web/load-protocol.mjs'

const project=process.env.LIMITS_PROJECT, label=process.argv[2]
assert(/^relay-review-[a-z0-9-]+$/.test(project||''),'Set LIMITS_PROJECT to an isolated relay-review-* stack')
assert(/^[a-z0-9-]{1,30}$/.test(label||''),'Pass a label for the output file')
assert.equal(process.env.WRITER_PORT,'18801')
const docker=(...args)=>execFileSync('docker',args,{encoding:'utf8',windowsHide:true}).trim()
const round=n=>Math.round(n*10)/10
const stats=list=>{const p=percentiles(list);return p&&Object.fromEntries(Object.entries(p).map(([k,v])=>[k,round(v)]))}
async function timed(task) {
  const start=performance.now()
  try { await task(); return {ms:performance.now()-start} }
  catch(error) { return {ms:performance.now()-start,error:/HTTP \d+/.exec(error.message)?.[0]??error.message.replace(/documents\/\S+/,'documents')} }
}
function summary(results) {
  const errors={}
  for(const r of results) if(r.error) errors[r.error]=(errors[r.error]||0)+1
  const ok=results.filter(r=>!r.error)
  return {requests:results.length,ok:ok.length,errors,ms:stats(ok.map(r=>r.ms)),allMs:stats(results.map(r=>r.ms))}
}
const {owner,clients,viewer}=await prepare(520)
const eve=await login(viewer,'a')
const onA=clients.filter(c=>c.node==='a')
const report={startedAt:new Date().toISOString(),label,project,writersOnA:onA.length}

let createRetries=0
async function note(client) {
  let row
  const start=performance.now()
  while(!row) {
    // An overloaded worker also rejects new notes. Count it and keep measuring.
    try { row=await owner.send('documents',seed('Limits '+randomUUID().slice(0,6))) }
    catch(error) { createRetries++; if(performance.now()-start>30000) throw error; await wait(100) }
  }
  return {client,path:'documents/'+row.id,doc:replica(row)}
}
// Like the editor, resend the same operation until it is confirmed.
async function save(n) {
  n.pending??={operationId:randomUUID(),update:n.doc.append(randomUUID().slice(0,3)+' ').update}
  await n.client.send(n.path+'/updates',n.pending)
  n.pending=null
}

// Probe replica A once every 100 ms, whatever the previous probe is doing.
async function probe(duration) {
  const work=[],end=performance.now()+duration
  while(performance.now()<end) {
    work.push(timed(()=>eve.send('session')),timed(()=>eve.send('documents')))
    await wait(100)
  }
  const results=await Promise.all(work)
  return {session:summary(results.filter((_,i)=>i%2===0)),documents:summary(results.filter((_,i)=>i%2===1))}
}
async function paused(notes) {
  const worker=docker('compose','-p',project,'ps','-q','worker')
  docker('pause',worker)
  let saves,reads
  try {
    saves=notes.map(n=>timed(()=>save(n)))
    await wait(300)
    reads=await probe(3000)
  } finally { docker('unpause',worker) }
  return {saves:summary(await Promise.all(saves)),reads}
}
try {
  const scenarios=(process.env.LIMITS_RUN||'notes,burst,history,multi').split(',')
  if(scenarios.includes('notes')) {
    report.pausedManyNotes=await paused(await Promise.all(onA.slice(0,20).map(note)))
    console.log('paused, 20 notes',JSON.stringify(report.pausedManyNotes))
    await wait(5000)
  }
  if(scenarios.includes('burst')) {
    const shared=await owner.send('documents',seed('Limits burst'))
    const group=onA.slice(0,Math.min(230,onA.length)).map(client=>({client,path:'documents/'+shared.id,doc:replica(shared)}))
    report.pausedOneNote={writers:group.length,...await paused(group)}
    console.log('paused, one note',JSON.stringify(report.pausedOneNote))
    await wait(5000)
  }
  if(scenarios.includes('history')) {
    // A large note makes each rebuild cost the worker real time.
    const big=await note(onA[0]), other=await note(onA[1])
    for(let i=0;i<30;i++) await big.client.send(big.path+'/updates',{operationId:randomUUID(),update:big.doc.append('x'.repeat(2000)).update})
    const quiet=[]
    for(let i=0;i<40;i++) quiet.push(await timed(()=>save(other)))
    let running=true
    const flood=Array.from({length:150},async()=>{
      const out=[]
      while(running) { out.push(await timed(()=>eve.send(big.path+'/revisions/31'))); if(out.at(-1).error) await wait(20) }
      return out
    })
    await wait(500)
    const during=[]
    for(let i=0;i<40;i++) during.push(await timed(()=>save(other)))
    running=false
    const reads=(await Promise.all(flood)).flat()
    report.history={quietSaves:summary(quiet),floodedSaves:summary(during),reads:summary(reads)}
    console.log('history flood',JSON.stringify(report.history))
    // Did the flood leave the other replica unable to reach the worker?
    const recovery=performance.now()
    const onB=await Promise.all(clients.filter(c=>c.node==='b').slice(0,8).map(note))
    report.history.newNotes={failures:createRetries,readyMs:round(performance.now()-recovery)}
    console.log('new notes after the flood',JSON.stringify(report.history.newNotes))
    report.history.savesOnBAfterwards=summary((await Promise.all(onB.map(async n=>{
      const out=[];for(let i=0;i<20;i++) out.push(await timed(()=>save(n)));return out}))).flat())
    console.log('replica B after the flood',JSON.stringify(report.history.savesOnBAfterwards))
    await wait(6000)
  }
  if(scenarios.includes('multi')) {
    // Healthy worker, one closed-loop writer per note across both replicas.
    report.multi=[]
    for(const count of [8,40,80]) {
      const notes=await Promise.all(clients.slice(0,count).map(note))
      const end=performance.now()+8000, results=[]
      await Promise.all(notes.map(async n=>{while(performance.now()<end) results.push(await timed(()=>save(n)))}))
      const s=summary(results)
      report.multi.push({notes:count,savesPerSecond:round(s.ok/8),...s})
      console.log('notes',count,JSON.stringify(report.multi.at(-1)))
    }
  }
  if(scenarios.includes('single')) {
    // A fixed number of edits keeps the note the same size for every build.
    report.single=[]
    for(let run=0;run<4;run++) {
      const row=await owner.send('documents',seed('Limits single'))
      const group=clients.slice(0,100).map(client=>({client,path:'documents/'+row.id,doc:replica(row)}))
      const start=performance.now(), results=[]
      await Promise.all(group.map(async n=>{for(let i=0;i<20;i++) results.push(await timed(()=>save(n)))}))
      const s=summary(results)
      report.single.push({savesPerSecond:round(s.ok/(performance.now()-start)*1000),...s})
      console.log('one note, 100 writers',JSON.stringify(report.single.at(-1)))
    }
  }
  await writeFile('evidence/limits-'+label+'.json',JSON.stringify(report,null,2)+'\n')
} finally { agent.destroy() }
