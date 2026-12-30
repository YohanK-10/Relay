// Run first in BrowserSuite against its fresh, disposable workspace.
import assert from 'node:assert/strict'
import {chromium} from 'playwright-core'

const base=new URL(process.env.BASE_URL)
assert(['localhost','127.0.0.1','[::1]'].includes(base.hostname))
const browser=await chromium.launch({channel:'chrome'})
try {
  const pages=await Promise.all(Array.from({length:4},()=>browser.newPage()))
  let release, waiting=0
  const gate=new Promise(resolve=>{release=resolve})
  const results=await Promise.all(pages.map(async page=>{
    // Independent profiles cannot coordinate via navigator.locks. Ensure
    // every page sees an empty workspace before allowing any insert.
    await page.route('**/api/documents/initialize',async route=>{
      if (++waiting===pages.length) release()
      await gate
      await route.continue()
    })
    await page.goto(base.href)
    await page.waitForSelector('#sync[data-state=saved]',{timeout:25000})
    return page.locator('.doc').evaluateAll(nodes=>nodes.map(n=>[n.dataset.key,n.title]))
  }))
  assert.equal(waiting,pages.length)
  for (const rows of results) {
    assert.deepEqual(rows,results[0])
    assert.deepEqual(rows.map(row=>row[1]).sort(),
      ['Expedition brief','Location scouting','Packing list','Shot list'])
  }
  console.log('PASS four independent first opens share exactly four sample documents')
} finally { await browser.close() }
