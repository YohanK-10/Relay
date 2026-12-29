// Run only on a disposable writers stack. Measure a second document while the
// first is busy, and independently verify both histories from a cold reader.
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {writeFile} from 'node:fs/promises'
import {agent, login, origin, prepare} from '../web/writers-client.mjs'
import {seed, marker, replica, exact} from '../web/writers-protocol.mjs'
import {percentiles} from '../web/load-protocol.mjs'

const label = process.argv[2]
assert.equal(origin, 'http://127.0.0.1:18801')
assert.match(label ?? '', /^[a-z0-9-]{1,32}$/)
const writers = 100, rounds = 20
const ms = n => Math.round(n * 100) / 100

async function exercise(row, clients, repetitions) {
  const path = 'documents/' + row.id
  const receipts = new Set(), elapsed = []
  const start = performance.now()
  await Promise.all(clients.map(async (client, i) => {
    const doc = replica(row)
    try {
      for (let r = 0; r < repetitions; r++) {
        // Flatten the index so all 2,000 markers remain exactly four characters.
        const {update} = doc.append(marker(0, r * clients.length + i))
        const before = performance.now()
        const {version} = await client.send(path + '/updates', {operationId:randomUUID(), update})
        elapsed.push(ms(performance.now() - before))
        assert(!receipts.has(version), 'Duplicate receipt')
        receipts.add(version)
      }
    } finally { doc.close() }
  }))
  const end = performance.now()
  const expected = clients.length * repetitions
  for (let v = 2; v <= expected + 1; v++) assert(receipts.has(v), 'Missing receipt ' + v)
  return {start, end, writers:clients.length, rounds:repetitions, durationMs:ms(end-start),
    receipts:receipts.size, latencyMs:percentiles(elapsed)}
}

try {
  const {owner, clients, viewer} = await prepare(writers + 1)
  const quiet = [clients.pop()]
  const create = title => owner.send('documents', seed(title))
  const control = await create('Control')
  const busy = await create('Busy')
  const other = await create('Independent')
  const baseline = await exercise(control, quiet, 40)
  // Exercise an independent save stream for the same number of requests.
  const [a,b] = await Promise.all([exercise(busy, clients, rounds), exercise(other, quiet, 40)])
  assert(b.start < a.end && b.end > a.start)
  const reader = await login(viewer)
  for (const [row,run] of [[control,baseline],[busy,a],[other,b]]) {
    const cold = replica(await reader.send('documents/' + row.id))
    try {
      assert.equal(cold.version(), run.receipts + 1)
      exact(cold.text(), run.receipts, 1)
    } finally { cold.close() }
  }
  const report = {label, baseline, busy:a, independent:b,
    independentFinishedDuringLoad:b.end <= a.end, coldReadsVerified:3}
  await writeFile('evidence/isolation-' + label + '.json',JSON.stringify(report,null,2)+'\n')
  console.log(JSON.stringify(report))
} finally { agent.destroy() }
