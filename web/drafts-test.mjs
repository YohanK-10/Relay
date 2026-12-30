import assert from 'node:assert/strict'
import {chromium} from 'playwright-core'

const base=new URL(process.env.BASE_URL||'http://127.0.0.1:18743/')
assert(['http:','https:'].includes(base.protocol) &&
  ['localhost','127.0.0.1','[::1]'].includes(base.hostname),'Use disposable LocalRelay')
const browser=await chromium.launch({channel:'chrome'})
const context=await browser.newContext()
context.setDefaultTimeout(15000)
const page=await context.newPage()
const errors=[]
page.on('pageerror',e=>errors.push(e.message))
const saved=()=>page.waitForSelector('#sync[data-state=saved]')
const live=()=>page.waitForSelector('#presence[data-mode=live]')
const body=page.locator('#editor .tiptap')
async function type(text) {
  await body.click()
  await page.keyboard.press('Control+End')
  await page.keyboard.insertText(text)
  await body.filter({hasText:text}).waitFor()
}
async function login(username) {
  const csrf=await (await page.request.get(new URL('/api/csrf',base).href)).json()
  const response=await page.request.post(new URL('/api/login',base).href,{
    headers:{[csrf.headerName]:csrf.token},form:{username,password:username+'-local-only'}
  })
  assert.equal(response.status(),204)
}
try {
  const mode=await (await page.request.get(new URL('/api/session',base).href)).json()
  assert.equal(mode.demo,true,'These tests require the local demo accounts')
  await login('alice')
  await page.goto(base.href)
  await saved()
  const previous=page.url()
  await page.click('#newDoc')
  await page.waitForURL(u=>u.href!==previous && u.hash.length>1)
  await page.waitForSelector('#title:focus:placeholder-shown')
  await saved()
  await live()
  const id=new URL(page.url()).hash.slice(1)
  const path=new URL('/api/documents/'+id,base).href
  const prefix='relay-draft:alice:'+id+':'
  const entries=()=>page.evaluate(prefix=>Object.keys(localStorage)
    .filter(key=>key.startsWith(prefix)).map(key=>[key,localStorage.getItem(key)]),prefix)
  async function version() {
    const response=await page.request.get(path)
    assert.equal(response.status(),200)
    return (await response.json()).version
  }
  const initial=await version()
  await context.setOffline(true)
  await page.waitForSelector('#sync[data-state=offline]')
  await type('First draft.')
  const first=await entries()
  assert.equal(first.length,1)
  // Inject a single failed replacement while disconnected. The previous good
  // snapshot must survive until an even newer one has been journaled.
  await page.evaluate(()=>{
    const original=Storage.prototype.setItem
    Storage.prototype.setItem=function(key,value) {
      if (key.startsWith('relay-draft:')) {
        Storage.prototype.setItem=original
        throw new DOMException('Full','QuotaExceededError')
      }
      return original.call(this,key,value)
    }
  })
  await type('Second draft.')
  await page.waitForSelector('#sync[data-state=error]')
  assert.deepEqual(await entries(),first)
  await type('Third draft.')
  await page.getByText('Saved locally',{exact:true}).waitFor()
  assert.equal((await entries()).length,1)
  assert.notDeepEqual(await entries(),first)
  const bad=[prefix+'bad','y1:%%%']
  await page.evaluate(([key,value])=>localStorage.setItem(key,value),bad)
  assert.equal(await version(),initial)
  const documentUrl=page.url()
  await page.goto('about:blank')
  await context.setOffline(false)
  await page.goto(documentUrl)
  await saved()
  assert.match(await page.innerText('#notice'),/unreadable draft/i)
  assert.equal(await body.innerText(),'First draft.Second draft.Third draft.')
  assert.equal(await version(),initial+1)
  assert.deepEqual(await entries(),[bad])
  console.log('PASS quota failure preserves last draft, malformed sibling retained, valid draft recovered once')
  await page.evaluate(key=>localStorage.removeItem(key),bad[0])

  // The actual server commits. Drop only the response and make sure no second
  // revision is created, even with no WebSocket hints.
  await page.evaluate(()=>{sessionStorage.relayTransport='poll'})
  await page.reload()
  await saved()
  await page.waitForSelector('#presence[data-mode=poll]')
  let commits=0
  const lost=async route=>{
    if (route.request().method()!=='PUT') return route.continue()
    const response=await route.fetch()
    if (response.status()===200) commits++
    if (commits===1) return route.abort('failed')
    return route.fulfill({response})
  }
  await page.route(path,lost)
  await type('Ack lost.')
  await page.getByText('Saved locally',{exact:true}).waitFor()
  await saved()
  await page.unroute(path,lost)
  assert.equal(commits,1)
  assert.equal(await version(),initial+2)
  assert.deepEqual(await entries(),[])
  console.log('PASS response lost after commit without live hints, exactly one write and one revision')

  // Hold a real response until the next keystroke has already been journaled.
  let release
  const held=new Promise(resolve=>{ release=resolve })
  let sent
  const waiting=new Promise(resolve=>{ sent=resolve })
  let writes=0
  const slow=async route=>{
    if (route.request().method()!=='PUT') return route.continue()
    const response=await route.fetch()
    if (++writes===1) {
      sent(response.status())
      await held
    }
    return route.fulfill({response})
  }
  await page.route(path,slow)
  try {
    await type('Held.')
    const timeout=AbortSignal.timeout(8000)
    assert.equal(await Promise.race([waiting,new Promise((_,reject)=>
      timeout.addEventListener('abort',()=>reject(Error('PUT was never observed'))))]),200)
    await type('Later.')
    assert.equal((await entries()).length,1)
    assert.equal(await page.getAttribute('#sync','data-state'),'saving')
  } finally { release() }
  await saved()
  await page.unroute(path,slow)
  assert.equal(writes,2)
  assert.equal(await version(),initial+4)
  assert.deepEqual(await entries(),[])
  console.log('PASS typing during a held response keeps the newer draft pending until the next commit')

  // Cleanup exceptions must never turn a committed revision into a failed save.
  await page.evaluate(()=>{
    const original=Storage.prototype.removeItem
    Storage.prototype.removeItem=function(key) {
      if (key.startsWith('relay-draft:')) throw new DOMException('Blocked','SecurityError')
      return original.call(this,key)
    }
  })
  await type('Cleanup.')
  await saved()
  assert.match(await page.innerText('#notice'),/could not be removed/)
  assert((await entries()).length>=1)
  await page.reload()
  await saved()
  assert.deepEqual(await entries(),[])
  assert.equal(await version(),initial+5)
  const committed='First draft.Second draft.Third draft.Ack lost.Held.Later.Cleanup.'
  assert.equal(await body.innerText(),committed)
  console.log('PASS cleanup failure leaves a recoverable copy, reopening creates no extra revision')

  // Replace the real session cookie without reloading Alice's stale editor.
  // The new editor has write permission too, so checking roles alone fails.
  await context.setOffline(true)
  await page.waitForSelector('#sync[data-state=offline]')
  await type('Private pending edit.')
  const pending=await entries()
  assert.equal(pending.length,1)
  await login('sam')
  const rejected=page.waitForResponse(r=>r.status()===401 && r.url().endsWith('/api/csrf'))
  await context.setOffline(false)
  await rejected
  await page.locator('#identity').filter({hasText:'sam'}).waitFor()
  await saved()
  assert.equal(await body.innerText(),committed)
  assert.equal(await version(),initial+5)
  assert.deepEqual(await entries(),pending)
  await login('alice')
  await page.reload()
  await saved()
  assert.equal(await body.innerText(),committed+'Private pending edit.')
  assert.equal(await version(),initial+6)
  assert.deepEqual(await entries(),[])
  assert.deepEqual(errors,[])
  console.log('PASS stale account rejected, draft stays isolated until original writer signs back in')
} finally { await browser.close() }
