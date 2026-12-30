import assert from 'node:assert/strict'
import {chromium} from 'playwright-core'
import {randomUUID} from 'node:crypto'

const home=new URL(process.env.BASE_URL||'http://127.0.0.1:18743/')
assert(['localhost','127.0.0.1','[::1]'].includes(home.hostname))
const browser=await chromium.launch({channel:'chrome'})
const errors=[]
const body='#editor .tiptap'
const text=p=>p.innerText(body).then(value=>value.trim())
const saved=p=>p.waitForSelector('#sync[data-state=saved]')
const version=p=>p.innerText('#revision')
const online=async p=>{
  await saved(p)
  await p.waitForSelector('#presence[data-mode=live]')
}
async function open(account,url=home.href,context=browser) {
  const p=await context.newPage()
  p.setDefaultTimeout(14000)
  p.on('pageerror',err=>errors.push(err.message))
  await p.addInitScript(user=>{sessionStorage.relayAccount=user},account)
  await p.goto(url)
  await online(p)
  return p
}
async function create(p,title) {
  await p.click('#newDoc')
  await p.waitForSelector('#title:focus:placeholder-shown')
  await p.fill('#title',title)
  await p.press('#title','Enter')
  await online(p)
}
async function verify(p,title,expected) {
  await p.waitForFunction(([selector,title,expected])=>
    document.querySelector('#sync').dataset.state==='saved' &&
    document.querySelector('#title').value===title &&
    document.querySelector(selector).innerText.trim()===expected,[body,title,expected])
}
async function restore(mode) {
  const writer=await open('alice')
  const title='First '+mode
  await create(writer,title)
  await writer.fill(body,'First draft.')
  await saved(writer)
  const original=await version(writer)
  const peer=await open('sam',writer.url())
  if (mode==='append') {
    await writer.press(body,'Control+End')
    await writer.keyboard.insertText(' Later sentence.')
  } else await writer.fill(body,'Second draft.')
  await writer.fill('#title','Revised title')
  const revised=mode==='append'?'First draft. Later sentence.':'Second draft.'
  await verify(writer,'Revised title',revised)
  await verify(peer,'Revised title',revised)
  if (mode==='reload') { await writer.reload(); await online(writer) }
  await writer.click('#history')
  await writer.click('#timeline summary')
  await writer.click('#timeline [data-version="'+original.split(' ')[1]+'"]')
  await writer.locator('#preview').filter({hasText:'First draft.'}).waitFor()
  await writer.click('#restoreVersion')
  await writer.click('#confirmRestore')
  for (const p of [writer,peer]) await verify(p,title,'First draft.')
  const restored=await version(writer)
  if (mode==='replace') await writer.press(body,'Control+z')
  else await writer.click('[data-cmd=undo]')
  for (const p of [writer,peer]) await verify(p,'Revised title',revised)
  assert.notEqual(await version(writer),restored)
  const reader=await open('eve',writer.url())
  await verify(reader,'Revised title',revised)
  if (mode==='replace') await writer.press(body,'Control+Shift+z')
  else await writer.click('[data-cmd=redo]')
  for (const p of [writer,peer,reader]) await verify(p,title,'First draft.')
  await reader.reload()
  await verify(reader,title,'First draft.')
  await Promise.all([writer.close(),peer.close(),reader.close()])
  console.log('PASS restore, undo and redo with '+mode+' preserve both fields for two editors and a fresh reader')
}

async function navigation() {
  const p=await open('alice')
  const name='Navigation '+randomUUID().slice(0,6)
  await create(p,name)
  const first=p.url()
  await p.fill(body,'Saved before creating.')
  await p.click('#newDoc')
  await p.waitForSelector('#title:focus:placeholder-shown')
  const second=p.url()
  assert.notEqual(first,second)
  await online(p)
  // Hold a save in flight and add a later edit. The first receipt must
  // neither drop the later edit nor consume the queued click.
  let release
  const held=new Promise(resolve=>{release=resolve})
  const endpoint=new URL('/api/documents/'+new URL(second).hash.slice(1),home).href
  await p.route(endpoint,async route=>{
    if (route.request().method()==='PUT') await held
    await route.continue()
  })
  const sent=p.waitForRequest(r=>r.method()==='PUT' && r.url()===endpoint)
  await p.fill(body,'Earlier.')
  await sent
  await p.press(body,'Control+End')
  await p.keyboard.insertText(' Later.')
  await p.locator('.doc').filter({hasText:name}).click()
  assert.equal(p.url(),second)
  release()
  await p.waitForURL(first)
  await verify(p,name,'Saved before creating.')
  const reader=await open('eve',second)
  assert.equal(await text(reader),'Earlier. Later.')
  await reader.close()
  console.log('PASS one click creates or switches only after the latest edit is confirmed')

  const firstEndpoint=new URL('/api/documents/'+new URL(first).hash.slice(1),home).href
  let fail
  const blocked=new Promise(resolve=>{fail=resolve})
  await p.route(firstEndpoint,async route=>{
    if (route.request().method()!=='PUT') return route.continue()
    await blocked
    await route.fulfill({status:500})
  },{times:1})
  await p.fill(body,'Keep this draft.')
  await p.click('#newDoc')
  fail()
  await p.waitForSelector('#sync[data-state=error]')
  assert.equal(p.url(),first)
  assert.equal(await text(p),'Keep this draft.')
  await p.fill(body,'Retry succeeded.')
  await saved(p)
  await p.reload()
  await verify(p,name,'Retry succeeded.')
  assert.equal(p.url(),first)
  await p.close()
  console.log('PASS a rejected save cancels navigation and keeps the draft for retry')
}

async function offline() {
  const context=await browser.newContext()
  const p=await open('alice',home.href,context)
  assert((await (await p.request.get(new URL('/api/session',home).href)).json()).demo)
  const name='Offline '+randomUUID().slice(0,6)
  await create(p,name)
  await p.fill(body,'Base.')
  await saved(p)
  const other=await open('sam',p.url())
  await p.waitForFunction(()=>navigator.serviceWorker.controller)
  await p.context().setOffline(true)
  await p.press(body,'Control+End')
  await p.keyboard.insertText(' Local.')
  await p.waitForSelector('#sync[data-state=offline]')
  await p.reload()
  await p.waitForSelector('#sync[data-state=offline]')
  assert.equal(await text(p),'Base. Local.')
  assert(await p.isDisabled('#share'))
  const separate=await context.newPage()
  await separate.goto(p.url())
  await separate.waitForSelector('#unavailableHeading')
  assert.equal(await separate.innerText('#unavailableHeading'),'You’re offline')
  assert.equal(await separate.locator(body).count(),0)
  await separate.close()
  await p.press(body,'Control+End')
  await p.keyboard.insertText(' Still offline.')
  await other.press(body,'Control+Home')
  await other.keyboard.insertText('Peer. ')
  await saved(other)
  await p.context().setOffline(false)
  for (const tab of [p,other]) await verify(tab,name,'Peer. Base. Local. Still offline.')
  const keys=await p.evaluate(async()=>{
    const shells=(await caches.keys()).filter(key=>key.startsWith('relay-shell-'))
    if (shells.length!==1) throw Error('Expected one installed Relay shell')
    const cache=await caches.open(shells[0])
    return (await cache.keys()).map(item=>new URL(item.url).pathname).sort()
  })
  assert.deepEqual(keys,['/','/accounts.css','/app.js','/style.css'])
  console.log('PASS offline reload resumes only in the same tab and peer changes merge exactly once')

  await p.context().setOffline(true)
  await p.press(body,'Control+End')
  await p.keyboard.insertText(' Unsent.')
  await p.waitForSelector('#sync[data-state=offline]')
  const old=other.url()
  await other.getByRole('button',{name:'Actions for '+name,exact:true}).click()
  await other.click('#trashDoc')
  await other.click('#confirmTrash')
  await other.waitForURL(u=>u.href!==old)
  await online(other)
  await p.context().setOffline(false)
  await p.locator('#notice').filter({hasText:'moved to Trash'}).waitFor()
  assert((await text(p)).includes('Unsent.'))
  assert.equal(await p.innerText('#sync'),'Not saved')
  await other.click('#trashToggle')
  await other.getByRole('button',{name:'Restore '+name,exact:true}).click()
  await other.click('#trashDoc')
  await other.waitForURL(old)
  await online(other)
  await p.reload()
  for (const tab of [p,other]) await verify(tab,name,'Peer. Base. Local. Still offline. Unsent.')
  await context.close()
  await other.close()
  console.log('PASS Trash identifies the cause, keeps unsent text and recovers after restore')
}
try {
  const probe=await browser.newContext()
  assert((await (await probe.request.get(new URL('/api/session',home).href)).json()).demo)
  await probe.close()
  for (const mode of ['append','replace','reload']) await restore(mode)
  await navigation()
  await offline()
  assert.deepEqual(errors,[])
} finally { await browser.close() }
