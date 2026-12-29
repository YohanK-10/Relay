// Destructive to availability of the local test stack only. Run from relay/ with
// the dedicated Compose project running and no unrelated users on that project.
import {chromium} from 'playwright-core'
import {execFileSync} from 'node:child_process'
import {writeFile} from 'node:fs/promises'
import {randomUUID} from 'node:crypto'
import {setTimeout as delay} from 'node:timers/promises'
import assert from 'node:assert/strict'
import {film} from './cluster-film.mjs'

const origin='http://127.0.0.1:18800'
const alice={username:'alice',password:process.env.RELAY_OWNER_PASSWORD,role:'owner'}
assert(alice.password,'Set RELAY_OWNER_PASSWORD for the local Compose stack')
const run=randomUUID().slice(0,6)
const title='First light at the lake'
const notes=[
  'Alice — Meet on the eastern shore at 05:45.',
  'Sam — The first ferry leaves at 06:20.',
  'Casey — Pack the wide lens and rain covers.',
  'Alice — Record the bells from the boathouse.'
]
const browser=await chromium.launch({channel:'chrome'})
const report={startedAt:new Date().toISOString(),origin,run}
const selector='#editor .tiptap'
const saved=p=>p.waitForSelector('#sync[data-state=saved]')
const live=p=>p.waitForSelector('#presence[data-mode=live]')
const text=p=>p.innerText(selector)
const see=(p,n)=>p.locator(selector).filter({hasText:notes[n]}).waitFor()
const nodeOf=res=>res.headers()['x-relay-node']
const stopped=new Set()
const errors=[]
let hash='', endpoint=''

function compose(...args) {
  return execFileSync('docker',['compose','-f','compose.yaml',...args],{
    timeout:60000,encoding:'utf8',windowsHide:true
  }).trim().split(/\r?\n/)
}
function running(service) {
  return compose('ps','--status','running','--services').includes(service)
}
function stop(service) {
  assert(running(service),service+' is not running')
  stopped.add(service)
  compose('stop','-t','8',service)
  assert(!running(service),service+' still running')
}
function resume(service) {
  compose('start',service)
  assert(running(service),service+' did not start')
  stopped.delete(service)
}

// Use Caddy's normal sticky cookie. Only accept routes observed in real responses.
async function routed(node) {
  for(let i=0;i<24;i++) {
    const ctx=await browser.newContext({baseURL:origin,viewport:{width:1440,height:810}})
    ctx.setDefaultTimeout(25000)
    const res=await ctx.request.get('/api/session',{timeout:5000})
    assert.equal(res.status(),200)
    assert.equal((await res.json()).demo,false,'This test requires accounts-only mode')
    assert(['a','b'].includes(nodeOf(res)),'Missing X-Relay-Node on session response')
    if(nodeOf(res)===node) return ctx
    await ctx.close()
  }
  throw Error('Could not establish a sticky session with replica '+node)
}
async function mutation(ctx,path,data,status,method='POST') {
  const csrf=await ctx.request.get('/api/csrf')
  assert.equal(csrf.status(),200)
  const {headerName,token}=await csrf.json()
  const res=await ctx.request.fetch(path,{method,data,headers:{[headerName]:token}})
  assert.equal(res.status(),status,method+' '+path+' returned '+res.status())
  return res
}
async function enroll(owner,ctx,name,role) {
  const username=name+'_'+run, password=randomUUID()
  const invite=await mutation(owner,'/api/invitations',{username,role},201)
  const {token}=await invite.json()
  const joined=await mutation(ctx,'/api/invitations/accept',{token,password},201)
  assert.deepEqual(await joined.json(),{username,role})
  return {username,password,role}
}
async function gate(ctx) {
  const page=await ctx.newPage()
  page.on('pageerror',e=>errors.push(e.name))
  await page.goto('/?signin=1'+hash)
  await page.waitForSelector('#loginSubmit')
  return page
}
async function login(page,user,node) {
  await page.fill('#loginName',user.username)
  try { await page.fill('#loginPassword',user.password) }
  catch { throw Error('Password field unavailable') }
  await page.click('#loginSubmit')
  await saved(page)
  await live(page)
  const me=await page.request.get('/api/me')
  assert.equal(me.status(),200)
  assert.equal(nodeOf(me),node)
  assert.deepEqual(await me.json(),{username:user.username,role:user.role})
  if(hash) {
    assert.equal(new URL(page.url()).hash,hash)
    assert.equal(await page.inputValue('#title'),title)
  }
}
async function shared(page,accounts) {
  await page.waitForFunction(names=>{
    const peers=Array.from(document.querySelectorAll('#faces .face'),e=>e.dataset.user)
    return names.length===peers.length && names.every(name=>peers.includes(name))
  },accounts.map(u=>u.username))
}
async function edit(page,index,node) {
  const prior=await text(page)
  assert(!prior.includes(notes[index]))
  await page.click(selector)
  await page.keyboard.press('Control+End')
  if(prior.trim()) await page.keyboard.press('Enter')
  const ack=node && page.waitForResponse(r=>r.request().method()==='POST' &&
    new URL(r.url()).pathname===endpoint+'/updates' && r.status()===200)
  await page.keyboard.insertText(notes[index])
  await see(page,index)
  if(!node) {
    await page.getByText('Saved locally',{exact:true}).waitFor()
    return
  }
  const response=await ack
  assert.equal(nodeOf(response),node)
  await saved(page)
  return (await response.json()).version
}
async function current(ctx,node) {
  const res=await ctx.request.get(endpoint)
  assert.equal(res.status(),200)
  assert.equal(nodeOf(res),node)
  return res.json()
}
async function stale(ctx) {
  // Use a separate cookie jar. A tab that auto-reconnects may already have
  // obtained an anonymous session, masking a retained-cookie regression.
  for(let i=0;i<12;i++) {
    const res=await ctx.request.get(endpoint,{timeout:4000}).catch(()=>null)
    if(res && res.status()<500) {
      assert.equal(res.status(),401,'Old session could still read the document')
      assert.equal(nodeOf(res),'b')
      assert.equal((await ctx.request.get(endpoint+'/live-ticket')).status(),401)
      return
    }
    await delay(500)
  }
  throw Error('Proxy did not route to the survivor')
}
async function verify(page,expected) {
  await see(page,2)
  await saved(page)
  const result=await text(page)
  for(const sentence of notes) assert.equal(result.split(sentence).length,2,'Missing or duplicate sentence')
  if(expected!==undefined) assert.equal(result,expected)
  return result
}

try {
  for(const service of ['a','b','redis']) assert(running(service),'Start the local Compose stack first')
  const demo=await film(browser)
  const a=await routed('a'), b=await routed('b'), c=await routed('a')
  const owner=await gate(a)
  await demo.frame(owner,'Live rehearsal','Can the field team keep its notes?',
    'Three writers share a journal. We will stop Redis and then one of two Spring Boot servers.')
  await login(owner,alice,'a')
  const sam=await enroll(a,b,'sam','editor')
  const casey=await enroll(a,c,'casey','editor')
  const viewerAccount=await browser.newContext({baseURL:origin})
  const viewer=await enroll(a,viewerAccount,'robin','viewer')
  await viewerAccount.close()
  await owner.click('#newDoc')
  await owner.waitForFunction(()=>document.querySelector('#title')?.value==='Untitled')
  await owner.fill('#title',title)
  await owner.locator('#title').blur()
  await saved(owner)
  await live(owner)
  hash=new URL(owner.url()).hash
  assert.match(hash,/^#[a-f0-9-]{36}$/)
  endpoint='/api/documents/'+hash.slice(1)
  await demo.frame(owner,'Replica A','Alice starts a new journal.',
    'The browser reaches replica A through Caddy. Both servers use the same PostgreSQL database.')
  const editor=await gate(b), offline=await gate(c)
  await login(editor,sam,'b')
  await login(offline,casey,'a')
  const writers=[alice,sam,casey]
  await Promise.all([owner,editor,offline].map(page=>shared(page,writers)))
  await editor.click('#presence')
  await demo.frame(editor,'Replica B','Sam sees all three writers.',
    'Sam is on B. Alice and Casey are on A. The two servers share presence through Redis.')
  await editor.click('#closeRoom')
  await edit(owner,0,'a')
  await see(editor,0)
  await see(offline,0)
  assert.equal(await text(editor),await text(owner))
  await editor.bringToFront()
  const paragraph=editor.locator(selector+' p').filter({hasText:notes[0]})
  await paragraph.click()
  // Select the same text on every keyboard layout and viewport. The browser
  // emits selectionchange and the editor still creates the relative anchors.
  await paragraph.evaluate(p=>{
    p.closest('[contenteditable]').focus()
    const text=document.createTreeWalker(p,NodeFilter.SHOW_TEXT).nextNode()
    getSelection().setBaseAndExtent(text,0,text,text.length)
  })
  await editor.waitForFunction(value=>getSelection().toString()===value,notes[0])
  await owner.waitForSelector('.peer-selection[data-user="'+sam.username+'"]')
  await owner.waitForSelector('.peer-caret[data-user="'+sam.username+'"]')
  await editor.keyboard.press('ArrowRight')
  console.log('PASS selection and cursor crossed replicas B to A')
  await demo.frame(editor,'Replica B','The meeting point crosses replicas.',
    'After Alice saves, a version notice prompts Sam’s editor to fetch the latest document.')
  console.log('PASS distinct sticky routes, three-way presence and cross-replica delivery')

  stop('redis')
  const started=performance.now()
  const outageRevision=await edit(editor,1,'b')
  await demo.frame(editor,'Redis stopped','Sam adds the ferry time during the outage.',
    'PostgreSQL still accepts the change. Redis cannot carry the notification to replica A.')
  await see(owner,1)
  report.outageObservedMs=Math.round(performance.now()-started)
  await see(offline,1)
  assert(!running('redis'))
  assert.equal((await current(a,'a')).version,outageRevision)
  assert.equal(await text(editor),await text(owner))
  await demo.frame(owner,'Redis stopped','Alice catches up before Redis returns.',
    'A fresh version check finds the missing change in PostgreSQL. All three writers see the ferry time.')
  resume('redis')
  await Promise.all([owner,editor].map(page=>shared(page,writers)))
  console.log('PASS all writers converged with Redis stopped, shared presence recovered')

  await c.setOffline(true)
  await offline.waitForFunction(()=>!navigator.onLine)
  await edit(offline,2,null)
  await demo.frame(offline,'Offline draft','Casey loses the connection.',
    'The packing note lives in this browser. We close the tab before it can reach the server.')
  await offline.close()
  report.acknowledgedRevision=await edit(owner,3,'a')
  await see(editor,3)
  assert(!(await text(editor)).includes(notes[2]))
  const acknowledged=await current(b,'b')
  assert.equal(acknowledged.version,report.acknowledgedRevision)
  await demo.frame(owner,'Replica A','Alice saves one more recording note.',
    'Replica A confirms revision '+report.acknowledgedRevision+'. We stop that server while Casey’s tab is still closed.')
  const retained=await browser.newContext({baseURL:origin,storageState:await a.storageState()})
  stop('a')
  await stale(retained)
  await retained.close()
  assert.deepEqual(await current(b,'b'),acknowledged)
  await demo.frame(editor,'Only B running','Sam can still read Alice’s last save.',
    'Replica B returns the same committed revision and content. Casey’s offline note has yet to arrive.')
  await owner.close()
  const returned=await gate(a)
  await demo.frame(returned,'Only B running','The old session no longer works.',
    'The surviving server rejects document reads and live tickets from Alice’s old login. She signs in again.')
  await login(returned,alice,'b')
  assert.equal(await text(returned),await text(editor))
  await demo.frame(returned,'Only B running','Alice reopens the journal on B.',
    'Her recording note survived the shutdown. The same document link works after signing in.')
  console.log('PASS stale session rejected for reads and tickets, acknowledged content intact on B')

  await c.setOffline(false)
  const restored=await gate(c)
  await login(restored,casey,'b')
  await restored.waitForSelector('#notice.recovered')
  const merged=await verify(restored)
  await Promise.all([returned,editor].map(page=>verify(page,merged)))
  const final=await current(b,'b')
  report.recoveredRevision=final.version
  assert.equal(final.version,acknowledged.version+1)
  await demo.frame(restored,'Only B running','Casey’s local draft rejoins the journal.',
    'Yjs merges the pending packing note with the newer revision. All three editors now agree.')
  await restored.click('#history')
  await restored.locator('#preview').filter({hasText:notes[2]}).waitFor()
  await demo.frame(restored,'Revision history','The recovery adds exactly one revision.',
    'The latest snapshot includes the packing note alongside the earlier meeting, ferry and recording details.')
  const fresh=await routed('b')
  const reader=await gate(fresh)
  await login(reader,viewer,'b')
  await verify(reader,merged)
  assert.equal(await reader.locator(selector).evaluate(el=>el.isContentEditable),false)
  assert.equal(await reader.locator('#title').isEditable(),false)
  await demo.frame(reader,'Fresh browser','A viewer opens the same journal.',
    'A new browser profile has no local drafts. All four sentences appear exactly once, in the same order.')
  const rejected=await mutation(fresh,endpoint,{title:'Unauthorized change',content:final.content,version:final.version},403,'PUT')
  report.viewerWriteStatus=rejected.status()
  assert.deepEqual(await current(fresh,'b'),final)
  assert(!running('a'))
  assert.deepEqual(errors,[])
  await demo.frame(reader,'Verified','Four edits survived. No duplicates.',
    'The viewer’s direct write returned HTTP 403. The stored document and revision stayed unchanged.')
  console.log('PASS all writers and a fresh viewer agree, one recovered revision and forbidden viewer PUT')
  resume('a')
  report.completedAt=new Date().toISOString()
  await demo.encode()
  await writeFile('evidence/failover.json',JSON.stringify(report,null,2)+'\n')
  console.log('Created evidence/Failover.mp4 and evidence/failover.json')
} finally {
  try { for(const service of stopped) resume(service) }
  finally { await browser.close() }
}
