import test from 'node:test'
import assert from 'node:assert/strict'
import {summarize} from './pace-summary.mjs'
import {percentiles} from '../web/load-protocol.mjs'

function trial(id,peer,lag=0) {
  const samples=Array.from({length:1500},(_,n)=>({n,version:n+2,offsetMs:n*20+lag,lagMs:lag,
    ackMs:9,peerMs:peer,scheduledPeerMs:peer+lag}))
  const result={trial:id,writers:50,edits:1500,writersOnA:24,observer:'b',intervalMs:20,
    finalVersion:1501,verified:true,samples}
  for(const key of ['ackMs','peerMs','scheduledPeerMs','lagMs'])result[key]=percentiles(samples.map(s=>s[key]))
  return result
}
test('exactly 500 fails and a slow trial cannot be hidden behind faster ones',()=>{
  const fast=trial('a',180),slow=trial('b',500)
  const combined=summarize([fast,slow])
  assert.equal(combined.pass,false)
  assert.equal(combined.overOrEqual500,1500)
  assert.equal(summarize([trial('a',499.99)]).pass,true)
})
test('overload fails even when late requests appear fast',()=>{
  const late=trial('a',150,500)
  assert.equal(summarize([late]).pass,false)
  late.samples[0].scheduledPeerMs=150
  assert.throws(()=>summarize([late]),/scheduling delay/)
})
test('rejects a duplicate trial, duplicate receipts, missing samples and false summary',()=>{
  const a=trial('a',400)
  assert.throws(()=>summarize([a,a]),/Duplicate trial/)
  a.samples[2].version=2
  assert.throws(()=>summarize([a]),/Duplicate revision/)
  const b=trial('b',400)
  b.samples.pop()
  assert.throws(()=>summarize([b]))
  const c=trial('c',400)
  c.peerMs.p95=20
  assert.throws(()=>summarize([c]))
})
