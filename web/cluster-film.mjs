import ffmpeg from '@ffmpeg-installer/ffmpeg'
import {execFileSync} from 'node:child_process'
import {mkdir, mkdtemp} from 'node:fs/promises'
import assert from 'node:assert/strict'

// Compose captions outside the app. No editor pixels or account indicators are changed.
export async function film(browser) {
  await mkdir('evidence',{recursive:true})
  await mkdir('.local',{recursive:true})
  const dir=await mkdtemp('.local/cluster-')
  const stage=await browser.newPage({viewport:{width:1440,height:960}})
  await stage.setContent(`<!doctype html><meta charset="utf-8">
    <style>
      body {margin:0;color:#faf8f2;background:#242421;font-family:"Segoe UI",Arial,sans-serif}
      img {display:block;width:1440px;height:810px}
      section {display:grid;grid-template-columns:246px 1fr;height:145px;align-items:center;padding:0 40px;gap:32px}
      aside {border-right:1px solid #ffffff36;display:grid;gap:9px}
      b {font-size:15px;letter-spacing:2px;color:#ffab86;text-transform:uppercase}
      strong {font-variant-numeric:tabular-nums;font-size:30px;font-weight:600;letter-spacing:-.02em}
      small {font-size:18px;color:#cbc9c0;letter-spacing:0}
      h1 {margin:0 0 7px;font-size:32px;line-height:1.2;font-weight:600;letter-spacing:-.025em}
      p {margin:0;font-size:22px;color:#e3e1d9;line-height:1.35}
      footer {height:5px;background:#ffffff1a} div {height:100%;background:#ff7546}
    </style>
    <img alt=""><section><aside><b></b><strong><span></span><small> / 15</small></strong></aside>
      <article><h1></h1><p></p></article></section><footer><div></div></footer>`)
  let count=0
  return {
    async frame(page,label,title,detail) {
      // Only capture empty login forms or documents from the controlled synthetic run.
      assert(!await page.locator('input[type=password]').evaluateAll(inputs=>inputs.some(el=>el.value)))
      const source=await page.screenshot({animations:'disabled',caret:'hide'})
      await stage.evaluate(async ({png,label,title,detail,n})=>{
        const el=s=>document.querySelector(s)
        el('img').src='data:image/png;base64,'+png
        el('b').textContent=label
        el('span').textContent=String(n).padStart(2,'0')
        el('h1').textContent=title
        el('p').textContent=detail
        el('div').style.width=n/15*100+'%'
        await el('img').decode()
        if (el('article').offsetHeight>135) throw Error('Caption wraps beyond the stage')
      },{png:source.toString('base64'),label,title,detail,n:++count})
      await stage.screenshot({path:dir+'/'+count+'.png'})
      console.log('Frame '+count+' · '+title)
    },
    encode() {
      assert.equal(count,15)
      execFileSync(ffmpeg.path,[
        '-loglevel','error','-y','-framerate','1/6','-start_number','1','-i',dir+'/%d.png',
        '-an','-c:v','libx264','-preset','veryfast','-threads','2','-crf','15','-r','12',
        '-pix_fmt','yuv420p','-movflags','+faststart','evidence/Failover.mp4'
      ],{timeout:120_000,windowsHide:true})
    }
  }
}
