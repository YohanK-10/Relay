import {randomUUID} from 'node:crypto'
import {mkdir, writeFile} from 'node:fs/promises'
import {setTimeout as wait,setImmediate as yieldIO} from 'node:timers/promises'
import os from 'node:os'
import WebSocket from 'ws'
import {batch,login,origin} from './writers-client.mjs'
import {exact,marker,replica,seed,verifyHistory} from './writers-protocol.mjs'
import {percentiles} from './load-protocol.mjs'

const now=()=>performance.now()
const ms=elapsed=>Math.round(elapsed*100)/100
const rounds=Number(process.env.WRITER_ROUNDS || '3')
const requireCheck=(test,reason)=>{if(!test) throw Error(reason)}

function watch(stage) {
  const sockets=[], versions=[]
  let fault,closing=false
  const check=()=>{if(fault) throw fault}
  async function connect(client,path,index) {
    const {ticket}=await client.send(path+'/live-ticket')
    const ws=new WebSocket(origin.replace('http:','ws:')+'/live',['relay.v1','ticket.'+ticket],{
      origin,headers:{Cookie:client.cookie()},handshakeTimeout:15000,perMessageDeflate:false
    })
    sockets.push(ws)
    await new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>failed('Socket did not receive initial state'),20000)
      function failed(reason) {
        clearTimeout(timer)
        if (closing) return
        fault??=Error(reason)
        reject(fault)
      }
      ws.once('error',()=>failed('Socket error'))
      ws.once('close',code=>{
        if(!closing) stage.unexpectedClosures++
        failed('Socket closed with code '+code)
      })
      ws.on('message',data=>{
        stage.websocketBytes+=data.length
        try {
          const frame=JSON.parse(data.toString())
          if(frame.type!=='state') return
          if(!Number.isSafeInteger(frame.version)) return failed('Invalid state')
          versions[index]=Math.max(versions[index]||0,frame.version)
          clearTimeout(timer)
          resolve()
        } catch { failed('Invalid WebSocket frame') }
      })
    })
  }
  async function allSaw(version) {
    const deadline=now()+20000
    while(true) {
      check()
      if(versions.length===stage.count && versions.every(v=>v===version)) return
      if(now()>deadline) throw Error('Timed out waiting for final revision on all sockets')
      await wait(10)
    }
  }
  async function close() {
    closing=true
    await Promise.all(sockets.map(socket=>new Promise(resolve=>{
      if(socket.readyState===WebSocket.CLOSED) return resolve()
      const timer=setTimeout(()=>{socket.terminate();resolve()},3000)
      socket.once('close',()=>{clearTimeout(timer);resolve()})
      socket.close()
    })))
  }
  return {connect,allSaw,close,check}
}

async function history(reader,path,authors,head) {
  const rows=[]
  let before=head+1
  while(rows.length<head) {
    const page=await reader.send(path+'/revisions?before='+before)
    requireCheck(page.length && page.at(-1).version<before,'History cursor stalled')
    rows.push(...page)
    before=page.at(-1).version
  }
  verifyHistory(rows,authors,head)
  return rows.length
}

// Hold every writer at the same base revision. No writer has access to a
// sibling's Y.Doc and none can see the other writers' changes before posting.
async function burst(clients,endpoint,operations,round) {
  let outstanding=0
  const started=now()
  const attempts=clients.map(async(client,index)=>{
    const sentAt=now()
    const response=await client.send(endpoint,operations[index],{
      sent(reused) {
        if(reused) round.reusedConnections++
        round.maxRequestsInFlight=Math.max(round.maxRequestsInFlight,++outstanding)
      },
      headers() {outstanding--}
    })
    const ack=now()
    return {writer:index, node:client.node, version:response.version, startMs:ms(sentAt-started), ackMs:ms(ack-sentAt)}
  })
  const results=await Promise.allSettled(attempts)
  round.waveAckMs=ms(now()-started)
  round.samples=results.filter(item=>item.status==='fulfilled').map(item=>item.value)
  round.postErrors=results.length-round.samples.length
  round.acknowledged=round.samples.length
  round.failureCounts={}
  for (const result of results) if(result.status==='rejected') {
    const reason=result.reason.message.replace(/documents\/[a-f0-9-]+/g,'documents/{id}')
    round.failureCounts[reason]=(round.failureCounts[reason]||0)+1
  }
  round.ackMs=percentiles(round.samples.map(s=>s.ackMs))
  if(round.postErrors) throw results.find(item=>item.status==='rejected').reason
  return started
}

async function stageRun(stage,{clients,owner,viewer}) {
  const started=now(), count=stage.count
  const writers=clients.slice(0,count)
  const monitor=watch(stage)
  const authors=new Map([[1,owner.username]])
  const docs=[]
  let oldest, stale
  stage.writersByNode={a:0,b:0}
  for(const client of writers) stage.writersByNode[client.node]++
  requireCheck(stage.writersByNode.a && stage.writersByNode.b,'Both replicas must receive writes')
  const initial=await owner.send('documents',seed('Concurrent field log · '+count))
  const path='documents/'+initial.id, endpoint=path+'/updates'
  try {
    await batch(writers,24,async(client,index)=>{
      const row=await client.send(path)
      requireCheck(row.content===initial.content && row.version===1,'Writer started on wrong revision')
      docs[index]=replica(row)
      await monitor.connect(client,path,index)
    })
    await monitor.allSaw(1)
    if(process.env.WRITER_WARM==='1') {
      await batch(writers,32,client=>client.warm())
      stage.preconnected=true
    }
    stage.readyMs=ms(now()-started)
    console.log('Ready',count,'independent editors',stage.writersByNode,'in',stage.readyMs,'ms')
    for(let r=0;r<rounds;r++) {
      const base=1+count*r, head=base+count
      const round={base,head,maxRequestsInFlight:0,reusedConnections:0,deltaBytes:0,fullSnapshotBytes:0,snapshotReads:0,deltaReads:0}
      stage.rounds.push(round)
      const operations=[]
      for (let i=0;i<docs.length;i++) {
        const doc=docs[i]
        requireCheck(doc.version()===base,'Writer drifted before the barrier')
        const {update,fullBytes}=doc.append(marker(r,i))
        round.deltaBytes+=update.length
        round.fullSnapshotBytes+=fullBytes
        operations.push({operationId:randomUUID(),update})
        if(i%16===15) await yieldIO()
      }
      monitor.check()
      const sent=await burst(writers,endpoint,operations,round)
      for (const {version,writer} of round.samples) {
        requireCheck(Number.isSafeInteger(version) && version>base && version<=head &&
          !authors.has(version),'Missing, out-of-range or duplicate commit version')
        authors.set(version,writers[writer].username)
        if(version===2) oldest={writer,operation:operations[writer]}
      }
      requireCheck(round.maxRequestsInFlight>1,'No concurrent requests observed')
      await monitor.allSaw(head)
      round.waveNotifiedMs=ms(now()-sent)
      console.log('Acknowledged',round.acknowledged,'of',count,'with',round.maxRequestsInFlight,
        'requests overlapping. All sockets reached revision',head,'in',round.waveNotifiedMs,'ms')
      let expected
      round.writersVerified=0
      const times=await batch(writers,16,async(client,i)=>{
        const state=await client.send(endpoint+'?after='+base)
        requireCheck(state.version===head,'Catch-up returned a different head')
        if(state.snapshot) round.snapshotReads++
        else round.deltaReads++
        if(i===0 && r===0) stale=state
        docs[i].apply(state)
        const value=docs[i].text()
        exact(value,count,r+1)
        expected??=value
        requireCheck(value===expected,'Editors disagree about the final order')
        if (i===0 && (r===1 || rounds===1)) {
          docs[i].apply(stale)
          docs[i].apply(stale)
          requireCheck(docs[i].version()===head && docs[i].text()===expected,'Delayed old response regressed client')
        }
        if (r===rounds-1) {
          docs[i].close()
          docs[i]=null
        }
        round.writersVerified++
        const at=ms(now()-sent)
        // A 3,000-writer wave verifies nine million CRDT records. Return the
        // event loop to incoming WS traffic between independent client reads.
        await yieldIO()
        return at
      })
      round.allVerifiedMs=ms(now()-sent)
      round.barrierToVerifiedMs=percentiles(times)
      if(r===1 || rounds===1) {
        // Retry the oldest request after newer commits have landed.
        const replay=await writers[oldest.writer].send(endpoint,oldest.operation)
        requireCheck(replay.version===2,'Exact retry returned a different version')
        stage.retryVersion=replay.version
      }
      const reader=await login(viewer)
      const latest=await reader.send(path)
      round.committed=latest.version-base
      round.encodedHeadBytes=latest.content.length
      const cold=replica(latest)
      try {
        requireCheck(cold.version()===head && cold.text()===expected,'Fresh viewer content or revision mismatch')
        exact(cold.text(),count,r+1)
      } finally {cold.close()}
      round.freshViewerVerified=true
      if(r===rounds-1) stage.historyVerified=await history(reader,path,authors,head)
      monitor.check()
      console.log(count,'writers, wave',r+1,'peak',round.maxRequestsInFlight,'ack p95',round.ackMs.p95,
        'ms, all verified',round.allVerifiedMs,'ms, revision',head)
    }
    stage.ackMs=percentiles(stage.rounds.flatMap(r=>r.samples.map(s=>s.ackMs)))
    stage.confirmedEdits=stage.ackMs.count
    stage.verified=true
  } catch(error) {
    const last=stage.rounds.at(-1)
    if(last) {
      try {
        const current=await owner.send(path)
        last.committed=current.version-last.base
        last.failedAtRead=count-last.committed
        last.encodedHeadBytes=current.content.length
      } catch { last.committed=null; last.failedAtRead=null }
      console.error('At failure, observed',last.committed,'commits,',last.failedAtRead,'missing,',
        last.acknowledged,'acknowledged;',last.failureCounts)
    }
    throw error
  } finally {
    stage.durationMs=ms(now()-started)
    for (const client of writers) client.release()
    await monitor.close()
    for (const doc of docs) doc?.close()
  }
}

export async function measure(counts,sessions) {
  const trial=process.env.WRITER_TRIAL || ''
  if(trial && !/^[a-z0-9-]{1,40}$/.test(trial)) throw Error('Invalid WRITER_TRIAL label')
  const report={startedAt:new Date().toISOString(),counts,rounds,
    host:{platform:os.platform(),release:os.release(),cpu:os.cpus()[0].model.trim(),
      logicalCPUs:os.cpus().length,memoryGiB:ms(os.totalmem()/2**30),node:process.version},
    workload:'Distinct editor accounts in synchronized bursts on one document per stage. Two replicas behind Caddy. Registration excluded.',
    timing:'Milliseconds. ackMs from client request start to JSON acknowledgement. Barrier to verified includes waiting for every POST and socket plus batched reads and Yjs checks.',
    concurrency:'Maximum overlapping HTTP requests observed between request finish and response headers on the driver.',
    bytes:'Base64 update and equivalent complete local Yjs content, excluding envelopes and headers. WebSocket bytes include initial join and membership changes.',
    errors:[],stages:[]}
  const started=now()
  try {
    for (const count of counts) {
      const stage={count,rounds:[],unexpectedClosures:0,websocketBytes:0,verified:false}
      report.stages.push(stage)
      await stageRun(stage,sessions)
    }
  } catch(error) {
    report.errors.push(error.message)
    process.exitCode=1
    console.error(error.message)
  } finally {
    report.durationMs=ms(now()-started)
    const name='evidence/writers-'+(trial?trial+'-':'')+counts.join('-')+(rounds===1?'-wave':'')+
      (process.env.WRITER_WARM==='1'?'-warm':'')+(report.errors.length?'-failed':'')+'.json'
    await mkdir('evidence',{recursive:true})
    await writeFile(name,JSON.stringify(report,null,2)+'\n')
    console.log('Recorded',name)
  }
}
