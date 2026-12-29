import assert from 'node:assert/strict'
import {percentiles} from '../web/load-protocol.mjs'

export function summarize(runs) {
  assert(runs.length>0)
  const {writers,workload,intervalMs,host}=runs[0]
  assert([50,100].includes(writers))
  assert.equal(intervalMs,1000/writers)
  const trials=new Set()
  for (const r of runs) {
    assert.equal(r.writers,writers)
    assert.equal(r.workload,workload)
    assert.equal(r.intervalMs,intervalMs)
    assert.deepEqual(r.host,host)
    assert.equal(r.verified,true)
    assert(!trials.has(r.trial),'Duplicate trial')
    trials.add(r.trial)
    assert.equal(r.edits,writers*30)
    assert.equal(r.finalVersion,r.edits+1)
    assert.equal(r.samples.length,r.edits)
    assert(r.writersOnA>0 && r.writersOnA<writers && ['a','b'].includes(r.observer))
    const versions=new Set()
    for (const [i,s] of r.samples.entries()) {
      assert.equal(s.n,i)
      assert(Number.isInteger(s.version) && s.version>1 && s.version<=r.finalVersion)
      assert(!versions.has(s.version),'Duplicate revision')
      versions.add(s.version)
      assert(s.ackMs>=0 && s.peerMs>=0 && s.lagMs>=0)
      const skew=s.offsetMs-s.n*intervalMs
      assert(Math.abs(Math.max(0,skew)-s.lagMs)<0.02,'Incorrect scheduling lag')
      assert(Math.abs(s.peerMs+skew-s.scheduledPeerMs)<0.02,'Missing scheduling delay')
    }
    for (const key of ['lagMs','ackMs','peerMs','scheduledPeerMs']) {
      assert.deepEqual(percentiles(r.samples.map(s=>s[key])),r[key])
    }
  }
  const all=runs.flatMap(r=>r.samples)
  const stats=key=>percentiles(all.map(s=>s[key]))
  return {writers,trials:runs.length,edits:all.length,
    lag:stats('lagMs'),ack:stats('ackMs'),peer:stats('peerMs'),scheduled:stats('scheduledPeerMs'),
    overOrEqual500:all.filter(s=>s.peerMs>=500).length,
    worstTrial:Math.max(...runs.map(r=>r.peerMs.p95)),
    pass:runs.every(r=>r.peerMs.p95<500 && r.scheduledPeerMs.p95<500)}
}
