import { Editor } from '@tiptap/core'
import StarterKit from '@tiptap/starter-kit'
import Collaboration from '@tiptap/extension-collaboration'
import * as Y from 'yjs'
import { liveRoom } from './live.js'
import { identify, leave, profile, team } from './accounts.js'
import { draftJournal, encode, decode } from './drafts.js'

const $ = id => document.getElementById(id)
let account, auth, closeSidebar
const lock = (key, fn) => navigator.locks ? navigator.locks.request(key, fn) : fn()
let paused = false, writable = false, documents = [], active, busy = false, timer
let room, mode='connecting', announced=0, denied=false
const controls = [...document.querySelectorAll('#toolbar [data-cmd]')]
const status = (state, message) => {
  $('sync').dataset.state = state
  $('sync').textContent = message
}
function error(e) {
  status('error', 'Check sync')
  $('notice').textContent = e.message
}
async function request(path, method = 'GET', body, token) {
  if (paused) throw Error('Sync paused')
  const headers = auth ? {Authorization:auth} : {'X-Relay-Account':account}
  if (token) {
    headers[token.headerName] = token.token
    headers['Content-Type'] = 'application/json'
  }
  const res = await fetch('/api/' + path, {
    method, headers, body: JSON.stringify(body), cache:'no-store',
    credentials: !auth || token || path === 'csrf' ? 'same-origin' : 'omit',
    signal: AbortSignal.timeout(12000)
  })
  if (!res.ok) {
    if (!auth && res.status===401) leave()
    const message = {400:'Check the document length.', 401:'Sign-in failed. Use the LocalRelay launcher.',
      403:'Access denied. Reload to check your membership.',404:'This note is unavailable.',
      409:'Merging a newer revision…'}
    throw Object.assign(Error(message[res.status] || 'Unable to reach the workspace.'), {code:res.status})
  }
  if(res.status===204) return null
  const result=await res.json()
  if(res.headers.get('X-Relay-Sync')==='updates') result.incremental=true
  return result
}
// The CSRF session cookie is shared by tabs. Keep token acquisition and use together.
const write = (path, method, data) => lock('relay-write', async () =>
  request(path, method, data, await request('csrf')))

function extensions(doc) {
  return [StarterKit.configure({undoRedo:false, link:false, heading:{levels:[2]}}),
    Collaboration.configure({document:doc})]
}
function initial(title, html, clientID) {
  const doc = new Y.Doc()
  if (clientID !== undefined) doc.clientID = clientID
  doc.getMap('meta').set('title', title)
  const temp = new Editor({element:document.createElement('div'), extensions:extensions(doc)})
  temp.commands.setContent(html)
  const content = encode(doc)
  temp.destroy()
  doc.destroy()
  return {title, content}
}
// Every browser that opens the same plain-text note must create identical Yjs
// items, or merging two conversions repeats the text. Yjs identifies items by
// client ID and clock, so derive the ID from the source. Change the label if the
// editor schema changes. Later edits use the open document's own random ID.
function plainClientID(row) {
  let hash=0x811c9dc5
  for (const byte of new TextEncoder().encode(JSON.stringify(['relay-plain-1',row.id,row.title,row.content]))) {
    hash=Math.imul(hash^byte,0x01000193)
  }
  return hash>>>0
}
// The title lives inside the Yjs state, so a renamed copy must change it there.
function renamed(content, title) {
  if (!content.startsWith('y1:')) return content
  const doc = new Y.Doc()
  try {
    Y.applyUpdate(doc,decode(content))
    doc.getMap('meta').set('title',title)
    const result=encode(doc)
    if (result.length>100000) throw Error('This revision is too large to copy with a new title.')
    return result
  } finally { doc.destroy() }
}
const examples = [
  ['Packing list','<h2>In the camera bag</h2><ul><li>Two charged batteries</li><li>Wide lens and a rain cover</li><li>Field recorder and spare cards</li></ul>'],
  ['Location scouting','<h2>North shore</h2><p>Mark the trailhead before the light fades. The ridge casts a long shadow over the west bank.</p>'],
  ['Shot list','<h2>First light</h2><p>Begin with a wide frame of the water. Stay with the shot as the first boat crosses.</p><blockquote>Hold for ten seconds after the last ripple.</blockquote>'],
  ['Expedition brief','<p>We’re heading into the <strong>Dolomites</strong> for a three-day field study of light, water and the people who live between the peaks.</p><h2>What we’re looking for</h2><p>A quiet portrait of the valley, from the first boats on the lake to the last hikers coming down from the ridge.</p><ul><li><strong>Dawn</strong> — catch the reflection before the wind picks up.</li><li><strong>Midday</strong> — record conversations at the mountain hut.</li><li><strong>Dusk</strong> — follow the last light through the trees.</li></ul><blockquote>Leave room in the schedule for the unexpected.</blockquote>']
]
const icon = '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"><path d="M14 3H5v18h14V8zM14 3v6h5M8 13h8M8 17h5"/></svg>'
function list() {
  const root = $('docs')
  root.replaceChildren()
  for (const item of documents) {
    if (!item.title.toLowerCase().includes($('search').value.toLowerCase())) continue
    const button = document.createElement('button')
    button.className = 'doc' + (item.id === active?.id ? ' active' : '')
    button.innerHTML = icon + '<span></span>'
    button.lastChild.textContent = item.title
    button.onclick = () => navigate(item.id)
    root.append(button)
  }
  if (!root.childElementCount) root.textContent = 'No documents found'
}
function refreshTitle() {
  const name = active.doc.getMap('meta').get('title') || 'Untitled'
  if (document.activeElement !== $('title')) $('title').value = name
  $('crumb').textContent = name
  document.title = name + ' · Relay'
  const item = documents.find(x=>x.id === active.id)
  if (item) item.title = name
  list()
}
function details(editor) {
  const count = editor.getText().match(/\S+/g)?.length || 0
  $('stats').textContent = count + (count===1?' word':' words')+'  ·  '+ Math.max(1,Math.ceil(count/200))+' min read'
  for (const b of controls) {
    const k=b.dataset.cmd
    const marked = editor.isActive(({h2:'heading',bullet:'bulletList',quote:'blockquote'})[k]||k)
    b.classList.toggle('active', marked)
    b.setAttribute('aria-pressed',String(marked))
  }
}
function changed() {
  const a=active
  if (!writable || a.receiving) return
  a.dirty = true
  a.edits++
  try {
    a.journal.save(a.doc)
    if (a.storageFailed) $('notice').textContent=a.journal.warning()
    a.storageFailed=false
    if (paused || !navigator.onLine) status('offline','Saved locally')
    else status('saving','Saving…')
  } catch { a.storageFailed=true; error(Error('Draft storage unavailable. Keep this tab open.')) }
  // Batch a short burst, but keep publishing during continuous typing.
  a.firstKeyAt ??= performance.now()
  schedule(Math.min(180, Math.max(0, a.firstKeyAt+1200-performance.now())))
}
function mount(row) {
  let doc = new Y.Doc()
  const journal=draftJournal(account,row.id)
  if (row.content.startsWith('y1:')) Y.applyUpdate(doc,decode(row.content))
  else {
    const p = document.createElement('p')
    p.textContent = row.content
    Y.applyUpdate(doc,decode(initial(row.title,p.outerHTML,plainClientID(row)).content))
  }
  if (writable) doc=journal.recover(doc)
  const recovering=journal.hasPending()
  active = {doc,journal,recovering,id:row.id,version:row.version,committed:row.content,dirty:recovering,edits:0,receiving:true,incremental:row.incremental}
  $('notice').textContent=journal.warning()
  active.editor = new Editor({
    element:$('editor'), extensions:extensions(doc), editable:writable,
    editorProps:{attributes:{'aria-label':'Document body',spellcheck:'true'}},
    onTransaction:({editor})=>details(editor)
  })
  doc.on('update',changed)
  active.receiving=false
  $('title').readOnly=!writable
  controls.forEach(b=>b.disabled=!writable)
  $('newDoc').disabled=!writable
  $('account').disabled=false
  details(active.editor)
  refreshTitle()
  revision()
  $('history').disabled=false
  status(recovering?'saving':'saved',recovering?'Recovering…':writable?'Saved':'View only')
  room=liveRoom({
    account,
    editor: active.editor,
    roleChanged(role) {
      const allowed=role==='owner'||role==='editor'
      if (allowed===writable || denied) return
      writable=allowed
      active.editor.setEditable(allowed)
      $('title').readOnly=!allowed
      $('newDoc').disabled=!allowed
      controls.forEach(b=>b.disabled=!allowed)
      $('versions').close()
      $('teamDialog').close()
      if (!auth) document.querySelector('.profile-caption').textContent=role
      if (active.dirty && !allowed) {
        status('error','View only')
        $('notice').textContent='Write access changed. Your pending edits have not been shared. Copy them before leaving.'
      } else {
        status(active.dirty?'saving':'saved',active.dirty?'Saving…':allowed?'Saved':'View only')
        schedule(0)
      }
    },
    ticket:()=>request('documents/'+row.id+'/live-ticket'),
    transportChanged(state) {
      mode=state
      if (state==='poll' && !active.dirty) schedule(2000)
      if (state==='live' && !active.dirty) clearTimeout(timer)
    },
    versionChanged(version) {
      announced=Math.max(announced,version)
      if (announced>active.version && !busy) schedule(0)
    },
    accessLost() {
      if (!auth) request('me').catch(()=>{})
      denied=true
      writable=false
      clearTimeout(timer)
      active.editor.setEditable(false)
      $('title').readOnly=true
      controls.forEach(b=>b.disabled=true)
      for (const id of ['newDoc','history','demo','share','team']) $(id).disabled=true
      for (const modal of document.querySelectorAll('dialog[open]')) modal.close()
      $('versions').close()
      $('notice').classList.remove('recovered')
      error(Error('Access lost. Sync stopped. Any pending changes remain on this device.'))
    }
  })
  room.connect()
  if (recovering) schedule(0)
}
window.addEventListener('pagehide',()=>room?.stop())
window.addEventListener('hashchange',()=>{
  if (!active || location.hash==='#'+active.id) return
  if (active.dirty || paused) {
    history.replaceState(null,'','#'+active.id)
    $('notice').textContent='Reconnect and save your changes before opening a different link.'
  } else location.reload()
})
window.addEventListener('pageshow',e=>{if(e.persisted&&!paused&&!denied)room?.connect()})
window.addEventListener('offline',()=>{
  if (paused||denied) return
  room?.pause()
  status('offline',active?.dirty&&!active.storageFailed?'Saved locally':'Offline')
})
window.addEventListener('online',()=>{
  if (paused||denied) return
  room?.connect()
  schedule(0)
})
function revision() { $('revision').textContent='Revision '+active.version }
function schedule(ms) {
  clearTimeout(timer)
  if (!paused && !denied) timer=setTimeout(sync,ms)
}
// Keep a separate committed baseline. The editor may have received more local
// keystrokes while a save or a catch-up read was in flight.
async function pullUpdates(a,path) {
  const state=await request(path+'/updates?after='+a.version)
  if (state.version<=a.version || denied) return
  const baseline=new Y.Doc()
  try {
    Y.applyUpdate(baseline,decode(state.snapshot || a.committed))
    for (const update of state.updates) Y.applyUpdate(baseline,decode(update))
    const merged=encode(baseline)
    a.receiving=true
    try { Y.applyUpdate(a.doc,decode(merged)) } finally { a.receiving=false }
    a.committed=merged
    a.version=state.version
    refreshTitle()
    revision()
  } finally { baseline.destroy() }
}
async function sendUpdate(a,path,content,current) {
  if (!a.inflight) {
    const vector=Y.encodeStateVectorFromUpdate(decode(a.committed))
    const bytes=Y.diffUpdate(decode(content),vector)
    let raw=''
    for(let i=0;i<bytes.length;i+=8192) raw+=String.fromCharCode(...bytes.subarray(i,i+8192))
    a.inflight={body:{operationId:crypto.randomUUID(),update:'y1:'+btoa(raw)},edits:current,content,base:a.version}
  }
  const pending=a.inflight
  const receipt=await write(path+'/updates','POST',pending.body)
  if (receipt.version===pending.base+1 && pending.base===a.version) {
    a.version=receipt.version
    a.committed=pending.content
  } else if (receipt.version>a.version) {
    // A competing writer committed first. A receipt alone cannot tell us
    // what that writer changed. Rebuild the acknowledged head before clearing.
    await pullUpdates(a,path)
  }
  if (receipt.version>a.version) throw Error('Waiting for confirmation')
  a.inflight=null
  return pending.edits
}
async function sync() {
  if (busy || paused || !active || denied || (active.dirty && !writable)) return
  const a=active
  busy=true
  let next=null
  try {
    const path='documents/'+a.id
    // The SQL version predicate is authoritative. When our local base looks
    // current, try the write directly. A 409 forces a fresh read and merge.
    const shouldRead=(!a.dirty || a.needsRead || announced>a.version)
    if (a.incremental && shouldRead && !a.inflight) await pullUpdates(a,path)
    const remote=(!a.incremental && shouldRead) ? await request(path) : null
    if (paused || denied) return
    if (remote && remote.version>a.version) {
      if (!remote.content.startsWith('y1:')) throw Error('Incompatible document format. Reload before editing.')
      a.receiving=true
      try { Y.applyUpdate(a.doc,decode(remote.content)) } finally { a.receiving=false }
      a.version=remote.version
      a.committed=remote.content
      refreshTitle()
      revision()
    }
    if (a.dirty) {
      a.firstKeyAt=null
      a.needsRead=false
      let current=a.edits
      const content=encode(a.doc)
      if (content.length>100000) throw Error('Document too large to sync. Copy your work to a new note.')
      // A lost response or failed cleanup can leave an already committed
      // snapshot in the journal. A matching server read is sufficient proof.
      if (a.incremental && (content!==a.committed || a.inflight)) {
        current=await sendUpdate(a,path,content,current)
      } else if (content!==a.committed) {
        const saved=await write(path,'PUT',{title:a.doc.getMap('meta').get('title'),content,version:a.version})
        a.version=saved.version
        a.committed=saved.content
      }
      if (denied) return
      revision()
      if (current===a.edits) {
        a.dirty=false
        a.storageFailed=false
        a.journal.confirm()
        if (a.recovering) {
          a.recovering=false
          a.recoveredVersion=a.version
        }
      } else next=250
    }
    if (!paused && !denied) {
      if (!a.recoveredVersion) $('notice').textContent=a.storageFailed?'Keep this tab open until saved.':a.journal.warning()
      if (a.recoveredVersion && !$('notice').querySelector('button')) {
        $('notice').textContent='Offline draft recovered and saved in revision '+a.recoveredVersion+'. '+a.journal.warning()
        $('notice').classList.add('recovered')
        const review=document.createElement('button')
        review.textContent='Review changes'
        review.onclick=()=>$('history').click()
        $('notice').append(review)
        const dismiss=document.createElement('button')
        dismiss.textContent='Dismiss'
        dismiss.onclick=()=>{
          a.recoveredVersion=null
          $('notice').textContent=a.journal.warning()
          $('notice').classList.remove('recovered')
        }
        $('notice').append(dismiss)
      }
      status(a.dirty?'saving':'saved',a.dirty?'Saving…':writable?'Saved':'View only')
    }
  } catch(e) {
    if (!paused && !denied) {
      if (e.code===404 || e.code===401) return room.denied()
      if (e.code===409 && !a.incremental) { a.needsRead=true; status('saving','Merging…'); next=40 }
      else if (a.incremental && [400,409,413].includes(e.code)) {
        a.inflight=null
        error(Error('Update rejected. Your local draft is still pending. Check the document size or reload.'))
      }
      else if (e.code || e.name==='Error') { error(e); next=5000 }
      else {
        if (a.dirty) a.needsRead=true
        status('offline',a.dirty&&!a.storageFailed?'Saved locally':'Offline')
        next=2500
      }
    }
  } finally {
    busy=false
    // A newer commit can arrive mid-request. A notification from our own
    // write may also arrive before the PUT returns, so check the final version.
    if (next!==null) schedule(next)
    else if (announced>a.version) schedule(0)
    else if (mode!=='live') schedule(2000)
  }
}
async function navigate(id, user) {
  closeSidebar()
  if (id===active?.id && !user) return
  if (paused || active?.dirty) {
    $('notice').textContent='Reconnect and wait for your changes to save before switching.'
    if (!paused) schedule(0)
    return
  }
  if (user) sessionStorage.relayAccount=user
  history.replaceState(null,'','#'+id)
  location.reload()
}
$('title').oninput=()=>{
  if (!writable) return
  active.doc.getMap('meta').set('title',$('title').value.trim()||'Untitled')
  refreshTitle()
}
$('title').onblur=()=>{ if (active) $('title').value=active.doc.getMap('meta').get('title') }
$('title').onkeydown=e=>{if(e.key==='Enter')active.editor.commands.focus('start')}
$('search').oninput=list
$('newDoc').onclick=async()=>{
  if (!writable || paused || active?.dirty) return error(Error('Wait for your document to sync before creating another.'))
  $('newDoc').disabled=true
  try {
    const row=await write('documents','POST',initial('Untitled','<p></p>'))
    await navigate(row.id)
  } catch(e) { error(e) }
  finally { $('newDoc').disabled=false }
}
$('demo').onclick=()=>{
  if (active) active.recoveredVersion=null
  $('notice').classList.remove('recovered')
  paused=!paused
  if (paused) room?.pause()
  else room?.connect()
  $('demo').textContent=paused?'Reconnect':'Test offline'
  status(paused?'offline':'saving',paused?'Offline':'Syncing…')
  $('notice').textContent=paused?'Sync paused for this tab. Reconnect to merge edits.':''
  schedule(0)
}
for (const b of controls) {
  b.onmousedown=e=>e.preventDefault()
  b.onclick=()=>{
    if(!writable)return
    const chain=active.editor.chain().focus()
    const operations={bold:()=>chain.toggleBold(),italic:()=>chain.toggleItalic(),
      h2:()=>chain.toggleHeading({level:2}),bullet:()=>chain.toggleBulletList(),
      quote:()=>chain.toggleBlockquote(),undo:()=>chain.undo(),redo:()=>chain.redo()}
    operations[b.dataset.cmd]().run()
  }
}
$('share').onclick=async()=>{
  const modal=$('shareDialog'), link=$('documentLink')
  const peer=account==='sam'?'Alice':'Sam'
  const url=location.origin+'/'+location.hash
  $('openPeer').hidden=!auth
  $('openPeer').textContent='Open as '+peer
  $('openPeer').onclick=()=>{
    window.open('/?as='+peer.toLowerCase()+location.hash,'_blank','noopener')
    modal.close()
  }
  $('shareHeading').textContent=auth?'Open a second tab':'Share document'
  $('shareHelp').textContent=auth
    ? 'Edit the same document as '+peer+' in another tab. This demo link works on this computer while Relay is running.'
    : 'Only workspace members can open this link.'
  $('manualCopy').hidden=true
  $('copyDocument').textContent='Copy link'
  $('closeShare').onclick=()=>modal.close()
  link.onclick=()=>link.select()
  const copy=async()=>{
    try {
      await navigator.clipboard.writeText(url)
      if (modal.open) $('copyDocument').textContent='Copied'
      else if (!auth) $('notice').textContent='Link copied. Only workspace members can open it.'
    } catch {
      if (auth && !modal.open) return
      $('manualCopy').hidden=false
      link.value=url
      if (!modal.open) modal.showModal()
      link.select()
    }
  }
  $('copyDocument').onclick=copy
  if (auth) modal.showModal()
  else await copy()
}
async function start() {
  const identity=await identify()
  if (!identity) return
  account=identity.account
  if (identity.fixture) auth='Basic ' + btoa(account + ':' + account + '-local-only')
  if (auth && ['?as=sam','?as=alice'].includes(location.search)) {
    sessionStorage.relayAccount=new URLSearchParams(location.search).get('as')
    location.replace('/'+location.hash)
    return
  }
  closeSidebar=profile({...identity,write,unsaved:()=>paused || active?.dirty,
    switchTo:user=>navigate(active.id,user)})
  const me=await request('me')
  team(me,request,write)
  writable=me.role==='owner'||me.role==='editor'
  documents=await lock('relay-bootstrap',async()=>{
    const rows=await request('documents')
    if (!rows.length && writable) {
      for (const [name,html] of examples) rows.unshift(await write('documents','POST',initial(name,html)))
    }
    return rows
  })
  const id=location.hash.slice(1)||documents.find(x=>x.title==='Expedition brief')?.id||documents[0]?.id
  if (!id || !documents.some(x=>x.id===id)) throw Error('Document unavailable. Open the workspace home.')
  const row=await request('documents/'+id)
  history.replaceState(null,'','#'+id)
  mount(row)
}
function historyViewer() {
  const modal=$('versions'), rail=$('timeline'), message=$('historyMessage'), copy=$('copyVersion')
  let preview, snapshot, serial=0, endpoint, latest
  const date=new Intl.DateTimeFormat(undefined,{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit',second:'2-digit'})
  function reset() {
    serial++
    preview?.destroy()
    preview=null
    snapshot=null
    copy.disabled=true
    $('snapshotTitle').textContent=''
    $('byline').textContent=''
    $('preview').replaceChildren()
  }
  async function select(item,button) {
    reset()
    const current=serial
    rail.querySelector('.selected')?.classList.remove('selected')
    button.classList.add('selected')
    message.textContent='Loading revision…'
    try {
      const row=await request(endpoint+'/'+item.version)
      if (current!==serial) return
      $('snapshotTitle').textContent=row.title
      $('byline').textContent='Revision '+row.version+' · Saved by '+item.author+' · '+date.format(new Date(item.savedAt))
      if (row.content.startsWith('y1:')) {
        const doc=new Y.Doc()
        Y.applyUpdate(doc,decode(row.content))
        preview=new Editor({element:$('preview'),extensions:extensions(doc),editable:false})
      } else $('preview').textContent=row.content
      $('snapshot').scrollTop=0
      snapshot=row
      message.textContent=writable?'A copy leaves the original unchanged.':'Read-only access'
      copy.disabled=!writable || active.dirty
    } catch (e) {if (current===serial) message.textContent=e.message}
  }
  async function load(before) {
    const session=endpoint
    try {
      const entries=await request(endpoint+(before?'?before='+before:''))
      if (endpoint!==session || !modal.open) return
      if (!before) latest=entries[0]?.version
      for (const item of entries) {
        const button=document.createElement('button')
        button.dataset.version=item.version
        const name=document.createElement('strong')
        name.textContent='Revision '+item.version+(item.version===latest?'  ·  Latest':'')
        const info=document.createElement('span')
        info.textContent=item.author+'  ·  '+date.format(new Date(item.savedAt))
        button.append(name,info)
        button.onclick=()=>select(item,button)
        rail.append(button)
      }
      if(entries.length===30 && entries.at(-1).version>1) {
        const more=document.createElement('button')
        more.textContent='Load earlier versions'
        more.onclick=()=>{more.remove();load(entries.at(-1).version)}
        rail.append(more)
      }
      if(!before && entries.length) select(entries[0],rail.firstChild)
    } catch(e) {message.textContent=e.message}
  }
  $('history').onclick=()=>{
    endpoint='documents/'+active.id+'/revisions'
    rail.replaceChildren()
    copy.hidden=!writable
    message.textContent='Loading history…'
    modal.showModal()
    load()
  }
  $('closeHistory').onclick=()=>modal.close()
  modal.onclose=()=>{endpoint=null;reset()}
  copy.onclick=async()=>{
    if (!snapshot || !writable || active.dirty) return
    copy.disabled=true
    const prefix=snapshot.title.slice(0,160).replace(/[\uD800-\uDBFF]$/, '')
    const title=prefix+' (revision '+snapshot.version+')'
    try {
      const row=await write('documents','POST',{title,content:renamed(snapshot.content,title)})
      navigate(row.id)
    } catch(e) {message.textContent=e.message;copy.disabled=false}
  }
}
historyViewer()
start().catch(error)
