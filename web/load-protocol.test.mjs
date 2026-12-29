import test from 'node:test'
import assert from 'node:assert/strict'
import {delivery, notebook, percentiles, seededDelays} from './load-protocol.mjs'

test('nearest-rank quantiles include the tail and leave the time series in place', () => {
  const values = Array.from({length:100},(_,i) => 100-i)
  assert.deepEqual(percentiles(values), {count:100,p50:50,p95:95,p99:99,max:100})
  assert.equal(values[0],100)
  assert.equal(percentiles([125]).p99,125)
  assert.equal(percentiles([]),null)
})

test('both topologies receive the same pacing pattern', () => {
  const delays = seededDelays(20261227,100)
  assert.deepEqual(seededDelays(20261227,100),delays)
  assert.notDeepEqual(seededDelays(20261226,100),delays)
  assert(delays.every(n => n >= 20 && n <= 60))
})

test('heartbeat duplicates and reordered older hints cannot complete a wave', async () => {
  const observations = []
  const wave = delivery(7,3,time => observations.push(time))
  wave.state(0,6,13)
  wave.state(1,7,17)
  wave.state(1,7,18)
  wave.state(0,7,35)
  wave.state(2,6,38)
  wave.state(0,7,41)
  wave.state(2,7,45)
  assert.equal(await wave.all,45)
  assert.deepEqual(observations,[35])
})

test('an unrelated revision fails the measurement', async () => {
  const wave = delivery(7,2,() => assert.fail('Unexpected observer read'))
  wave.state(0,8,7)
  await assert.rejects(wave.all,/Unexpected revision/)
})

test('read verification requires actual Yjs convergence as well as a matching revision', () => {
  const book = notebook('Field notes')
  const first = book.append(1)
  const second = book.append(2)
  book.verify({...second,version:3},3)
  assert.throws(() => book.verify({...second,version:2},3),/revision/)
  assert.throws(() => book.verify({...first,version:3},3),/differs/)
})
