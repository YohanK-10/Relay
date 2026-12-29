import {test} from 'node:test'
import assert from 'node:assert/strict'
import * as Y from 'yjs'
import {seed, marker, replica, exact, verifyHistory} from './writers-protocol.mjs'

test('independent edits at one insertion point converge across reordered deltas and a cold snapshot',()=>{
  const initial={...seed('Trial'),version:1}
  const clients=Array.from({length:10},()=>replica(initial))
  const server=new Y.Doc()
  Y.applyUpdate(server,Buffer.from(initial.content.slice(3),'base64'))
  let delayed
  for(let round=0;round<3;round++) {
    const updates=clients.map((client,i)=>client.append(marker(round,i)).update)
    const version=1+clients.length*(round+1)
    for (const change of updates) {
      Y.applyUpdate(server,Buffer.from(change.slice(3),'base64'))
    }
    const snapshot='y1:'+Buffer.from(Y.encodeStateAsUpdate(server)).toString('base64')
    const truth=replica({version,content:snapshot})
    for(let i=0;i<clients.length;i++) {
      const doc=clients[i]
      doc.apply(i%2 ? {version,snapshot} : {version,updates:[...updates].reverse()})
      if(delayed) doc.apply(delayed)
      assert.equal(doc.version(),version)
      exact(doc.text(),clients.length,round+1)
      assert.equal(doc.text(),truth.text())
    }
    delayed={version,updates}
    truth.close()
  }
  server.destroy()
  for(const client of clients) client.close()
})

test('missing ranges are rejected before advancing the local version',()=>{
  const doc=replica({...seed('Trial'),version:1})
  const delta=doc.append(marker(0,0))
  assert.throws(()=>doc.apply({version:3,updates:[delta.update]}),/Incomplete/)
  assert.equal(doc.version(),1)
  doc.close()
})

test('exact word accounting detects duplicates that leave text length unchanged',()=>{
  const count=1000
  const words=Array.from({length:3*count},(_,i)=>marker(Math.floor(i/count),i%count))
  exact('|'+words.join(''),count,3)
  words[1]=words[2]
  assert.throws(()=>exact('|'+words.join(''),count,3),/duplicate/)
  assert.throws(()=>exact('|'+words.slice(1).join(''),count,3),/Missing/)
})

test('all revision numbers and authors must match the independent acknowledgements',()=>{
  const rows=[{version:2,author:'lee'},{version:1,author:'sam'}]
  const expected=new Map([[1,'sam'],[2,'lee']])
  verifyHistory(rows,expected,2)
  assert.throws(()=>verifyHistory(rows.slice(1),expected,2),/Incomplete/)
  assert.throws(()=>verifyHistory([...rows].reverse(),expected,2),/order/)
  assert.throws(()=>verifyHistory([{version:2,author:'sam'},rows[1]],expected,2),/author/)
})
