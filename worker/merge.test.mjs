import {test} from 'node:test'
import assert from 'node:assert/strict'
import {once} from 'node:events'
import * as Y from 'yjs'
import {createMerger, InputError, MAX_ENCODED, MAX_UPDATES} from './merge.mjs'
import {createWorker} from './http.mjs'

const encode = bytes => 'y1:' + Buffer.from(bytes).toString('base64')
const snapshot = doc => encode(Y.encodeStateAsUpdate(doc))
function copy(content) {
  const doc = new Y.Doc()
  Y.applyUpdate(doc, Buffer.from(content.slice(3), 'base64'))
  return doc
}
function base(title = 'Relay') {
  const doc = new Y.Doc()
  doc.getMap('meta').set('title', title)
  const p = new Y.XmlElement('paragraph')
  doc.getXmlFragment('default').insert(0, [p])
  p.insert(0, [new Y.XmlText()])
  return snapshot(doc)
}
const text = doc => doc.getXmlFragment('default').get(0).get(0)
function append(doc, value) {
  const vector = Y.encodeStateVector(doc)
  text(doc).insert(text(doc).length, value)
  return encode(Y.encodeStateAsUpdate(doc, vector))
}

test('independent edits commute and repeating an edit never duplicates its text', () => {
  const merge = createMerger()
  const initial = base('  Relay   ')
  const first = append(copy(initial), 'first')
  const second = append(copy(initial), 'second')
  const a = merge({snapshot:initial, updates:[first, second, first]})
  const b = merge({snapshot:initial, updates:[second, first]})
  assert.deepEqual(a, b)
  assert.equal(a.title, 'Relay')
  assert.match(text(copy(a.content)).toString(), /^(firstsecond|secondfirst)$/)
  assert.deepEqual(merge({snapshot:a.content, updates:[first]}), a)
})

test('a dependent insert and a delete against missing content are both rejected', () => {
  const initial = base()
  const writer = copy(initial)
  const merge = createMerger()
  const first = append(writer, 'a')
  const second = append(writer, 'b')
  const vector = Y.encodeStateVector(writer)
  text(writer).delete(1,1)
  const deletion = encode(Y.encodeStateAsUpdate(writer, vector))
  for (const updates of [[second], [second, first], [deletion], [first, deletion]]) {
    assert.throws(() => merge({snapshot:initial, updates}), InputError)
  }
  const result = merge({snapshot:initial, updates:[first, second, deletion]})
  assert.equal(text(copy(result.content)).toString(),'a')
})

test('failed merges and out-of-order reads do not change another branch', () => {
  const merge = createMerger(1)
  const initial = base()
  const one = append(copy(initial), 'old')
  const saved = merge({snapshot:initial, updates:[one]})
  const two = append(copy(saved.content), 'branch')
  assert.throws(() => merge({snapshot:saved.content, updates:[two, 'bad']}), InputError)
  assert.deepEqual(merge({snapshot:saved.content, updates:[]}), saved)
  const other = merge({snapshot:initial, updates:[append(copy(initial), 'other')]})
  assert.equal(text(copy(other.content)).toString(),'other')
  assert.deepEqual(merge({snapshot:initial, updates:[one]}), saved)
  assert.equal(text(copy(merge({snapshot:saved.content, updates:[two]}).content)).toString(),'oldbranch')
})

test('strict encoding, complete frame consumption, title and shape checks', () => {
  const initial = base()
  const merge = createMerger()
  const trailing = encode(Buffer.concat([Buffer.from(initial.slice(3),'base64'), Buffer.of(0)]))
  for (const value of [null, 1, 'y1:', 'y1:%%%%', initial + ' ', initial + '=', trailing,
      'y1:AQ==', snapshot(new Y.Doc()), base(41), base('a'.repeat(201)), base('a\0b')]) {
    assert.throws(() => merge({snapshot:value,updates:[]}), {status:400})
  }
  for (const input of [null, {}, {snapshot:initial,updates:'bad'}, {snapshot:initial,updates:[{}]}]) {
    assert.throws(() => merge(input), {status:400})
  }
  assert.equal(merge({snapshot:base(' '),updates:[]}).title,'Untitled')
  assert.equal(merge({snapshot:base('x'.repeat(200)),updates:[]}).title.length,200)
})

test('rejects overlong snapshots, oversized results and excessive update counts', () => {
  const initial = base()
  const merge = createMerger()
  const large = append(copy(initial), 'a'.repeat(40_000))
  const more = append(copy(initial), 'b'.repeat(40_000))
  assert(large.length < MAX_ENCODED && more.length < MAX_ENCODED)
  for (const input of [
    {snapshot:'y1:' + 'A'.repeat(MAX_ENCODED),updates:[]},
    {snapshot:initial,updates:[large,more]},
    {snapshot:initial,updates:Array(MAX_UPDATES+1).fill(large)}
  ]) assert.throws(() => merge(input), {status:413})
  assert.equal(merge({snapshot:initial,updates:Array(MAX_UPDATES).fill(large)}).title,'Relay')
})

test('batch captures the exact checkpoint, per-edit titles and the final head', () => {
  const initial = base()
  const writer = copy(initial)
  const merge = createMerger()
  const updates = []
  for (let i=1;i<=32;i++) {
    const vector = Y.encodeStateVector(writer)
    if (i===6 || i===20) writer.getMap('meta').set('title','Stage '+i)
    text(writer).insert(text(writer).length,'x')
    updates.push(encode(Y.encodeStateAsUpdate(writer,vector)))
  }
  const result = merge({snapshot:initial,updates,checkpointAt:13})
  assert.equal(result.titles.length,32)
  assert.deepEqual(result.titles,updates.map((_,i)=>i<5?'Relay':i<19?'Stage 6':'Stage 20'))
  assert.equal(result.title,'Stage 20')
  assert.equal(text(copy(result.checkpoint)).toString(),'x'.repeat(13))
  assert.equal(copy(result.checkpoint).getMap('meta').get('title'),'Stage 6')
  assert.equal(merge({snapshot:result.checkpoint,updates:updates.slice(13)}).content,result.content)
  for(const checkpointAt of [-1,33,1.5,null]) {
    assert.throws(()=>merge({snapshot:initial,updates,checkpointAt}),InputError)
  }
})

test('deleting large text later cannot hide an oversized intermediate revision', () => {
  const initial=base()
  const writer=copy(initial)
  const first=append(writer,'a'.repeat(40000))
  const next=append(writer,'b'.repeat(40000))
  const vector=Y.encodeStateVector(writer)
  text(writer).delete(0,80000)
  const deletion=encode(Y.encodeStateAsUpdate(writer,vector))
  const merge=createMerger()
  assert.throws(()=>merge({snapshot:initial,updates:[first,next,deletion],checkpointAt:0}),{status:413})
  assert.equal(text(copy(merge({snapshot:initial,updates:[first],checkpointAt:1}).checkpoint)).length,40000)
})

test('a sequential chain of 500 independent writers matches a cold reconstruction', t => {
  const initial = base()
  const merge = createMerger()
  const expected = copy(initial)
  const edits = Array.from({length:500},(_,i)=>append(copy(initial),'['+i+']'))
  let head = initial
  const start = performance.now()
  for (const delta of edits) head = merge({snapshot:head,updates:[delta]}).content
  t.diagnostic('500 merges and encodes in '+Math.round(performance.now()-start)+' ms, excluding HTTP, SQL and edit creation')
  for (const delta of edits.reverse()) Y.applyUpdate(expected,Buffer.from(delta.slice(3),'base64'))
  assert.equal(head,snapshot(expected))
})

test('HTTP API keeps malformed payloads and private error details out of responses', async t => {
  const initial = base()
  const merge = createMerger()
  const server = createWorker(body => {
    if (body.crash) throw Error('private content')
    return merge(body)
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(() => server.close())
  const origin='http://127.0.0.1:'+server.address().port
  const post=body=>fetch(origin+'/merge',{method:'POST',body})
  assert.equal((await fetch(origin+'/health')).status,200)
  assert.equal((await fetch(origin+'/merge')).status,404)
  for (const [body,status] of [['{bad',400],['{}',400],['{"crash":true}',503],
      [JSON.stringify({snapshot:initial,updates:['private content']}),400],
      [JSON.stringify({snapshot:initial,updates:Array(34).fill('y1:AA==')}),413]]) {
    const response=await post(body)
    assert.equal(response.status,status)
    assert(!((await response.text()).includes('private content')))
  }
  const response=await post(JSON.stringify({snapshot:initial,updates:[]}))
  assert.equal(response.status,200)
  assert.deepEqual(await response.json(),{title:'Relay',content:initial})
})
