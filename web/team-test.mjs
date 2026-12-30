import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdir} from 'node:fs/promises'
import {chromium} from 'playwright-core'

const base=new URL(process.env.BASE_URL||'http://127.0.0.1:18743/')
assert(['http:','https:'].includes(base.protocol) &&
  ['localhost','127.0.0.1','[::1]'].includes(base.hostname),'Use disposable LocalRelay')
const username='field_'+randomUUID().slice(0,8)
const password=randomUUID()
const browser=await chromium.launch({channel:'chrome'})
const errors=[]
async function profile() {
  const page=await browser.newPage({viewport:{width:1366,height:850},baseURL:base.href})
  page.setDefaultTimeout(20000)
  page.on('pageerror',e=>errors.push(e.name))
  return page
}
async function post(page,path,data,expected) {
  const csrf=await (await page.request.get('/api/csrf')).json()
  const res=await page.request.post('/api/'+path,{data,headers:{[csrf.headerName]:csrf.token}})
  assert.equal(res.status(),expected,path)
  return expected===201 ? res.json():null
}
async function login(page,user,secret,hash='') {
  await page.goto('/?signin=1'+hash)
  await page.fill('#loginName',user)
  await page.fill('#loginPassword',secret)
  await page.click('#loginSubmit')
  await page.waitForSelector('#sync[data-state=saved]')
  await page.waitForSelector('#presence[data-mode=live]')
}
async function editable(page,allowed) {
  await page.waitForFunction(value=>{
    const editor=document.querySelector('#editor .tiptap')
    return editor && editor.isContentEditable===value && document.querySelector('#title').readOnly===!value
  },allowed)
}
try {
  const owner=await profile(), member=await profile()
  const mode=await (await owner.request.get('/api/session')).json()
  assert.equal(mode.demo,true,'This scenario uses LocalRelay fixture logins')
  await login(owner,'alice','alice-local-only')
  const {token}=await post(owner,'invitations',{username,role:'editor'},201)
  await post(member,'invitations/accept',{token,password},201)
  await login(member,username,password,new URL(owner.url()).hash)
  await editable(member,true)
  const path='/api/documents/'+new URL(member.url()).hash.slice(1)
  await member.click('#team')
  await member.waitForSelector('#members > div')
  assert.equal(await member.locator('#members button').count(),0)
  await member.click('#closeTeam')

  await owner.click('#team')
  const row=owner.locator('#members > div[data-username="'+username+'"]')
  const manage=row.locator('button')
  await manage.waitFor()
  assert.equal(await owner.locator('#members [data-username="alice"] button').count(),0)
  assert.equal(await owner.locator('#members [data-username="sam"] button').count(),0)
  await manage.click()
  await owner.check('#accessRole [value=viewer]')
  await mkdir('evidence',{recursive:true})
  await owner.screenshot({path:'evidence/manage-access.png',animations:'disabled'})
  await owner.click('#saveAccess')
  await owner.locator('#accessDialog').waitFor({state:'hidden'})
  await editable(member,false)
  await post(member,'documents',{title:'Restricted',content:'Should not save'},403)
  assert.equal((await member.request.get(path)).status(),200)
  console.log('PASS owner downgrade changes a live editor to read-only and the old session cannot write')

  await owner.setViewportSize({width:390,height:844})
  await manage.click()
  assert(await owner.isChecked('#accessRole [value=viewer]'))
  assert(await owner.locator('#accessDialog').evaluate(el=>el.clientWidth>=el.scrollWidth))
  await owner.check('#accessRole [value=editor]')
  await owner.click('#saveAccess')
  await owner.locator('#accessDialog').waitFor({state:'hidden'})
  await editable(member,true)
  await manage.click()
  await owner.click('#removeAccess')
  await owner.click('#cancelAccess')
  assert.equal((await member.request.get(path)).status(),200)
  await manage.click()
  await owner.click('#removeAccess')
  await owner.click('#saveAccess')
  await owner.locator('#accessDialog').waitFor({state:'hidden'})
  await owner.locator('#teamStatus').filter({hasText:'no longer has access'}).waitFor()
  await member.waitForSelector('#presence[data-mode=denied]',{state:'attached'})
  await member.locator('#unavailableHeading').filter({hasText:'no longer have workspace access'}).waitFor()
  await editable(member,false)
  assert.equal((await member.request.get(path)).status(),404)
  assert.equal((await member.request.get(path+'/live-ticket')).status(),404)
  assert.equal((await owner.request.get(path)).status(),200)
  assert.deepEqual(errors,[])
  console.log('PASS mobile promotion, cancelled removal and confirmed removal on an open document')
} finally { await browser.close() }
