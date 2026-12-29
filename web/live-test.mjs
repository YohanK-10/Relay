import {chromium} from 'playwright-core'
import assert from 'node:assert/strict'
import {mkdir} from 'node:fs/promises'

const base=new URL(process.env.BASE_URL||'http://127.0.0.1:18743/')
assert(['127.0.0.1','localhost','[::1]'].includes(base.hostname))
const browser=await chromium.launch({channel:'chrome'})
const saved=p=>p.waitForSelector('#sync[data-state=saved]')
const live=p=>p.waitForSelector('#presence[data-mode=live]')
const body='#editor .tiptap'
const errors=[]
async function open(user,url) {
  const page=await browser.newPage({viewport:{width:1366,height:850}})
  page.setDefaultTimeout(16000)
  page.on('pageerror',e=>errors.push(e.message))
  await page.addInitScript(user=>{
    sessionStorage.relayAccount=user
    // Keep the real socket and network. Swallow notifications only in this test
    // context so a revision gap is reproducible on any machine.
    window.WebSocket=class extends WebSocket {
      constructor(...args) {
        super(...args)
        window.testSocket=this
        this.addEventListener('message',e=>{
          const state=JSON.parse(e.data)
          window.lastVersion=state.version
          if(window.dropFrames) e.stopImmediatePropagation()
        })
      }
    }
  },user)
  await page.goto(url)
  await saved(page)
  await live(page)
  return page
}
async function append(page,marker) {
  await page.click(body)
  await page.keyboard.press('Control+End')
  await page.keyboard.press('Enter')
  await page.keyboard.insertText(marker)
  await page.locator(body).filter({hasText:marker}).waitFor()
  await saved(page)
}
async function people(page,n) {
  await page.waitForFunction(count=>document.querySelectorAll('#faces .face').length===count,n)
}
try {
  const a=await open('alice',base.href)
  const b=await open('sam',a.url())
  const v=await open('eve',a.url())
  await people(a,3)
  await mkdir('evidence',{recursive:true})
  await a.screenshot({path:'evidence/live.png'})
  await a.click('#presence')
  assert.deepEqual(await a.locator('#roster .face').evaluateAll(nodes=>nodes.map(n=>n.dataset.user)),['alice','eve','sam'])
  await a.click('#closeRoom')
  await v.setViewportSize({width:390,height:844})
  await people(v,3)
  assert(await v.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
  await v.screenshot({path:'evidence/live-mobile.png'})
  await v.close()
  await people(a,2)
  await a.click('#newDoc')
  await a.waitForFunction(()=>document.querySelector('#title')?.value==='Untitled')
  await live(a)
  await people(b,1)
  await a.fill('#title','Ridge survey')
  await a.locator('#title').blur()
  await saved(a)
  await b.goto(a.url())
  await b.waitForFunction(()=>document.querySelector('#title')?.value==='Ridge survey')
  await live(b)
  await people(a,2)
  console.log('PASS three accounts, view-only participant, mobile fit, leave and document separation')
  const path='/api/documents/'+new URL(a.url()).hash.slice(1)
  let reads=0
  b.on('request',req=>{if(req.method()==='GET'&&new URL(req.url()).pathname===path) reads++})
  const first='The signal returned at the pass.'
  const missed='The return route is open.'
  await append(a,first)
  await b.locator(body).filter({hasText:first}).waitFor()
  const before=await b.evaluate(()=>{window.dropFrames=true; return window.lastVersion})
  assert.equal(reads,1,'One peer read per committed update')
  await append(a,missed)
  await b.waitForFunction(old=>window.lastVersion>old,before)
  // Stay connected through more than one polling interval.
  await b.waitForTimeout(2400)
  assert.equal(reads,1,'Live tab unexpectedly polled while notifications were suppressed')
  assert(!(await b.innerText(body)).includes(missed))
  await b.evaluate(()=>{window.dropFrames=false; window.testSocket.close()})
  await b.waitForSelector('#presence[data-mode=poll]')
  await live(b)
  await b.locator(body).filter({hasText:missed}).waitFor()
  assert.equal(await b.innerText(body),await a.innerText(body))
  assert.equal((await b.innerText(body)).split(missed).length,2)
  console.log('PASS live single fetch, suppressed notification, no idle polling, reconnect to latest revision')
  // Refuse the next transport upgrade. Editing and ordinary authorized reads continue.
  await b.route('**/live-ticket',route=>route.fulfill({status:503,body:'Unavailable'}))
  await b.evaluate(()=>window.testSocket.close())
  await b.waitForSelector('#presence[data-mode=poll]')
  const fallback='Base camp confirmed.'
  await append(a,fallback)
  await b.locator(body).filter({hasText:fallback}).waitFor()
  assert.equal(await b.getAttribute('#presence','data-mode'),'poll')
  await b.unroute('**/live-ticket')
  await live(b)
  // Freeze one writer's view until the other write commits. Let the stale
  // writer issue a real versioned PUT and recover from the resulting 409.
  await b.evaluate(()=>{window.dropFrames=true})
  const left='Wind changed at noon.'
  const right='The radio is charged.'
  let conflicts=0
  b.on('response',resp=>{
    if(resp.request().method()==='PUT' && resp.status()===409) conflicts++
  })
  await append(a,left)
  assert(!(await b.innerText(body)).includes(left))
  await append(b,right)
  await b.evaluate(()=>{window.dropFrames=false})
  assert.equal(conflicts,1)
  await a.locator(body).filter({hasText:right}).waitFor()
  assert.equal(await a.innerText(body),await b.innerText(body))
  for (const note of [left,right]) assert.equal((await a.innerText(body)).split(note).length,2)
  console.log('PASS stale writer sees 409 and merges both versions exactly once')
  assert.deepEqual(errors,[])
  console.log('PASS HTTP fallback while ticket service unavailable, automatic rejoin')
} finally { await browser.close() }
