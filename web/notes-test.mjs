// Opening a shared link while signed out, copying an old revision and two
// browsers opening the same plain-text note. Needs a disposable LocalRelay.
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {chromium} from 'playwright-core'
import * as Y from 'yjs'
import {seed} from './writers-protocol.mjs'

const base=new URL(process.env.BASE_URL||'http://127.0.0.1:18743/')
assert(['localhost','127.0.0.1','[::1]'].includes(base.hostname),'Use disposable LocalRelay')
const browser=await chromium.launch({channel:'chrome'})
const run=randomUUID().slice(0,6)
const body='#editor .tiptap'
const errors=[], failures=[]
const saved=p=>p.waitForSelector('#sync[data-state=saved]')
const count=(text,part)=>text.split(part).length-1

async function open(user) {
  const context=await browser.newContext({baseURL:base.href})
  context.setDefaultTimeout(12000)
  await context.addInitScript(user=>{sessionStorage.relayAccount=user},user)
  const page=await context.newPage()
  page.on('pageerror',e=>errors.push(e.message))
  return page
}
async function call(page,path,data,status,method='POST') {
  const csrf=await (await page.request.get('/api/csrf')).json()
  const options=path==='login'?{form:data}:{data}
  const response=await page.request.fetch('/api/'+path,{method,...options,headers:{[csrf.headerName]:csrf.token}})
  assert.equal(response.status(),status,method+' '+path)
  return status===204?null:response.json()
}
const signIn=(page,user)=>call(page,'login',{username:user,password:user+'-local-only'},204)
async function append(page,text) {
  await page.click(body)
  await page.keyboard.press('Control+End')
  await page.keyboard.insertText(text)
  await page.locator(body).filter({hasText:text}).waitFor()
  await saved(page)
}
// Run every check so one failure cannot hide another.
async function check(name,test) {
  try { await test(); console.log('PASS '+name) }
  catch(error) { failures.push(name); console.error('FAIL '+name+' | '+error.message.split('\n').slice(0,6).join(' ')) }
}

try {
  const alice=await open('alice')
  await signIn(alice,'alice')

  await check('a shared note link opens the note after signing in',async()=>{
    const note=await call(alice,'documents',{title:'Shared '+run,content:'Meet at the lake'},201)
    const guest=await open('sam')
    // Accounts-only mode shows the form at the shared address. LocalRelay has
    // fixture users, so report that mode until the real sign-in succeeds.
    await guest.route('**/api/session',async route=>{
      const response=await route.fetch()
      await route.fulfill({response,json:{...await response.json(),demo:false}})
    })
    await guest.goto('/#'+note.id)
    await guest.fill('#loginName','sam')
    await guest.fill('#loginPassword','sam-local-only')
    await guest.click('#loginSubmit')
    await saved(guest)
    assert.equal(await guest.inputValue('#title'),note.title)
    assert.equal(new URL(guest.url()).hash,'#'+note.id)
  })

  await check('a copied revision keeps its new title after later edits',async()=>{
    // Only a Yjs revision carries a title inside its content.
    await alice.goto('/')
    await saved(alice)
    const previous=alice.url()
    await alice.click('#newDoc')
    await alice.waitForURL(url=>url.href!==previous)
    await saved(alice)
    await alice.fill('#title','Field log '+run)
    await alice.locator('#title').blur()
    await append(alice,'Low tide at noon.')
    const original=new URL(alice.url()).hash
    const title=await alice.inputValue('#title')
    const content=await alice.innerText(body)
    const source=await (await alice.request.get('/api/documents/'+original.slice(1))).json()
    assert(source.content.startsWith('y1:'))
    const expected=title+' (version '+source.version+')'
    await append(alice,' Later change only in the original.')
    await alice.click('#history')
    await alice.waitForSelector('#copyVersion:not([disabled])')
    const sourceButton=alice.locator('#timeline [data-version="'+source.version+'"]')
    if (!await sourceButton.isVisible()) await alice.click('#timeline details:has([data-version="'+source.version+'"]) summary')
    await sourceButton.click()
    await alice.locator('#byline').filter({hasText:'Version '+source.version+' ·'}).waitFor()
    await alice.click('#copyVersion')
    await alice.waitForURL(url=>url.hash!==original)
    await saved(alice)
    assert.equal(await alice.inputValue('#title'),expected)
    assert.equal(await alice.innerText(body),content)
    await append(alice,' Added to the copy.')
    await alice.reload()
    await saved(alice)
    assert.equal(await alice.inputValue('#title'),expected)
    const row=await (await alice.request.get('/api/documents/'+new URL(alice.url()).hash.slice(1))).json()
    assert.equal(row.title,expected)
    const first=await (await alice.request.get('/api/documents/'+original.slice(1))).json()
    assert.equal(first.title,title,'The original must keep its own title')
    assert.equal(first.version,source.version+1)
  })

  await check('a full revision never creates a misleading copy with the old title',async()=>{
    // Pad metadata, keeping the editor small. The largest fitting base64 body is 74,997 bytes.
    const base=Buffer.from(seed('Full').content.slice(3),'base64')
    function padded(length) {
      const doc=new Y.Doc()
      Y.applyUpdate(doc,base)
      doc.clientID=17
      doc.getMap('meta').set('padding','x'.repeat(length))
      const bytes=Buffer.from(Y.encodeStateAsUpdate(doc))
      doc.destroy()
      return bytes
    }
    const content='y1:'+padded(74000+74997-padded(74000).length).toString('base64')
    assert.equal(content.length,99999)
    const note=await call(alice,'documents',{title:'Full',content},201)
    await alice.goto('/?open=full#'+note.id)
    await saved(alice)
    const before=(await (await alice.request.get('/api/documents')).json()).length
    await alice.click('#history')
    await alice.click('#copyVersion')
    await alice.locator('#historyMessage').filter({hasText:'too large'}).waitFor()
    assert.equal((await (await alice.request.get('/api/documents')).json()).length,before)
    await alice.click('#closeHistory')
  })

  await check('two browsers editing a plain-text note keep one copy of its text',async()=>{
    const plain='First line <b>& "quoted"</b> with café ☕'
    const note=await call(alice,'documents',{title:'Plain '+run,content:plain},201)
    await alice.goto('/')
    await alice.goto('/#'+note.id)
    const sam=await open('sam')
    await sam.goto('/#'+note.id)
    await Promise.all([alice,sam].map(async page=>{
      await page.waitForFunction(title=>document.querySelector('#title').value===title,note.title)
      await saved(page)
      assert.equal(await page.innerText(body),plain)
    }))
    await append(alice,' Alice.')
    await sam.locator(body).filter({hasText:'Alice.'}).waitFor()
    await append(sam,' Sam.')
    await alice.locator(body).filter({hasText:'Sam.'}).waitFor()
    const eve=await open('eve')
    await eve.goto('/#'+note.id)
    await saved(eve)
    const texts=await Promise.all([alice,sam,eve].map(page=>page.innerText(body)))
    for(const text of texts) {
      for(const part of ['First line','Alice.','Sam.']) assert.equal(count(text,part),1,part+' in '+JSON.stringify(text))
      assert.equal(text,texts[0])
    }
    const old=await (await alice.request.get('/api/documents/'+note.id+'/revisions/1')).json()
    assert.equal(old.content,plain,'The original revision must stay as it was stored')
  })
  assert.deepEqual(errors,[])
  assert.deepEqual(failures,[])
} finally { await browser.close() }
