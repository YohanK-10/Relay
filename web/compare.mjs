import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import os from 'node:os'
import { setTimeout as pause } from 'node:timers/promises'
import { chromium } from 'playwright-core'

const base = new URL(process.env.BASE_URL || 'http://127.0.0.1:18743/')
assert(['localhost', '127.0.0.1', '[::1]'].includes(base.hostname), 'Use the local demo only')
const seed = 20261227
let state = seed
const pauses = Array.from({length: 10}, () => {
  state = (Math.imul(state, 1664525) + 1013904223) >>> 0
  return Math.floor(state / 2 ** 32 * 1900)
})
const report = {
  startedAt: new Date().toISOString(),
  environment: { os: os.platform(), release: os.release(), arch: os.arch(), node: process.version,
    cpu: os.cpus()[0].model, logicalCpus: os.cpus().length, ramGiB: Math.round(os.totalmem() / 2 ** 30) },
  workload: 'Loopback. Fresh blank document per mode. Alice appends one marker at a time, Sam observes in another Chrome context. Identical pauses after each completed change.',
  metric: 'Milliseconds from browser input event to first visible peer DOM mutation, using performance.timeOrigin + performance.now(). Includes save debounce. Excludes GPU paint.',
  counting: 'Document GETs during measured samples including pauses, excluding setup and warm-up. Median of middle pair, nearest-rank p95 (maximum for ten samples).',
  seed, warmupChanges: 1, plannedChanges: pauses.length, errors: [], runs: []
}
const selector = '#editor .tiptap'
const ready = async (p, mode) => {
  await p.waitForSelector('#sync[data-state=saved]')
  await p.waitForSelector('#presence[data-mode=' + mode + ']', {state:'attached'})
}

// Both timestamps originate inside the browser. Playwright polling frequency and
// the order in which the test runner reads the results do not set either time.
async function observe(page, writer) {
  await page.evaluate(({selector,writer}) => {
    const root = document.querySelector(selector)
    window.samples = {}
    const record = () => {
      if (!root.getClientRects().length) return
      for (const token of root.innerText.match(/step-\d+\./g) || []) {
        window.samples[token] ??= performance.timeOrigin + performance.now()
      }
    }
    if (writer) root.addEventListener('input', record, true)
    else new MutationObserver(record).observe(root, {childList:true, characterData:true, subtree:true})
  }, {selector,writer})
}

async function compare(browser, mode) {
  const run = {mode, documentGets:{alice:0,sam:0}, samples:[], errors:[]}
  report.runs.push(run)
  let measuring = false, started
  const pages = []
  async function open(user,url) {
    const page = await browser.newPage()
    pages.push(page)
    page.setDefaultTimeout(15000)
    page.on('pageerror', e => run.errors.push(user + ': ' + e.message))
    page.on('request', req => {
      if (measuring && req.method()==='GET' && new URL(req.url()).pathname === '/api/documents/'+run.documentId) {
        run.documentGets[user]++
      }
    })
    await page.addInitScript(({user,mode}) => {
      sessionStorage.relayAccount=user
      sessionStorage.relayTransport=mode
    }, {user,mode})
    await page.goto(url)
    await ready(page, mode)
    return page
  }
  try {
    const alice = await open('alice', base.href)
    const previous = alice.url()
    await alice.click('#newDoc')
    await alice.waitForURL(u => u.href !== previous && !!u.hash)
    await alice.waitForFunction(() => document.querySelector('#title')?.value === 'Untitled')
    await ready(alice,mode)
    run.documentId = new URL(alice.url()).hash.slice(1)
    const sam = await open('sam',alice.url())
    await Promise.all([observe(alice,true), observe(sam,false)])
    await alice.click(selector)
    const modeOf = p => p.getAttribute('#presence','data-mode')
    for (const [i,delay] of [0,...pauses].entries()) {
      if (i===1) { started=performance.now(); measuring=true }
      const token = 'step-'+i+'.'
      const sample = {token, delayMs:delay}
      if (!i) run.warmup=sample
      else run.samples.push(sample)
      await pause(delay)
      assert.equal(await modeOf(alice),mode)
      assert.equal(await modeOf(sam),mode)
      await alice.keyboard.insertText(token+' ')
      await sam.waitForFunction(t => !!window.samples[t],token)
      sample.inputMs = await alice.evaluate(t=>window.samples[t],token)
      sample.peerMs = await sam.evaluate(t=>window.samples[t],token)
      assert(sample.inputMs && sample.peerMs >= sample.inputMs, 'Missing or invalid event timestamps')
      sample.latencyMs = Math.round((sample.peerMs-sample.inputMs)*10)/10
      assert.equal(await modeOf(sam),mode)
      await alice.waitForSelector('#sync[data-state=saved]')
    }
    measuring=false
    run.durationMs=Math.round(performance.now()-started)
    assert.equal(await sam.innerText(selector),await alice.innerText(selector))
    const sorted=run.samples.map(s=>s.latencyMs).sort((a,b)=>a-b)
    run.medianMs=Math.round((sorted[4]+sorted[5])*5)/10
    run.p95Ms=sorted[Math.ceil(0.95*sorted.length)-1]
  } catch(e) {
    run.errors.push(e.message)
  } finally {
    measuring=false
    if (started && !run.durationMs) run.durationMs=Math.round(performance.now()-started)
    await Promise.all(pages.map(page=>page.close()))
    console.log(JSON.stringify(run))
  }
}

let browser
try {
  browser=await chromium.launch({channel:'chrome',headless:true})
  report.environment.chrome=browser.version()
  for (const mode of ['poll','live']) await compare(browser,mode)
} catch(e) {
  report.errors.push(e.message)
} finally {
  await browser?.close()
  report.errorCount=report.errors.length+report.runs.reduce((n,r)=>n+r.errors.length,0)
  report.finishedAt=new Date().toISOString()
  await mkdir('evidence',{recursive:true})
  await writeFile('evidence/comparison.json',JSON.stringify(report,null,2)+'\n')
  if (report.errorCount) process.exitCode=1
}
