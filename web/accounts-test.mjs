import assert from 'node:assert/strict'
import {mkdir} from 'node:fs/promises'
import {randomUUID} from 'node:crypto'
import {chromium} from 'playwright-core'

const base=new URL(process.env.BASE_URL||'http://127.0.0.1:18743/')
assert(['http:','https:'].includes(base.protocol) &&
  ['localhost','127.0.0.1','[::1]'].includes(base.hostname),'Use a local Relay demo')
const username='reader_'+randomUUID().slice(0,8)
const browser=await chromium.launch({channel:'chrome'})
const profile=async()=> (await browser.newContext({viewport:{width:1366,height:850}})).newPage()

async function workspace(page,user,role) {
  await page.waitForSelector('#sync[data-state=saved]')
  await page.waitForSelector('#presence[data-mode=live]')
  await page.waitForSelector('#signOut')
  const me=await page.request.get(new URL('/api/me',base).href)
  assert.equal(me.status(),200)
  const body=await me.json()
  assert.equal(body.username,user)
  assert.equal(body.role,role)
}

async function redeem(url, invalid=false) {
  const page=await profile()
  // Keep the grant out of failed navigation diagnostics and screenshots.
  try { await page.goto(url) } catch { throw Error('Could not open invitation') }
  if (invalid) return page
  await page.waitForSelector('#joinIntro strong')
  assert.equal(await page.innerText('#joinIntro strong'),username)
  assert.match(await page.innerText('#joinIntro'),/alice invited you as a viewer/)
  await page.fill('#joinPassword',randomUUID())
  await page.click('#joinSubmit')
  return page
}

try {
  const owner=await profile()
  await mkdir('evidence',{recursive:true})
  await owner.goto(new URL('/?signin=1',base).href)
  await owner.waitForSelector('#loginSubmit')
  await owner.screenshot({path:'evidence/signin.png',animations:'disabled'})
  await owner.fill('#loginName','alice')
  await owner.fill('#loginPassword','alice-local-only')
  await owner.click('#loginSubmit')
  await workspace(owner,'alice','owner')
  await owner.click('#team')
  await owner.waitForSelector('#inviteName')
  await owner.waitForSelector('#members > div')
  await owner.screenshot({path:'evidence/team.png',animations:'disabled'})
  await owner.fill('#inviteName',username)
  await owner.check('#inviteRole [value=viewer]')
  await owner.click('#inviteSubmit')
  await owner.waitForFunction(()=>!!document.querySelector('#inviteLink')?.value)
  const url=await owner.inputValue('#inviteLink')
  assert.equal(new URL(url).origin,base.origin)

  const viewer=await redeem(url)
  await workspace(viewer,username,'viewer')
  assert.equal(await viewer.locator('#editor .tiptap').evaluate(el=>el.isContentEditable),false)
  assert.equal(await viewer.locator('#title').isEditable(),false)
  await viewer.click('#team')
  await viewer.locator('#members').getByText(username,{exact:false}).first().waitFor()
  for (const id of ['inviteName','inviteRole','inviteSubmit','inviteLink']) {
    assert.equal(await viewer.isVisible('#'+id),false)
  }
  console.log('PASS independent account sessions, owner invite, read-only viewer and restricted team controls')
  await viewer.keyboard.press('Escape')
  // Use an independent page without the app's navigation or logout handlers.
  // Only a server-side close can shut down this connection.
  const probe=await viewer.context().newPage()
  await probe.goto(new URL('/api/session',base).href)
  await probe.evaluate(async id=>{
    async function ticket() {
      const res=await fetch('/api/documents/'+id+'/live-ticket')
      return (await res.json()).ticket
    }
    const url=new URL('/live',location.href)
    url.protocol=location.protocol==='https:'?'wss:':'ws:'
    const connect=grant=>new WebSocket(url,['relay.v1','ticket.'+grant])
    const reserved=await ticket()
    window.tryReserved=()=>new Promise(resolve=>{
      const socket=connect(reserved)
      socket.onopen=()=>resolve(true)
      socket.onclose=()=>resolve(false)
    })
    const current=connect(await ticket())
    await new Promise((resolve,reject)=>{
      current.onmessage=()=>resolve()
      current.onclose=e=>{window.closeCode=e.code;reject(Error('Socket closed before first state'))}
      setTimeout(()=>reject(Error('No state received')),8000)
    })
  },new URL(viewer.url()).hash.slice(1))
  await viewer.click('#signOut')
  await viewer.waitForSelector('#loginSubmit')
  await probe.waitForFunction(()=>window.closeCode!==undefined,null,{timeout:5000})
  const code=await probe.evaluate(()=>window.closeCode)
  assert([1000,1001,1008].includes(code),'Unexpected logout close code '+code)
  assert.equal(await probe.evaluate(()=>window.tryReserved()),false)
  console.log('PASS server closed open socket on logout ('+code+'), outstanding ticket rejected')
  assert.equal((await viewer.request.get(new URL('/api/me',base).href)).status(),401)
  await workspace(owner,'alice','owner')
  const replay=await redeem(url,true)
  await replay.waitForSelector('#authError')
  assert((await replay.innerText('#authError')).trim().length>0)
  assert.equal((await replay.request.get(new URL('/api/me',base).href)).status(),401)
  console.log('PASS viewer logout leaves owner signed in, replay rejected in a fresh browser')

  const editor='writer_'+randomUUID().slice(0,8)
  await owner.fill('#inviteName',editor)
  await owner.check('#inviteRole [value=editor]')
  await owner.click('#inviteSubmit')
  await owner.waitForFunction(()=>!!document.querySelector('#inviteLink')?.value)
  const invite=await owner.inputValue('#inviteLink')
  await owner.click('#closeTeam')
  // Two independent cookie jars compete for the same link. Get CSRF tokens
  // ahead of time so the two claims can be sent together.
  const clients=[viewer,replay]
  const claims=await Promise.all(clients.map(async page=>{
    const csrf=await (await page.request.get(new URL('/api/csrf',base).href)).json()
    const password=randomUUID()
    return {page,password,accept:()=>page.request.post(new URL('/api/invitations/accept',base).href,{
      headers:{[csrf.headerName]:csrf.token},
      data:{token:new URL(invite).hash.slice(8),password}
    })}
  }))
  const results=await Promise.all(claims.map(c=>c.accept().then(r=>r.status())))
  assert.deepEqual([...results].sort(),[201,400])
  const {page:writer,password}=claims[results.indexOf(201)]
  await writer.goto(new URL('/?signin=1',base).href)
  await writer.fill('#loginName',editor)
  await writer.fill('#loginPassword',password)
  await writer.click('#loginSubmit')
  await workspace(writer,editor,'editor')
  assert.equal(await writer.locator('#editor .tiptap').evaluate(el=>el.isContentEditable),true)
  await writer.click('#newDoc')
  await writer.waitForSelector('#title:focus:placeholder-shown')
  await writer.fill('#title','Field recording log')
  await writer.locator('#title').blur()
  await writer.waitForSelector('#sync[data-state=saved]')
  const reader=await owner.context().newPage()
  await reader.goto(writer.url())
  await workspace(reader,'alice','owner')
  assert.equal(await reader.inputValue('#title'),'Field recording log')
  console.log('PASS two simultaneous invitation claims yielded one account and one rejection, editor saved a document readable by owner')
} finally {
  await browser.close()
}
