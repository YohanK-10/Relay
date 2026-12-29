import {execFile} from 'node:child_process'
import {mkdir, writeFile} from 'node:fs/promises'
import os from 'node:os'
import {setTimeout as wait} from 'node:timers/promises'
import {promisify} from 'node:util'
import WebSocket from 'ws'
import {delivery, notebook, percentiles, seededDelays} from './load-protocol.mjs'

// Local, closed-loop load only. See bench/README.md for scope and commands.
const mode = process.env.LOAD_MODE ?? 'multi'
const base = new URL(process.env.BASE_URL ?? 'http://127.0.0.1:18800/')
if (!['single','multi'].includes(mode)) throw Error('LOAD_MODE must be single or multi')
if (base.protocol !== 'http:' || !['localhost','127.0.0.1','[::1]'].includes(base.hostname) ||
    base.username || base.password) throw Error('Only a local HTTP proxy is supported')
const password = process.env.RELAY_OWNER_PASSWORD
if (!password) throw Error('Provide RELAY_OWNER_PASSWORD in the environment')
const counts = (process.env.LOAD_COUNTS ?? '10,100,1000').split(',').map(Number)
if (!counts.length || counts.length > 3 || counts.some(n => ![10,100,1000].includes(n))) {
  throw Error('Use 10, 100 or 1000 sockets per stage')
}
const sampleCount = Number(process.env.LOAD_SAMPLES ?? 100)
if (!Number.isInteger(sampleCount) || sampleCount < 1 || sampleCount > 100) throw Error('Use 1–100 samples')
const seed = 20261227, warmups = 3, batch = 24
const pauses = seededDelays(seed, warmups + sampleCount)
const now = () => performance.now()
const ms = n => Math.round(n * 100) / 100
const started = now()
const report = {
  mode, startedAt:new Date().toISOString(), counts, batch, seed, warmups, sampleCount,
  environment:{os:os.platform(), release:os.release(), arch:os.arch(), node:process.version,
    cpu:os.cpus()[0].model, logicalCpus:os.cpus().length, ramGiB:ms(os.totalmem()/2**30)},
  workload:'One document per stage. Two sessions for one owner. One writer, one observer and additional sockets sharing those sessions. One outstanding edit at a time.',
  metric:'Monotonic milliseconds from start of PUT to observer WebSocket hint plus authenticated GET and Yjs verification. CSRF fetch and client debounce excluded. All-socket timing ends at the last matching hint.',
  resourceScope:'Point samples from docker stats for application containers, including non-heap memory. CPU can exceed 100% on multiple cores.',
  quantiles:'Nearest rank, measured successful edits only. Small local samples, not a capacity guarantee.',
  stages:[], errors:[]
}

class Client {
  cookies = new Map()
  cookie() { return [...this.cookies].map(([key,value]) => key + '=' + value).join('; ') }
  async request(path, method = 'GET', body, csrf) {
    const headers = {Cookie:this.cookie()}
    if (csrf) {
      headers[csrf.headerName] = csrf.token
      if (!(body instanceof URLSearchParams)) {
        headers['Content-Type'] = 'application/json'
        body = JSON.stringify(body)
      }
    }
    const result = await fetch(new URL('/api/' + path, base), {
      method, body, headers, signal:AbortSignal.timeout(12000), redirect:'error'
    })
    for (const entry of result.headers.getSetCookie()) {
      const pair = entry.split(';',1)[0], separator = pair.indexOf('=')
      this.cookies.set(pair.slice(0,separator), pair.slice(separator+1))
    }
    // Do not include raw bodies, cookies or headers in diagnostics.
    if (!result.ok) {
      await result.body?.cancel()
      throw Error(method + ' ' + path + ' returned HTTP ' + result.status)
    }
    if (path === 'session') this.node = result.headers.get('x-relay-node')
    return result.status === 204 ? null : result.json()
  }
}

async function login(target) {
  for (let attempt=0; attempt<24; attempt++) {
    const client = new Client()
    const info = await client.request('session')
    if (info.demo) throw Error('Use account mode with the cluster proxy')
    if (client.node !== target) continue
    await client.request('login','POST',new URLSearchParams({username:'alice', password}),
      await client.request('csrf'))
    const signedIn = await client.request('session')
    if (signedIn.username !== 'alice' || client.node !== target) throw Error('Session routing changed')
    return client
  }
  throw Error('Could not establish session on replica ' + target)
}

const exec = promisify(execFile)
const docker = async args => (await exec('docker',args,{timeout:8500,windowsHide:true})).stdout.trim()
async function resources() {
  const atMs = ms(now()-started)
  try {
    const nodes = mode === 'multi' ? ['a','b'] : ['a']
    const ids = await Promise.all(nodes.map(node => docker(['compose','ps','-q',node])))
    if (ids.some(id => !/^[a-f0-9]{12,64}$/.test(id))) throw Error()
    const raw = await docker(['stats','--no-stream','--format','{{json .}}',...ids])
    const stats = raw.split(/\r?\n/).map(line => JSON.parse(line))
    return {atMs, containers:nodes.map((node,i) => {
      const row = stats.find(r => ids[i].startsWith(r.ID))
      return {node, cpuPercent:Number.parseFloat(row.CPUPerc), memoryUsageAndLimit:row.MemUsage}
    })}
  } catch { return {atMs, unavailable:true} }
}

async function run(count, writer, observer) {
  const stageStart = now()
  const stage = {count, writerNode:writer.node, observerNode:observer.node, connected:0,
    warmup:[], samples:[], errors:[], unexpectedClosures:0}
  report.stages.push(stage)
  const sockets = []
  let wave, closing = false, fault, idleFrames = 0, idle = false
  const book = notebook('Relay fan-out · ' + mode + ' · ' + count)
  const initial = await writer.request('documents','POST',book.snapshot(),await writer.request('csrf'))
  const path = 'documents/' + initial.id
  let version = initial.version
  function failed(reason) {
    if (closing) return
    fault ??= Error(reason)
    wave?.fail(fault)
  }
  async function connect(index) {
    const client = index % 2 ? writer : observer
    const {ticket} = await client.request(path + '/live-ticket')
    const socket = new WebSocket('ws://' + base.host + '/live', ['relay.v1','ticket.' + ticket], {
      headers:{Cookie:client.cookie()}, origin:base.origin, handshakeTimeout:8000, perMessageDeflate:false
    })
    sockets.push(socket)
    await new Promise((resolve,reject) => {
      const timer = setTimeout(() => reject(Error('Initial state timed out')),12000)
      let joined = false
      function stop(reason) {
        clearTimeout(timer)
        failed(reason)
        reject(Error(reason))
      }
      socket.on('error', () => stop('Socket transport error'))
      socket.on('close', code => {
        if (!closing) stage.unexpectedClosures++
        stop('Socket closed with code ' + code)
      })
      socket.on('message', data => {
        try {
          const frame = JSON.parse(data.toString())
          if (frame.type !== 'state' || !Number.isSafeInteger(frame.version)) return stop('Bad live frame')
          if (!joined) {
            if (frame.version !== version) return stop('Invalid initial revision')
            joined = true
            clearTimeout(timer)
            stage.connected++
            resolve()
          }
          if (idle) idleFrames++
          wave?.state(index,frame.version,now())
        } catch { stop('Invalid live message') }
      })
    })
  }
  async function edit(i) {
    const update = {...book.append(i),version}
    const csrf = await writer.request('csrf')
    const expected = version + 1
    let observerAt, end, read, acknowledged
    wave = delivery(expected,count, time => {
      observerAt = time
      read = observer.request(path).then(row => {
        book.verify(row,expected)
        end = now()
      }).catch(e => { failed(e.message) })
    })
    const timer = setTimeout(() => wave.fail(Error('Timed out waiting for all revision hints')),12000)
    try {
      const start = now()
      const [last] = await Promise.all([wave.all,writer.request(path,'PUT',update,csrf).then(row => {
        acknowledged = now()
        if (row.version !== expected) throw Error('Writer revision mismatch')
      })])
      await read
      if (fault) throw fault
      version = expected
      return {version, delayMs:pauses[i], contentBytes:update.content.length, putMs:ms(acknowledged-start),
        observerHintMs:ms(observerAt-start), peerMs:ms(end-start), allHintsMs:ms(last-start)}
    } finally { clearTimeout(timer); wave = null }
  }
  try {
    for (let start=0; start<count; start+=batch) {
      const pending = Array.from({length:Math.min(batch,count-start)},(_,i) => connect(start+i))
      const results = await Promise.allSettled(pending)
      const rejected = results.find(item => item.status === 'rejected')
      if (rejected) throw rejected.reason
      if (fault) throw fault
    }
    stage.rampMs = ms(now()-stageStart)
    const idleStart = now()
    idle = true
    const [stats] = await Promise.all([resources(),wait(3000)])
    idle = false
    stage.idle = {durationMs:ms(now()-idleStart), stateFrames:idleFrames, resources:stats}
    console.log(mode, count, 'joined in', stage.rampMs, 'ms')
    for (let i=0; i<warmups; i++) {
      if (fault) throw fault
      await wait(pauses[i])
      stage.warmup.push(await edit(i))
    }
    const activeStart = now()
    const activeStats = resources()
    for (let i=warmups; i<warmups+sampleCount; i++) {
      if (fault) throw fault
      await wait(pauses[i])
      stage.samples.push(await edit(i))
    }
    stage.active = {durationMs:ms(now()-activeStart), resources:await activeStats}
    if (fault) throw fault
  } catch (e) {
    stage.errors.push(e.message)
  } finally {
    closing = true
    stage.durationMs = ms(now()-stageStart)
    stage.percentilesMs = Object.fromEntries(['peerMs','putMs','observerHintMs','allHintsMs'].map(
      key => [key,percentiles(stage.samples.map(s => s[key]))]))
    await Promise.all(sockets.map(socket => new Promise(resolve => {
      if (socket.readyState === WebSocket.CLOSED) return resolve()
      const timer = setTimeout(() => {socket.terminate();resolve()},3000)
      socket.once('close', () => {clearTimeout(timer);resolve()})
      socket.close()
    })))
    console.log(mode, count, 'observer ms', stage.percentilesMs.peerMs, 'errors',stage.errors)
  }
  return stage.errors.length === 0
}

try {
  const writer = await login('a')
  const observer = await login(mode === 'multi' ? 'b' : 'a')
  for (const count of counts) {
    if (!await run(count,writer,observer)) break
  }
} catch (e) {
  report.errors.push(e.message)
  console.error(e.message)
} finally {
  report.durationMs = ms(now()-started)
  report.errorCount = report.errors.length + report.stages.reduce((n,s) => n+s.errors.length,0)
  const full = counts.join(',') === '10,100,1000' && sampleCount === 100
  const label = (full ? '' : '-trial') + (report.errorCount ? '-failed' : '')
  await mkdir('evidence',{recursive:true})
  await writeFile('evidence/load-' + mode + label + '.json',JSON.stringify(report,null,2)+'\n')
  if (report.errorCount) process.exitCode = 1
}
