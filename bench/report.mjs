import {readFileSync,writeFileSync} from 'node:fs'
import assert from 'node:assert/strict'
import {percentiles} from '../web/load-protocol.mjs'
const data=['single','multi'].map(mode=>{
  const run=JSON.parse(readFileSync('evidence/load-'+mode+'.json'))
  assert.equal(run.mode,mode)
  assert.equal(run.errorCount,0)
  assert.deepEqual(run.stages.map(s=>s.count),[10,100,1000])
  for (const stage of run.stages) {
    assert.equal(stage.connected,stage.count)
    assert.equal(stage.unexpectedClosures,0)
    assert.equal(stage.samples.length,100)
    for (const metric of ['putMs','observerHintMs','peerMs','allHintsMs']) {
      const samples=stage.samples.map(x=>x[metric])
      assert(samples.every(n=>Number.isFinite(n)&&n>=0))
      assert.deepEqual(stage.percentilesMs[metric],percentiles(samples))
    }
  }
  return run
})
assert.equal(data[0].seed,data[1].seed)
for(const [i,s] of data[0].stages.entries()) {
  assert.deepEqual(s.samples.map(x=>x.delayMs),data[1].stages[i].samples.map(x=>x.delayMs))
}
const template=readFileSync('bench/report.html','utf8')
writeFileSync('evidence/Results.html',template.replace('/*RESULTS*/',JSON.stringify(data).replaceAll('<','\\u003c')))
console.log('PASS 600 samples, matched pacing and recomputed percentiles')
