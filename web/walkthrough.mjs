import {chromium} from 'playwright-core'
import ffmpeg from '@ffmpeg-installer/ffmpeg'
import {execFileSync} from 'node:child_process'
import {mkdir} from 'node:fs/promises'
import assert from 'node:assert/strict'
const dir='.local/frames'
await mkdir(dir,{recursive:true})
await mkdir('evidence',{recursive:true})
const browser=await chromium.launch({channel:'chrome'})
const home='http://127.0.0.1:18743/'
let count=0
async function open(url,user) {
  const page=await browser.newPage({viewport:{width:1440,height:960}})
  await page.addInitScript(u=>sessionStorage.relayAccount=u,user)
  await page.goto(url)
  await saved(page)
  return page
}
const saved=p=>p.waitForSelector('#sync[data-state=saved]')
async function shot(p,caption) {
  await p.evaluate(([caption,n])=>{
    document.getElementById('overlay')?.remove()
    const bar=document.createElement('div')
    bar.id='overlay'
    bar.style.cssText='position:fixed;bottom:40px;left:50%;transform:translateX(-50%);background:#22221f;color:#fff;padding:19px 28px;border-radius:13px;font:500 22px Segoe UI;box-shadow:0 6px 26px #0002;white-space:nowrap;z-index:100'
    const step=document.createElement('strong')
    step.style.cssText='font-size:17px;color:#ff9b72;margin-right:20px;letter-spacing:1px'
    step.textContent='0'+n+' / 06'
    bar.append(step,caption)
    document.body.append(bar)
  },[caption,++count])
  await p.screenshot({path:dir+'/'+count+'.png',animations:'disabled'})
}
async function add(p,text) {
  await p.click('.tiptap')
  await p.keyboard.press('Control+End')
  await p.keyboard.press('Enter')
  await p.keyboard.insertText(text)
  await p.locator('.tiptap').filter({hasText:text}).waitFor()
  await p.evaluate(()=>document.activeElement.blur())
}
try {
  const a=await open(home,'alice')
  await a.locator('.doc').filter({hasText:'Expedition brief'}).first().click()
  await a.waitForFunction(()=>document.querySelector('#title').value==='Expedition brief')
  await saved(a)
  await a.screenshot({path:'evidence/relay.png',animations:'disabled'})
  await shot(a,'Relay   /   One field journal, two writers and a lost connection.')
  await a.locator('.doc').filter({hasText:'Location scouting'}).first().click()
  await a.waitForFunction(()=>document.querySelector('#title').value==='Location scouting')
  await saved(a)
  const b=await open(a.url(),'sam')
  const edits=['Alice — Meet at the boathouse at sunrise.','Sam — Bring a tripod for the ridge shot.']
  if(process.env.RESUME_VIEWER==='1') {
    count=5
    for (const edit of edits) assert((await a.innerText('.tiptap')).includes(edit))
  } else {
  for (const edit of edits) assert(!(await a.innerText('.tiptap')).includes(edit),'Use a fresh disposable workspace')
  await a.click('#presence')
  await a.click('#demo')
  await add(a,edits[0])
  await shot(a,'Alice pauses sync and adds a meeting point offline.')
  await add(b,edits[1])
  await saved(b)
  assert(!(await b.innerText('.tiptap')).includes(edits[0]))
  await shot(b,'Sam saves a camera note to PostgreSQL while Alice is offline.')
  await a.click('#reconnect')
  for (const [i,page] of [a,b].entries()) {
    for(const text of edits) await page.locator('.tiptap').filter({hasText:text}).waitFor()
    await saved(page)
    await shot(page,i?'Sam sees the same merged document.':'Alice reconnects. Yjs merges the two edits.')
  }
  assert.equal(await a.innerText('.tiptap'),await b.innerText('.tiptap'))
  }
  const v=await open(a.url(),'eve')
  assert.equal(await a.innerText('.tiptap'),await v.innerText('.tiptap'))
  assert.equal(await v.locator('#account').getAttribute('value'),'eve')
  assert.equal(await v.locator('.tiptap').evaluate(el=>el.isContentEditable),false)
  assert.equal(await v.locator('#title').isEditable(),false)
  await shot(v,'A fresh browser loads both edits with read-only access.')
} finally { await browser.close() }
execFileSync(ffmpeg.path,['-loglevel','error','-y','-framerate','1/4','-i',dir+'/%d.png','-c:v','libx264','-preset','veryfast','-threads','2','-crf','15','-r','12','-pix_fmt','yuv420p','-movflags','+faststart','evidence/Relay.mp4'])
console.log('Verified six steps, created a 24-second silent walkthrough.')
