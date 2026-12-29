// A fixed schedule, independent writer sessions, and a live read-only peer.
// Record scheduling lag separately so overload cannot masquerade as low latency.
import {randomUUID} from 'node:crypto'
import os from 'node:os'
import {writeFile} from 'node:fs/promises'
import {setTimeout as wait} from 'node:timers/promises'
import assert from 'node:assert/strict'
import WebSocket from 'ws'
import {agent,login,origin,prepare} from './writers-client.mjs'
import {exact,marker,replica,seed} from './writers-protocol.mjs'
import {percentiles} from './load-protocol.mjs'

const count=Number(process.argv[2]??20), trial=process.argv[3]
const refresh=Number(process.env.PACED_REFRESH_MS??300)
assert([40,300].includes(refresh),'Set PACED_REFRESH_MS to the running stack interval')
assert([20,50,100].includes(count),'Choose 20, 50 or 100 writers')
assert(trial===undefined || /^[a-z0-9-]{1,32}$/.test(trial),'Invalid trial label')
const rounds=30, spacing=1000/count, total=count*rounds
const output='evidence/paced'+(count===20 && !trial?'':'-'+count+(trial?'-'+trial:''))+'.json'
const docs=[], times=new Map(), samples=[]
let socket, failure
let startedAt
const ms=x=>Math.round(x*100)/100
try {
  assert.equal(origin,'http://127.0.0.1:18801')
  const {clients,owner,viewer}=await prepare(count)
  const initial=await owner.send('documents',seed('Riverside · paced updates'))
  const path='documents/'+initial.id
  const observer=await login(viewer)
  const copy=replica(await observer.send(path))
  docs.push(copy)
  const writers=await Promise.all(clients.map(async client=>replica(await client.send(path))))
  docs.push(...writers)
  const {ticket}=await observer.send(path+'/live-ticket')
  socket=new WebSocket(origin.replace('http:','ws:')+'/live',['relay.v1','ticket.'+ticket],{
    origin,headers:{Cookie:observer.cookie()},perMessageDeflate:false,handshakeTimeout:15000
  })
  let latest=0, reading=false
  async function catchUp() {
    if(reading || failure) return
    reading=true
    try {
      while(copy.version()<latest) {
        const previous=copy.version()
        copy.apply(await observer.send(path+'/updates?after='+previous))
        assert(copy.version()>previous)
        const text=copy.text()
        const at=performance.now()
        for(let i=1;i<text.length;i+=4) {
          const word=text.slice(i,i+4)
          if(!times.has(word)) times.set(word,at)
        }
      }
    } catch(e) {failure=e}
    finally {reading=false}
  }
  socket.on('message',data=>{
    const frame=JSON.parse(data)
    if(frame.type!=='state') return
    latest=Math.max(latest,frame.version)
    void catchUp()
  })
  socket.on('error',e=>{failure=e})
  socket.on('close',()=>{failure??=Error('Observer disconnected')})
  async function until(condition) {
    const end=performance.now()+15000
    while(!condition()) {
      if(failure) throw failure
      if(performance.now()>end) throw Error('Observer timed out')
      await wait(10)
    }
    if(failure) throw failure
  }
  await until(()=>latest===1)
  startedAt=new Date().toISOString()
  const start=performance.now()+100
  await Promise.all(clients.map(async(client,i)=>{
    const doc=writers[i]
    for(let n=i;n<total;n+=count) {
      const due=start+n*spacing
      await wait(Math.max(0,due-performance.now()))
      if(failure) throw failure
      const word=marker(0,n)
      const {update}=doc.append(word)
      const sent=performance.now()
      const receipt=await client.send(path+'/updates',{operationId:randomUUID(),update})
      samples.push({n,version:receipt.version,offsetMs:ms(sent-start),ackMs:ms(performance.now()-sent),lagMs:ms(Math.max(0,sent-due))})
      doc.apply(await client.send(path+'/updates?after='+doc.version()))
      assert(doc.version()>=receipt.version)
    }
  }))
  await until(()=>copy.version()===total+1 && !reading)
  const elapsedMs=ms(performance.now()-start)
  exact(copy.text(),total,1)
  assert.deepEqual(samples.map(s=>s.version).sort((a,b)=>a-b),Array.from({length:total},(_,i)=>i+2))
  for(const sample of samples) {
    sample.peerMs=ms(times.get(marker(0,sample.n))-start-sample.offsetMs)
    sample.scheduledPeerMs=ms(times.get(marker(0,sample.n))-start-sample.n*spacing)
    assert(sample.peerMs>=0)
  }
  await Promise.all(writers.map(async(doc,i)=>{
    doc.apply(await clients[i].send(path+'/updates?after='+doc.version()))
    assert.equal(doc.text(),copy.text())
    assert.equal(doc.version(),total+1)
  }))
  const reader=await login(viewer)
  const cold=replica(await reader.send(path))
  docs.push(cold)
  assert.equal(cold.version(),total+1)
  assert.equal(cold.text(),copy.text())
  if(failure) throw failure
  const summary={startedAt,elapsedMs,durationMs:elapsedMs+100,writers:count,edits:total,intervalMs:spacing,
    host:{cpu:os.cpus()[0].model.trim(),memoryGiB:ms(os.totalmem()/2**30),node:process.version},
    observer:observer.node,writersOnA:clients.filter(c=>c.node==='a').length,
    verified:true,finalVersion:cold.version(),trial,
    workload:count+' HTTP writers staggered at one edit per second each, one WebSocket observer, '+refresh+' ms stress refresh',
    timing:'Milliseconds from POST start to receipt or observer HTTP read and Yjs merge. Scheduling lag measured separately.',
    ...Object.fromEntries(['lagMs','ackMs','peerMs','scheduledPeerMs'].map(k=>[k,percentiles(samples.map(s=>s[k]))]))}
  console.log(summary)
  await writeFile(output,JSON.stringify({...summary,samples:samples.sort((a,b)=>a.n-b.n)},null,2)+'\n')
} catch (error) {
  await writeFile(output.replace('.json','-failed.json'),JSON.stringify({
    startedAt,writers:count,trial,expected:total,acknowledged:samples.length,observed:times.size,
    verified:false,error:error.message.slice(0,200),samples
  },null,2)+'\n')
  throw error
} finally {
  socket?.terminate()
  docs.forEach(doc=>doc.close())
  agent.destroy()
}
