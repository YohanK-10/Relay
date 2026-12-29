// Real HTTP, PostgreSQL and Yjs. Use an isolated Compose stack on loopback.
import {chromium} from 'playwright-core'
import {randomUUID} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import assert from 'node:assert/strict'
import * as Y from 'yjs'

const port=process.env.WRITER_PORT || '18800'
assert(['18800','18801'].includes(port))
const baseURL='http://127.0.0.1:'+port
const password=process.env.RELAY_OWNER_PASSWORD
assert(password,'Run node --env-file=.env web/delta-test.mjs')
const run=randomUUID().slice(0,8)
const browser=await chromium.launch({channel:'chrome'})
const doc=new Y.Doc()
const encode=bytes=>'y1:'+Buffer.from(bytes).toString('base64')
const decode=str=>{
  assert.equal(str.slice(0,3),'y1:')
  return Buffer.from(str.slice(3),'base64')
}

async function routed(node) {
  for(let n=0;n<24;n++){
    const ctx=await browser.newContext({baseURL})
    ctx.setDefaultTimeout(20000)
    const response=await ctx.request.get('/api/session')
    assert.equal(response.status(),200)
    assert.equal((await response.json()).demo,false)
    if(response.headers()['x-relay-node']===node) return ctx
    await ctx.close()
  }
  throw Error('Could not route test browser to replica '+node)
}

async function read(ctx,path,status=200) {
  const res=await ctx.request.get('/api/'+path)
  assert.equal(res.status(),status,'GET '+path+' returned '+res.status())
  if(status===200) return res.json()
}
async function prepare(ctx,path,data,status=200,method='POST') {
  const csrf=await read(ctx,'csrf')
  const payload=path==='login' ? {form:data} : {data}
  return async()=>{
    const res=await ctx.request.fetch('/api/'+path,{
      method,...payload,headers:{[csrf.headerName]:csrf.token}
    })
    assert.equal(res.status(),status,method+' '+path+' returned '+res.status())
    if(status===200 || status===201) return res.json()
  }
}
async function write(...args) {return (await prepare(...args))()}
const login=(ctx,username,password)=>write(ctx,'login',{username,password},204)

// Keep a separate Yjs oracle. Compare titles, XML and state vectors rather
// than binary encoding order, which may change at a checkpoint.
const expected=new Map()
const title=()=>doc.getMap('meta').get('title')
const snapshot=()=>({title:title(),content:encode(Y.encodeStateAsUpdate(doc))})
const state=d=>({
  title:d.getMap('meta').get('title'),
  xml:d.getXmlFragment('default').toString(),
  vector:Y.decodeStateVector(Y.encodeStateVector(d))
})
function check(version,row) {
  assert.equal(row.version,version)
  assert.equal(row.title,expected.get(version).title)
  const copy=new Y.Doc()
  try {
    Y.applyUpdate(copy,decode(row.content))
    assert.deepEqual(state(copy),expected.get(version),'Unexpected Yjs state at revision '+version)
  } finally {copy.destroy()}
}
function operation(change) {
  let update
  const capture=bytes=>{update=encode(bytes)}
  doc.on('update',capture)
  try { doc.transact(change) } finally { doc.off('update',capture) }
  assert(update)
  return {operationId:randomUUID(),update}
}

// Compare the stored history to an independent Yjs document in the order
// PostgreSQL actually chose, including checkpoints inside a group of saves.
async function concurrentHistory(owner,editor) {
  const initial=await write(owner,'documents',snapshot(),201)
  const path='documents/'+initial.id, endpoint=path+'/updates'
  const oracle=new Y.Doc()
  Y.applyUpdate(oracle,decode(initial.content))
  const send=[]
  const ops=[]
  const base=Y.encodeStateVector(oracle)
  for(let i=0;i<70;i++) {
    const branch=new Y.Doc()
    Y.applyUpdate(branch,decode(initial.content))
    branch.getMap('meta').set('title','Stage '+i)
    branch.getXmlFragment('default').get(0).get(0).insert(0,'['+i+']')
    const op={operationId:randomUUID(),update:encode(Y.encodeStateAsUpdate(branch,base))}
    ops.push(op)
    branch.destroy()
  }
  // Get the session CSRF values before releasing any writes.
  for (const [i,op] of ops.entries()) send.push(await prepare(i%2?editor:owner,endpoint,op))
  const duplicate=await prepare(owner,endpoint,ops[0])
  const malformed=await prepare(editor,endpoint,{operationId:randomUUID(),update:'y1:%%%%'},400)
  const [results,replay]=await Promise.all([
    Promise.all(send.map((submit,i)=>submit().then(r=>({version:r.version,op:ops[i]})))),
    duplicate(),malformed()
  ])
  assert.equal(replay.version,results[0].version)
  await write(editor,endpoint,ops[0],409)
  results.sort((a,b)=>a.version-b.version)
  for(const [i,{version,op}] of results.entries()) {
    assert.equal(version,i+2)
    Y.applyUpdate(oracle,decode(op.update))
    const row=await read(i%2?owner:editor,path+'/revisions/'+version)
    assert.equal(row.title,oracle.getMap('meta').get('title'))
    const restored=new Y.Doc()
    Y.applyUpdate(restored,decode(row.content))
    assert.deepEqual(state(restored),state(oracle))
    restored.destroy()
  }
  assert.equal((await read(owner,path)).version,71)
  oracle.destroy()
  console.log('PASS 70 concurrent writes, malformed neighbor, exact duplicate, wrong author and every history prefix')
}

async function lostResponse(ctx,id,version) {
  const page=await ctx.newPage()
  const errors=[]
  page.on('pageerror',err=>errors.push(err.name))
  await page.goto('/#'+id)
  const saved=()=>page.waitForSelector('#sync[data-state=saved]')
  await saved()
  await page.waitForSelector('#presence[data-mode=live]')
  const path='documents/'+id
  const marker=' Recovered '+run
  const editor=page.locator('#editor .tiptap')
  const before=await editor.innerText()
  let attempts=0
  const operationIds=new Set()
  const dropped=page.waitForEvent('requestfailed',req=>
    req.method()==='POST' && req.url()===baseURL+'/api/'+path+'/updates')
  await page.route(baseURL+'/api/'+path+'/updates',async route=>{
    if(route.request().method()!=='POST') return route.continue()
    operationIds.add(route.request().postDataJSON().operationId)
    if(attempts++!==0) return route.continue()
    // Let PostgreSQL commit, then hide only the HTTP acknowledgement.
    const result=await route.fetch()
    if(result.status()!==200) errors.push('First incremental save returned '+result.status())
    await route.abort('failed')
  })
  await editor.click()
  await page.keyboard.press('Control+End')
  await page.keyboard.insertText(marker)
  await dropped
  await saved()
  assert.deepEqual(errors,[])
  assert.equal(operationIds.size,1,'A retry must keep its original operation ID')
  assert(!operationIds.has(undefined))
  assert.equal((await read(ctx,path)).version,version+1)
  assert.equal((await read(ctx,path+'/revisions'))[0].version,version+1)
  assert.equal(await page.evaluate(prefix=>Object.keys(localStorage).some(k=>k.startsWith(prefix)),
    'relay-draft:alice:'+id),false)
  await page.reload()
  await saved()
  assert.equal(await editor.innerText(),before+marker)
  assert.equal((await read(ctx,path)).version,version+1)
  console.log('PASS dropped a committed browser POST response, one edit and one new revision after reload')
}

try {
  const [a,b,guest]=await Promise.all([routed('a'),routed('b'),routed('b')])
  await Promise.all([login(a,'alice',password),login(b,'alice',password)])
  const paragraph=new Y.XmlElement('paragraph')
  const body=new Y.XmlText()
  doc.getMap('meta').set('title','River log '+run)
  doc.getXmlFragment('default').push([paragraph])
  paragraph.push([body])
  body.insert(0,'Source')
  const seed=snapshot()
  const initial=await write(a,'documents',seed,201)
  const path='documents/'+initial.id
  const updates=path+'/updates'
  expected.set(1,state(doc))
  check(1,initial)
  await write(b,path,{title:'Accidental downgrade',content:'plain',version:1},400,'PUT')
  check(1,await read(a,path))
  assert.equal((await read(a,path+'/revisions')).length,1)
  const copy=await write(b,'documents',{...seed,title:'Stale metadata'},201)
  assert.equal(copy.title,seed.title)
  assert.equal((await read(a,'documents/'+copy.id+'/revisions/1')).title,seed.title)
  console.log('PASS plain-text replacement rejected and Yjs title preserved across replicas')
  await read(guest,updates+'?after=1',401)
  await read(a,updates+'?after=0',400)

  const first=operation(()=>body.insert(body.length,' · entry 2'))
  expected.set(2,state(doc))
  const second=operation(()=>body.insert(body.length,' · entry 3'))
  expected.set(3,state(doc))
  // The second operation references missing structs. It must not be stored
  // until its predecessor exists. Reusing the rejected ID must work later.
  await write(a,updates,{operationId:randomUUID(),update:'y1:%%%'},400)
  await write(a,updates,second,400)
  check(1,await read(b,path))
  if(process.argv.includes('--interrupt-worker')) {
    const project=port==='18800'?'relay-v1':process.env.LIMITS_PROJECT
    if(port==='18801') assert.match(project??'',/^relay-review-[a-z0-9-]+$/)
    const compose=(...args)=>execFileSync('docker',['compose','-p',project,'-f','compose.yaml',...args],
      {windowsHide:true,timeout:60000})
    try {
      compose('stop','worker')
      await write(a,updates,first,503)
      check(1,await read(b,path))
      assert.equal((await read(b,path+'/revisions')).length,1)
    } finally {
      compose('up','-d','--wait','--wait-timeout','45','worker')
    }
    console.log('PASS worker outage returns 503 and leaves both head and history intact')
  }
  const requests=await Promise.all([prepare(a,updates,first),prepare(b,updates,first)])
  const duplicates=await Promise.all(requests.map(send=>send()))
  assert.deepEqual(duplicates.map(d=>d.version),[2,2])
  check(2,await read(a,path))
  await write(a,updates,{...second,operationId:first.operationId},409)
  assert.equal((await write(b,updates,second)).version,3)
  console.log('PASS incomplete operation rejected without consuming its ID, dual-replica replay and mismatched ID conflict')

  const last=70
  const versions=new Map([[1,seed.content],[2,first.update],[3,second.update]])
  // Both writers insert at the same offset on revision 3. Force the right
  // writer to submit from that stale base after revision 4 has committed.
  const other=new Y.Doc()
  Y.applyUpdate(other,Y.encodeStateAsUpdate(doc))
  const otherText=other.getXmlFragment('default').get(0).get(0)
  const base=Y.encodeStateVector(other)
  otherText.insert(otherText.length,' · east')
  const right={operationId:randomUUID(),update:encode(Y.encodeStateAsUpdate(other,base))}
  const left=operation(()=>body.insert(body.length,' · west'))
  assert.equal((await write(a,updates,left)).version,4)
  expected.set(4,state(doc))
  versions.set(4,left.update)
  assert.equal((await write(b,updates,right)).version,5)
  Y.applyUpdate(doc,decode(right.update))
  Y.applyUpdate(other,decode(left.update))
  assert.deepEqual(state(doc),state(other),'Opposite application order must converge')
  assert.match(body.toString(),/east/)
  assert.match(body.toString(),/west/)
  other.destroy()
  expected.set(5,state(doc))
  versions.set(5,right.update)
  check(5,await read(a,path))
  console.log('PASS concurrent insertions from the same base merge in both application orders')
  for(let v=6;v<=last;v++) {
    const next=operation(()=>{
      if(v%13===0) body.delete(0,1)
      if(v%16===0) doc.getMap('meta').set('title','River log '+run+' · '+v)
      if(v%13!==0) body.insert(body.length,' · entry '+v)
    })
    expected.set(v,state(doc))
    versions.set(v,next.update)
    assert.equal((await write(v%2?a:b,updates,next)).version,v)
  }
  assert.equal((await write(b,updates,first)).version,2)
  check(last,await read(a,path))
  for(let v=1;v<=last;v++) check(v,await read(v%2?b:a,path+'/revisions/'+v))
  for(const gap of [0,1,31,32,63,64,65]) {
    const after=last-gap
    const reply=await read(a,updates+'?after='+after)
    assert.equal(reply.version,last)
    assert.equal(reply.title,title())
    if(gap>64) {
      assert.deepEqual(reply.updates,[])
      check(last,{...reply,content:reply.snapshot})
    } else {
      assert.equal(reply.snapshot??null,null)
      assert.deepEqual(reply.updates,Array.from({length:gap},(_,i)=>versions.get(after+i+1)))
    }
  }
  console.log('PASS 70 reconstructed revisions including deletions, title edits, checkpoint boundaries and bounded catch-up')

  const username='trail_'+run, editorPassword=randomUUID()
  const invitation=await write(a,'invitations',{username,role:'editor'},201)
  await write(guest,'invitations/accept',{token:invitation.token,password:editorPassword},201)
  await login(guest,username,editorPassword)
  await concurrentHistory(a,guest)
  const edit=operation(()=>body.insert(body.length,' · field report'))
  assert.equal((await write(guest,updates,edit)).version,last+1)
  expected.set(last+1,state(doc))
  await write(a,'members/'+username+'/role',{role:'viewer',expectedRole:'editor'})
  await write(guest,updates,edit,403)
  await write(guest,updates,{...edit,operationId:randomUUID()},403)
  check(last+1,await read(guest,path))
  await write(a,'members/'+username+'/remove',{expectedRole:'viewer'},204)
  await read(guest,updates+'?after='+last,404)
  console.log('PASS downgrade blocks new writes and exact retries, removal blocks incremental reads')

  await lostResponse(a,initial.id,last+1)
} finally {
  doc.destroy()
  await browser.close()
}
