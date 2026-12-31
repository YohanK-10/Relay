// Run against a disposable server with the public demo on and the local fixtures off.
import assert from 'node:assert/strict'
import {chromium} from 'playwright-core'

const base=new URL(process.env.BASE_URL||'http://127.0.0.1:18743/')
assert(['localhost','127.0.0.1','[::1]'].includes(base.hostname))
const browser=await chromium.launch({channel:'chrome'})
const errors=[]
const body='#editor .tiptap'
const widths=[320,390,768,1366]
const saved=p=>p.waitForSelector('#sync[data-state=saved]')
const live=p=>p.waitForSelector('#presence[data-mode=live]')
const holds=(p,text)=>p.locator(body).filter({hasText:text}).waitFor()
const titles=p=>p.locator('.doc').evaluateAll(nodes=>nodes.map(n=>n.title).sort())
async function visitor() {
  const context=await browser.newContext({viewport:{width:1366,height:850}})
  context.setDefaultTimeout(20000)
  context.on('page',page=>page.on('pageerror',e=>errors.push(e.message)))
  const page=await context.newPage()
  await page.goto(base.href)
  await page.waitForSelector('#tryDemo')
  return page
}
async function begin(page) {
  await page.click('#tryDemo')
  await saved(page)
  await live(page)
}
async function write(page,text) {
  await page.bringToFront()
  await page.click(body)
  await page.keyboard.press('Control+End')
  await page.keyboard.press('Enter')
  await page.keyboard.insertText(text)
}
async function fits(page,what) {
  for (const width of widths) {
    await page.setViewportSize({width,height:760})
    const over=await page.evaluate(()=>[...document.querySelectorAll('body,main,#entry,#guestBar,#guestBar *,dialog[open]')]
      .filter(el=>el.getClientRects().length && (el.scrollWidth>el.clientWidth+1 && getComputedStyle(el).display!=='inline' ||
        el.getBoundingClientRect().right>innerWidth+1)).map(el=>el.id||el.tagName))
    assert.deepEqual(over,[],what+' overflows at '+width)
    assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),what+' scrolls sideways at '+width)
  }
  await page.setViewportSize({width:1366,height:850})
}

try {
  const session=await (await fetch(new URL('/api/session',base))).json()
  assert(session.guests && !session.demo,'Use a server with guests on and fixtures off')

  const first=await visitor()
  assert(!/alice/i.test(await first.innerText('body')))
  assert(await first.isVisible('#loginForm'))
  await fits(first,'The gate')
  await first.goto(new URL('/#00000000-0000-4000-8000-000000000000',base).href)
  await first.waitForSelector('#tryDemo')
  await begin(first)
  assert.deepEqual(await titles(first),['Expedition brief','Location scouting','Packing list','Shot list'])
  assert.equal(await first.inputValue('#title'),'Expedition brief')
  assert.match(await first.innerText('#guestBar'),/deleted at .*\d/)
  console.log('PASS one button opens a workspace with four sample documents and no sign-in')

  await fits(first,'The workspace')
  await first.click('#share')
  assert(!await first.isVisible('#copyDocument'))
  assert(!await first.isVisible('#showInvite') && !await first.isVisible('#inviteForm'))
  await fits(first,'The share dialog')
  const opened=first.context().waitForEvent('page')
  await first.click('#openPeer')
  const second=await opened
  await saved(second)
  await live(second)
  const [guest,teammate]=await Promise.all([first,second].map(p=>p.textContent('#identity')))
  assert.match(guest,/^guest-/)
  assert.equal(teammate,guest.replace('guest','teammate'))
  assert.equal(second.url(),first.url())
  await second.reload()
  await saved(second)
  assert.equal(await second.textContent('#identity'),teammate)
  // Returning from the teammate must open the first person, not a second teammate.
  const back=first.context().waitForEvent('page')
  await second.click('#guestPeer')
  const third=await back
  await saved(third)
  assert.equal(await third.textContent('#identity'),guest)
  await third.close()
  console.log('PASS a second window is the teammate, keeps that seat on reload and can open the first person')

  await live(second)
  for (const page of [first,second]) {
    await page.waitForFunction(()=>document.querySelector('#liveLabel').textContent==='2 online')
  }
  await write(first,'Pack the tripod tonight.')
  await holds(second,'Pack the tripod tonight.')
  await second.waitForSelector(`.peer-caret[data-user="${guest}"]`)
  await write(second,'Bring the spare lens.')
  await holds(first,'Bring the spare lens.')
  await first.waitForSelector(`.peer-caret[data-user="${teammate}"]`)
  await Promise.all([saved(first),saved(second)])
  console.log('PASS live text both ways, two people online and each other’s cursor')

  await first.bringToFront()
  await first.click('#presence')
  await first.click('#demo')
  await first.waitForSelector('#sync[data-state=offline]')
  await write(first,'Written while offline.')
  await write(second,'Written while the other was away.')
  await saved(second)
  assert(!(await second.innerText(body)).includes('Written while offline.'))
  await first.bringToFront()
  await first.click('#reconnect')
  for (const page of [first,second]) {
    await holds(page,'Written while offline.')
    await holds(page,'Written while the other was away.')
    await saved(page)
  }
  assert.equal(await first.innerText(body),await second.innerText(body))
  console.log('PASS edits made during a pause merge after reconnecting')

  const other=await visitor()
  await begin(other)
  assert.notEqual(await other.textContent('#identity'),guest)
  assert(!(await other.innerText(body)).includes('Pack the tripod'))
  const own=other.url()
  await other.goto('about:blank')
  await other.goto(first.url())
  await other.waitForSelector('#unavailable')
  assert.match(await other.innerText('#unavailableHeading'),/isn’t available/)
  assert(!(await other.innerText('body')).includes('Pack the tripod'))
  console.log('PASS another visitor gets a separate workspace and cannot open this document')

  await other.goto('about:blank')
  await other.goto(own)
  await saved(other)
  await live(other)
  let refused=0
  const limit=route=>['PUT','POST'].includes(route.request().method()) && !refused++
    ? route.fulfill({status:429}) : route.fallback()
  await other.route('**/api/documents/**',limit)
  await write(other,'Kept through the limit.')
  await other.locator('#notice').filter({hasText:'reached a usage limit'}).waitFor()
  assert(await other.evaluate(()=>Object.keys(localStorage).some(key=>key.startsWith('relay-draft:'))))
  await saved(other)
  assert(refused>1)
  await other.reload()
  await saved(other)
  await holds(other,'Kept through the limit.')
  console.log('PASS a save refused by the usage limit keeps its draft and is sent later')

  const expired=route=>/\/api\/(session|csrf|demo)$/.test(route.request().url())
    ? route.fallback() : route.fulfill({status:403})
  await other.route('**/api/**',expired)
  await write(other,'Never sent.')
  await other.locator('#notice').filter({hasText:'This demo has ended. Copy your unsent edits'}).waitFor()
  assert(await other.isVisible('#notice button'))
  await holds(other,'Never sent.')
  await fits(other,'The unsent edits notice')
  await other.reload()
  await other.locator('#unavailableHeading').filter({hasText:'This demo has ended'}).waitFor()
  assert.equal(await other.innerText('#unavailableAction'),'Start a new demo')
  await fits(other,'The ended demo')
  console.log('PASS an ended demo keeps unsent edits on screen and offers a new one')

  await first.bringToFront()
  await first.click('#signOut')
  await first.waitForSelector('#tryDemo')
  assert.equal(new URL(first.url()).hash,'')
  assert.equal(await first.innerText('#guestHeading'),'Try Relay now')
  await second.locator('#guestHeading').filter({hasText:'This demo has ended'}).waitFor()
  assert.equal((await (await first.request.get(new URL('/api/session',base).href)).json()).guest,null)
  console.log('PASS End demo returns both windows to the gate')
  assert.deepEqual(errors,[])
} finally { await browser.close() }
