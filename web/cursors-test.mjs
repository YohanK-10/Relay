import {chromium} from 'playwright-core'
import {mkdir} from 'node:fs/promises'
import assert from 'node:assert/strict'

const base=new URL(process.env.BASE_URL||'http://127.0.0.1:18743/')
assert(['http:','https:'].includes(base.protocol) && ['localhost','127.0.0.1','[::1]'].includes(base.hostname))
const browser=await chromium.launch({channel:'chrome'})
const errors=[]
const frames=[]
const body='#editor .tiptap'
const caret='.peer-caret[data-user=sam]'
const selected='.peer-selection[data-user=sam]'
const saved=p=>p.waitForSelector('#sync[data-state=saved]')
const live=p=>p.waitForSelector('#presence[data-mode=live]')
async function open(user,url) {
  const page=await browser.newPage({viewport:{width:1366,height:850}})
  page.setDefaultTimeout(16000)
  page.on('pageerror',err=>errors.push(err.message))
  page.on('websocket',socket=>socket.on('framesent',frame=>frames.push({user,payload:frame.payload})))
  await page.addInitScript(user=>{sessionStorage.relayAccount=user},user)
  await page.goto(url)
  await saved(page)
  await live(page)
  return page
}

try {
  const alice=await open('alice',base.href)
  const start=alice.url()
  await alice.click('#newDoc')
  await alice.waitForURL(u=>u.href!==start && u.hash.length>1)
  await alice.waitForSelector('#title:focus:placeholder-shown')
  await alice.fill('#title','Morning field notes')
  await alice.locator('#title').blur()
  await alice.click(body)
  const first='We agreed to begin filming from the eastern shore.'
  const second='Meet at the boathouse before sunrise.'
  await alice.keyboard.insertText(first)
  await alice.keyboard.press('Enter')
  await alice.keyboard.insertText(second)
  await alice.keyboard.press('Enter')
  await alice.keyboard.insertText('Bring the field recorder and two spare batteries.')
  await saved(alice)
  await live(alice)
  const before=await alice.innerText(body)
  const revision=await alice.innerText('#revision')
  const viewer=await open('eve',alice.url())
  const sam=await open('sam',alice.url())
  await sam.bringToFront()
  // Select the actual paragraph instead of moving a visual line, which can
  // land in the first paragraph again when text wraps or margins change.
  await sam.locator(body+' p').filter({hasText:second}).click()
  await sam.keyboard.press('Home')
  await sam.keyboard.press('Shift+End')
  await sam.waitForFunction(expected=>getSelection().toString()===expected,second)
  for (const peer of [alice,viewer]) {
    await peer.waitForSelector(caret)
    await peer.waitForSelector(selected)
    assert.equal(await peer.locator(caret+' > span').textContent(),'sam')
    assert.equal(await peer.locator(body+' .peer-layer').count(),0)
    assert.equal(await peer.innerText(body),before)
    assert.equal(await peer.innerText('#revision'),revision)
  }
  assert.equal(await sam.locator(caret).count(),0)
  // Compare rendered geometry with the actual text on each device. A fixed
  // offset or a copied sender-side rectangle fails after wrapping on mobile.
  async function aligned(page) {
    await page.waitForFunction(({second,caret,selected})=>{
      const paragraph=document.querySelector('#editor .tiptap p:nth-child(2)')
      if (!paragraph || paragraph.textContent!==second) return false
      const range=new Range()
      range.selectNodeContents(paragraph)
      const runs=Array.from(range.getClientRects()).filter(rect=>rect.width>0)
      const highlights=Array.from(document.querySelectorAll(selected),node=>node.getBoundingClientRect())
      const marker=document.querySelector(caret)?.getBoundingClientRect()
      return marker && runs.length && Math.abs(marker.left-runs.at(-1).right)<4 &&
        runs.every(run=>highlights.some(r=>Math.abs(r.top-run.top)<3 && Math.abs(r.width-run.width)<3))
    },{second,caret,selected})
  }
  await aligned(alice)
  await mkdir('evidence',{recursive:true})
  await alice.screenshot({path:'evidence/cursors.png',animations:'disabled'})
  await viewer.setViewportSize({width:320,height:660})
  await aligned(viewer)
  assert(await viewer.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
  console.log('PASS editor and viewer see a Yjs selection aligned to their own viewport without a revision change')

  await sam.keyboard.press('ArrowRight')
  await viewer.waitForSelector(selected,{state:'detached'})
  await viewer.waitForSelector(caret)
  await sam.click('#title')
  await viewer.waitForSelector(caret,{state:'detached'})
  await sam.click(body)
  await viewer.waitForSelector(caret)
  await sam.click('#presence')
  await sam.click('#demo')
  await viewer.waitForSelector(caret,{state:'detached'})
  await sam.click('#reconnect')
  await live(sam)
  await sam.click(body)
  await viewer.waitForSelector(caret)
  const after='Keep the camera low.'
  await sam.keyboard.press('Control+End')
  await sam.keyboard.press('Enter')
  await sam.keyboard.insertText(after)
  await saved(sam)
  await viewer.locator(body).filter({hasText:after}).waitFor()
  await sam.close()
  await viewer.waitForSelector(caret,{state:'detached'})
  await viewer.reload()
  await saved(viewer)
  assert.equal((await viewer.innerText(body)).split(after).length,2)
  assert.equal(await viewer.locator('.peer-caret[data-user=eve]').count(),0)
  assert(!frames.some(frame=>frame.user==='eve'))
  const outgoing=frames.filter(frame=>frame.user==='sam').map(frame=>JSON.parse(frame.payload))
  assert(outgoing.some(msg=>msg.anchor && msg.anchor!==msg.head))
  assert(outgoing.some(msg=>msg.anchor===null && msg.head===null))
  for (const msg of outgoing) {
    assert.deepEqual(Object.keys(msg).sort(),['anchor','head','type'])
    assert.equal(msg.type,'cursor')
    if (msg.head!==null) {
      assert.match(msg.anchor,/^[a-zA-Z0-9_-]{1,512}$/)
      assert.match(msg.head,/^[a-zA-Z0-9_-]{1,512}$/)
    }
  }
  assert.deepEqual(errors,[])
  console.log('PASS collapsed selection, blur, pause, reconnect, socket close and independent text persistence')
} finally { await browser.close() }
