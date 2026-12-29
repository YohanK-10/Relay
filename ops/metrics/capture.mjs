import {chromium} from 'playwright-core'
import {readFile} from 'node:fs/promises'
import assert from 'node:assert/strict'

const dashboard=JSON.parse(await readFile(new URL('./dashboards/relay.json',import.meta.url)))
const browser=await chromium.launch({channel:'chrome'})
try {
  const page=await browser.newPage({viewport:{width:1600,height:1250}})
  const failures=[]
  page.on('response',res=>{
    if (res.url().includes('/api/ds/query') && !res.ok()) failures.push(res.status())
  })
  await page.goto('http://127.0.0.1:13000/d/relay-overview/relay-collaboration-health?from=now-10m&to=now&kiosk')
  for(const panel of dashboard.panels) await page.getByText(panel.title,{exact:true}).first().waitFor({timeout:20000})
  await page.waitForFunction(()=>document.querySelectorAll('canvas').length>=6)
  await page.waitForTimeout(1500)
  assert.deepEqual(failures,[])
  await page.screenshot({path:'evidence/dashboard.png',animations:'disabled'})
  console.log('PASS rendered',dashboard.panels.length,'Grafana panels')
} finally { await browser.close() }
