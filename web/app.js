import { Editor } from '@tiptap/core'
import StarterKit from '@tiptap/starter-kit'
import Collaboration from '@tiptap/extension-collaboration'
import {yUndoPluginKey} from '@tiptap/y-tiptap'
import * as Y from 'yjs'
import { liveRoom } from './live.js'
import { links, openLink, editLink, pasteHtml, pasteText } from './formatting.js'
import { compareText, versionGroups } from './versions.js'
import { identify, leave, newDemo, profile, team } from './accounts.js'
import { draftJournal, encode, decode } from './drafts.js'
import { library } from './library.js'
import { installShell, rememberTab, resumeTab, forgetTab } from './offline.js'

const $ = id => document.getElementById(id)
// auth is set only for the local fixtures. A demo visitor signs in with a cookie.
let account, auth, guest, closeSidebar, openTeam, workspaceRole
const lock = (key, fn) => navigator.locks ? navigator.locks.request(key, fn) : fn()
let paused = false, writable = false, documents = [], active, busy = false, timer
let room, mode='connecting', announced=0, denied=false
let pendingNavigation
const controls = [...document.querySelectorAll('#toolbar [data-cmd]')]
const status = (state, message) => {
  $('sync').dataset.state = state
  $('sync').textContent = message
}
function error(e) {
  pendingNavigation=null
  status('error', active?.dirty?'Not saved':'Action failed')
  $('notice').textContent = e.message
}
function isOffline() { return paused || !navigator.onLine }
function updateControls() {
  const offline=isOffline()
  document.body.classList.toggle('offline',offline)
  $('newDoc').hidden=!writable
  $('newDoc').disabled=!writable || offline
  $('toolbar').hidden=!writable
  $('readOnly').hidden=writable || !active || denied
  $('docs').inert=offline
  $('trashToggle').disabled=offline
  $('docs').setAttribute('aria-disabled',String(offline))
  for (const id of ['team','share','history','account','signOut']) $(id).disabled=offline || denied
  $('signIn').inert=offline
  $('demo').hidden=!(auth || guest) || !navigator.onLine || denied
  $('guestPeer').disabled=!navigator.onLine
  $('demo').textContent=paused?'Reconnect':'Test offline'
  $('reconnect').hidden=!paused || !navigator.onLine
  $('offlineInfo').hidden=!offline || denied
  $('offlineText').textContent=!active?'Reconnect to open or create documents.':active.storageFailed
    ? 'Offline. Keep this tab open until you reconnect.'
    : writable?'Offline. Edits stay on this device until you reconnect. Opening or creating documents needs a connection.'
      :'Offline. Reconnect to open another document.'
}
function openTeammate() {
  window.open((account===guest.partner?'/':'/?as=teammate')+location.hash,'_blank','noopener')
}
function guestBar() {
  if (!guest) return
  const second=account===guest.partner
  const end=document.createElement('time')
  end.dateTime=guest.expiresAt
  end.textContent=new Intl.DateTimeFormat(undefined,{timeStyle:'short'}).format(new Date(guest.expiresAt))
  $('guestText').textContent=(second?'You’re the teammate in this private demo workspace.':'Private demo workspace.')+' It will be deleted at '
  $('guestText').append(end,'.')
  $('guestPeer').textContent=second?'Open as guest':'Open as teammate'
  $('guestPeer').onclick=openTeammate
  $('guestBar').hidden=false
}
// Keep the editor on screen. The draft can never be sent, so copying it is the only way to keep it.
function demoEndedUnsaved(message='This demo has ended.') {
  $('guestBar').hidden=true
  $('signOut').disabled=true
  error(Error(message+' Copy your unsent edits before leaving.'))
  const again=document.createElement('button')
  again.textContent='Start a new demo'
  again.onclick=()=>newDemo(again,demoEndedUnsaved)
  $('notice').append(again)
}
function unavailable(reason) {
  const removed=reason==='removed', empty=reason==='empty', offline=reason==='offline'
  const screen=$('unavailable')
  document.body.classList.remove('booting')
  document.body.classList.add('unavailable')
  screen.hidden=false
  $('unavailableHeading').textContent=removed?'You no longer have workspace access':empty?'No documents yet':'This document isn’t available'
  $('unavailableDetail').textContent=removed?'Ask the workspace owner for access or sign in with another account.':
    empty?(writable?'Create the first document for your team.':'Your team hasn’t shared any documents yet.'):
    'The link may be incorrect, or someone may have moved this document to the trash.'
  const action=$('unavailableAction')
  if (removed && guest) {
    $('sidebar').hidden=true
    $('menu').hidden=true
    $('guestBar').hidden=true
    $('notice').textContent=''
    $('unavailableHeading').textContent='This demo has ended'
    $('unavailableDetail').textContent='Its workspace was temporary and is no longer available. You can start again with a new one.'
    action.textContent='Start a new demo'
    action.onclick=()=>newDemo(action,message=>{ $('notice').textContent=message })
    $('unavailableHeading').focus()
    return
  }
  if (offline) {
    $('sidebar').hidden=true
    $('menu').hidden=true
    $('unavailableHeading').textContent='You’re offline'
    $('unavailableDetail').textContent='Reconnect to open this document. Relay will check for saved drafts when you return.'
    action.textContent='Try again'
    action.onclick=()=>location.reload()
    window.addEventListener('online',()=>location.reload(),{once:true})
    return
  }
  action.textContent=removed?'Sign out':empty?(writable?'New document':'Refresh'):'Back to workspace'
  action.onclick=()=>{
    if (removed && auth) location.assign('/?signin=1')
    else if (removed) $('signOut').click()
    else if (empty && writable) $('newDoc').click()
    else location.assign('/')
  }
  if (removed) {
    $('sidebar').hidden=true
    $('menu').hidden=true
    $('signOut').disabled=false
  } else {
    updateControls()
    if (!active) list()
  }
  $('unavailableHeading').focus()
}
const demoEnded = e => Boolean(guest) && (e.code===401 || e.code===403)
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
    if (!auth && !guest && res.status===401) leave()
    const message = {400:'Check the document length.', 401:'Sign-in failed. Use the LocalRelay launcher.',
      403:'Access denied. Reload to check your membership.',404:'This note is unavailable.',
      409:'Merging a newer version…',429:'Too many requests. Wait a minute and try again.'}
    if (guest) message[401]=message[403]='This demo has ended.'
    // A demo also has a document limit, which waiting does not clear.
    if (guest && path==='documents' && method==='POST') message[429]='Too many documents or requests for one demo. Use an existing document, or wait a minute and try again.'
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

const restoreOrigin=Symbol('restore')
function extensions(doc) {
  return [StarterKit.configure({undoRedo:false, link:links, heading:{levels:[1,2]}}),
    Collaboration.configure({document:doc,yUndoOptions:{trackedOrigins:[restoreOrigin]}})]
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
    if (result.length>100000) throw Error('This version is too large to copy with a new title.')
    return result
  } finally { doc.destroy() }
}
const examples = [
  ['Packing list','<h2>In the camera bag</h2><ul><li>Two charged batteries</li><li>Wide lens and a rain cover</li><li>Field recorder and spare cards</li></ul>'],
  ['Location scouting','<h2>North shore</h2><p>Mark the trailhead before the light fades. The ridge casts a long shadow over the west bank.</p>'],
  ['Shot list','<h2>First light</h2><p>Begin with a wide frame of the water. Stay with the shot as the first boat crosses.</p><blockquote>Hold for ten seconds after the last ripple.</blockquote>'],
  ['Expedition brief','<p>We’re heading into the <strong>Dolomites</strong> for a three-day field study of light, water and the people who live between the peaks.</p><h2>What we’re looking for</h2><p>A quiet portrait of the valley, from the first boats on the lake to the last hikers coming down from the ridge.</p><ul><li><strong>Dawn</strong> — catch the reflection before the wind picks up.</li><li><strong>Midday</strong> — record conversations at the mountain hut.</li><li><strong>Dusk</strong> — follow the last light through the trees.</li></ul><blockquote>Leave room in the schedule for the unexpected.</blockquote>']
]
const shelf=library({request,write,navigate,renamed,state:()=>({active,writable,closeSidebar}),offline:isOffline})
function list() { shelf.render() }
function refreshTitle() {
  const name = active.doc.getMap('meta').get('title') || 'Untitled'
  if (document.activeElement !== $('title')) $('title').value = name==='Untitled'?'':name
  $('crumb').textContent = name
  document.title = name + ' · Relay'
  list()
}
function details(editor) {
  $('editor').classList.toggle('empty',editor.isEmpty)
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
  if (isOffline()) updateControls()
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
  active.originalTitle=row.title
  $('notice').textContent=journal.warning()
  active.editor = new Editor({
    element:$('editor'), extensions:extensions(doc), editable:writable,
    editorProps:{
      attributes:{'aria-label':'Document body',spellcheck:'true'},
      handleClick:openLink, transformPastedHTML:pasteHtml, transformPastedText:pasteText
    },
    onTransaction:({editor})=>details(editor)
  })
  // Only the restoring editor tracks this action. Remote updates keep their
  // normal untracked origin. Undo and redo must move title and body together.
  active.undo=yUndoPluginKey.getState(active.editor.state).undoManager
  active.undo.addToScope(doc.getMap('meta'))
  doc.getMap('meta').observe((event,transaction)=>{
    if (transaction.origin===active.undo && event.keysChanged.has('title')) refreshTitle()
  })
  doc.on('update',changed)
  active.receiving=false
  $('title').readOnly=!writable
  controls.forEach(b=>b.disabled=!writable)
  updateControls()
  details(active.editor)
  refreshTitle()
  revision()
  if (sessionStorage.relayNewDocument===row.id) {
    delete sessionStorage.relayNewDocument
    if (writable) $('title').focus()
  }
  status(recovering?'saving':'saved',recovering?'Recovering…':writable?'Saved':'View only')
  room=liveRoom({
    account,
    editor: active.editor,
    roleChanged(role) {
      workspaceRole=role
      const allowed=role==='owner'||role==='editor'
      if (allowed===writable || denied) return
      writable=allowed
      if (!allowed) pendingNavigation=null
      active.editor.setEditable(allowed)
      list()
      $('docActions').close()
      $('title').readOnly=!allowed
      updateControls()
      $('linkDialog').close()
      controls.forEach(b=>b.disabled=!allowed)
      $('versions').close()
      $('restorePrompt').close()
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
      denied=true
      forgetTab()
      pendingNavigation=null
      writable=false
      clearTimeout(timer)
      active.editor.setEditable(false)
      $('title').readOnly=true
      controls.forEach(b=>b.disabled=true)
      for (const id of ['newDoc','history','demo','share','team']) $(id).disabled=true
      for (const modal of document.querySelectorAll('dialog[open]')) modal.close()
      $('versions').close()
      $('notice').classList.remove('recovered')
      if (active.dirty) {
        error(Error('Your edits have not been shared. Copy them before leaving.'))
        // The socket closes for both removal and Trash. Only identify a
        // trashed note if the current account can still see that workspace.
        request('documents?trash=true').then(rows=>{
          if (rows.some(item=>item.id===row.id)) {
            error(Error('This document was moved to Trash. Your edits have not been shared. Copy them before leaving, or ask an editor to restore the document.'))
          }
        }).catch(e=>{
          if (demoEnded(e)) demoEndedUnsaved()
          else if (e.code===403) error(Error('You no longer have workspace access. Copy your unsent edits before leaving.'))
        })
        return
      }
      if (guest) {
        request('me').then(()=>unavailable(),e=>unavailable(demoEnded(e)?'removed':''))
        return
      }
      unavailable()
      request('me').catch(e=>{ if (e.code===403) unavailable('removed') })
    }
  })
  if (!navigator.onLine) {
    room.pause()
    status('offline',active.dirty?'Saved locally':'Offline')
    saveForReload()
  } else room.connect()
  if (recovering) schedule(0)
}
function saveForReload() {
  if (!navigator.onLine && active && !denied) {
    rememberTab(active,account,Boolean(auth),workspaceRole,guest)
  }
}
window.addEventListener('pagehide',()=>{saveForReload();room?.stop()})
window.addEventListener('hashchange',()=>{
  if (!active || location.hash==='#'+active.id) return
  if (active.dirty || isOffline()) {
    history.replaceState(null,'','#'+active.id)
    $('notice').textContent='Reconnect and save your changes before opening a different link.'
  } else location.reload()
})
window.addEventListener('pageshow',e=>{if(e.persisted&&!paused&&!denied)room?.connect()})
window.addEventListener('offline',()=>{
  pendingNavigation=null
  if (!account || denied) return
  updateControls()
  for (const id of ['teamDialog','accessDialog','docActions','versions','restorePrompt']) $(id).close()
  if (!active) return
  saveForReload()
  room?.pause()
  status('offline',active?.dirty&&!active.storageFailed?'Saved locally':'Offline')
})
window.addEventListener('online',()=>{
  forgetTab()
  if (!account || denied) return
  updateControls()
  if (paused || !active) return
  room?.connect()
  schedule(0)
})
function revision() { $('revision').textContent='Version '+active.version }
function schedule(ms) {
  clearTimeout(timer)
  if (!isOffline() && !denied) timer=setTimeout(sync,ms)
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
  if (busy || isOffline() || !active || denied || (active.dirty && !writable)) return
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
    if (!isOffline() && !denied) {
      if (!a.recoveredVersion) $('notice').textContent=a.storageFailed?'Keep this tab open until saved.':a.journal.warning()
      if (a.recoveredVersion && !$('notice').querySelector('button')) {
        $('notice').textContent='Offline draft recovered and saved in version '+a.recoveredVersion+'. '+a.journal.warning()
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
      if (pendingNavigation && !a.dirty) {
        const proceed=pendingNavigation
        pendingNavigation=null
        // A new document can take another request. Let sync finish so edits
        // made during creation can still save before the page changes.
        proceed().catch(error)
      }
    }
  } catch(e) {
    if (e.code!==409 || a.incremental) pendingNavigation=null
    if (!isOffline() && !denied) {
      if (e.code===404 || e.code===401 || demoEnded(e)) return room.denied()
      if (e.code===409 && !a.incremental) { a.needsRead=true; status('saving','Merging…'); next=40 }
      else if (a.incremental && [400,409,413].includes(e.code)) {
        a.inflight=null
        error(Error('Update rejected. Your local draft is still pending. Check the document size or reload.'))
      }
      else if (e.code===429) {
        error(a.dirty&&!a.storageFailed?Error('Relay has reached a usage limit. Your edits are kept on this device and Relay will keep trying to save them.'):e)
        next=15000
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
// A click during debounce or an in-flight write waits for the newest edit.
// Keep only the last destination and discard it if saving fails or goes offline.
function waitForSave(proceed) {
  pendingNavigation=null
  if (!active?.dirty) return false
  if (!writable || denied || isOffline()) return true
  pendingNavigation=proceed
  status('saving','Saving…')
  schedule(0)
  return true
}
async function navigate(id, user) {
  closeSidebar()
  if (id===active?.id && !user) { pendingNavigation=null; return }
  if (isOffline() || waitForSave(()=>navigate(id,user))) return
  if (user) sessionStorage.relayAccount=user
  history.replaceState(null,'','#'+id)
  location.reload()
}
$('title').oninput=()=>{
  if (!writable) return
  active.doc.getMap('meta').set('title',$('title').value.trim()||'Untitled')
  refreshTitle()
}
$('title').onblur=()=>{
  if (!active) return
  const name=active.doc.getMap('meta').get('title')
  $('title').value=name==='Untitled'?'':name
}
$('title').onkeydown=e=>{if(e.key==='Enter' && !e.isComposing)active.editor.commands.focus('start')}
$('skip').onclick=()=>{
  if (!active || denied) return $('unavailableHeading').focus()
  if (writable) active.editor.commands.focus('start')
  else $('title').focus()
}
$('newDoc').onclick=async function createNote(){
  if (!writable || isOffline()) return
  if (waitForSave(createNote)) return
  $('newDoc').disabled=true
  try {
    const row=await write('documents','POST',initial('Untitled','<p></p>'))
    sessionStorage.relayNewDocument=row.id
    await navigate(row.id)
  } catch(e) { error(e) }
  finally { $('newDoc').disabled=!writable || isOffline() }
}
$('demo').onclick=()=>{
  if (!(auth || guest) || !navigator.onLine || !active || denied) return
  pendingNavigation=null
  $('connections').close()
  if (active) active.recoveredVersion=null
  $('notice').classList.remove('recovered')
  paused=!paused
  if (paused) room?.pause()
  else room?.connect()
  updateControls()
  status(paused?'offline':'saving',paused?(active.dirty&&!active.storageFailed?'Saved locally':'Offline'):'Syncing…')
  $('notice').textContent=active.journal.warning()
  schedule(0)
}
$('reconnect').onclick=()=>$('demo').click()
for (const b of controls) {
  b.onmousedown=e=>e.preventDefault()
  b.onclick=()=>{
    if(!writable)return
    if(b.dataset.cmd==='link') return editLink(active.editor)
    const chain=active.editor.chain().focus()
    const operations={bold:()=>chain.toggleBold(),italic:()=>chain.toggleItalic(),
      h2:()=>chain.toggleHeading({level:2}),bullet:()=>chain.toggleBulletList(),
      quote:()=>chain.toggleBlockquote(),undo:()=>chain.undo(),redo:()=>chain.redo()}
    operations[b.dataset.cmd]().run()
  }
}
let copyTimer
$('share').onclick=()=>{
  if (!active || isOffline() || denied) return
  const modal=$('teamDialog'), link=$('documentLink')
  const peer=account==='sam'?'Alice':'Sam'
  const url=location.origin+'/'+location.hash
  $('openPeer').hidden=!(auth || guest)
  $('openPeer').textContent=guest?$('guestPeer').textContent:'Open as '+peer
  $('openPeer').classList.toggle('secondary',!guest)
  $('copyDocument').hidden=Boolean(guest)
  if (guest) $('shareHelp').textContent='Only this browser can open the demo workspace, so a link would not work for anyone else. Open a second window to edit this document as two people.'
  $('openPeer').onclick=()=>{
    if (guest) openTeammate()
    else window.open('/?as='+peer.toLowerCase()+location.hash,'_blank','noopener')
    modal.close()
  }
  $('shareTitle').textContent=$('crumb').textContent
  $('copyResult').textContent=''
  $('manualCopy').hidden=true
  link.onclick=()=>link.select()
  $('copyDocument').onclick=async()=>{
    try {
      await navigator.clipboard.writeText(url)
      if (!modal.open) return
      $('manualCopy').hidden=true
      $('copyResult').textContent='Link copied'
      clearTimeout(copyTimer)
      copyTimer=setTimeout(()=>{ $('copyResult').textContent='' },2000)
    } catch {
      if (!modal.open) return
      $('copyResult').textContent=''
      $('manualCopy').hidden=false
      link.value=url
      link.select()
    }
  }
  openTeam(true)
}
async function start() {
  installShell()
  const offline=resumeTab()
  if (!navigator.onLine && !offline) return unavailable('offline')
  const identity=offline||await identify()
  if (!identity) return
  account=identity.account
  guest=identity.guest
  if (identity.fixture) auth='Basic ' + btoa(account + ':' + account + '-local-only')
  if (auth && ['?as=sam','?as=alice'].includes(location.search)) {
    sessionStorage.relayAccount=new URLSearchParams(location.search).get('as')
    location.replace('/'+location.hash)
    return
  }
  closeSidebar=profile({...identity,write,unsaved:()=>paused || active?.dirty,
    switchTo:user=>navigate(active?.id||'',user)})
  guestBar()
  const me=offline?{username:account,role:offline.role}:await request('me')
  workspaceRole=me.role
  openTeam=team(me,request,write)
  writable=me.role==='owner'||me.role==='editor'
  if (offline) {
    shelf.start([offline.row])
    mount(offline.row)
    return
  }
  documents=await lock('relay-bootstrap',async()=>{
    const rows=await request('documents')
    if (!rows.length && writable && !(await request('documents?trash=true')).length) {
      return write('documents/initialize','POST',{documents:examples.map(([name,html])=>initial(name,html))})
    }
    return rows
  })
  shelf.start(documents)
  const id=location.hash.slice(1)||documents.find(x=>x.title==='Expedition brief')?.id||documents[0]?.id
  if (!id) return unavailable('empty')
  if (!documents.some(x=>x.id===id)) return unavailable()
  const row=await request('documents/'+id)
  history.replaceState(null,'','#'+id)
  mount(row)
  if (sessionStorage.relayRename===id && writable) {
    delete sessionStorage.relayRename
    $('title').focus()
    $('title').select()
  }
}
function historyViewer() {
  const modal=$('versions'), rail=$('timeline'), message=$('historyMessage'), copy=$('copyVersion')
  const restore=$('restoreVersion'), prompt=$('restorePrompt')
  let preview, snapshot, serial=0, endpoint, latest, addVersion
  const date=new Intl.DateTimeFormat(undefined,{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit',second:'2-digit'})
  function reset() {
    serial++
    preview?.destroy()
    preview=null
    snapshot=null
    copy.disabled=true
    restore.hidden=true
    $('comparison').hidden=true
    $('comparison').open=false
    $('snapshotTitle').textContent=''
    $('byline').textContent=''
    $('preview').replaceChildren()
  }
  async function select(item,button) {
    reset()
    const current=serial
    rail.querySelector('.selected')?.classList.remove('selected')
    button.classList.add('selected')
    message.textContent='Loading version…'
    try {
      const row=await request(endpoint+'/'+item.version)
      if (current!==serial) return
      $('snapshotTitle').textContent=row.title
      $('byline').textContent='Version '+row.version+' · Saved by '+item.author+' · '+date.format(new Date(item.savedAt))
      if (row.content.startsWith('y1:')) {
        const doc=new Y.Doc()
        Y.applyUpdate(doc,decode(row.content))
        preview=new Editor({element:$('preview'),extensions:extensions(doc),editable:false,editorProps:{handleClick:openLink}})
      } else $('preview').textContent=row.content
      $('snapshot').scrollTop=0
      snapshot=row
      message.textContent=writable?'A copy leaves the original unchanged.':'Read-only access'
      copy.disabled=!writable || active.dirty
      if (row.version!==latest) {
        restore.hidden=!writable
        restore.disabled=active.dirty || latest!==active.version
        $('comparison').hidden=false
        compareText($('changes'),{title:$('crumb').textContent,body:active.editor.getText()},
          {title:row.title,body:preview?preview.getText():row.content})
      }
    } catch (e) {if (current===serial) message.textContent=e.message}
  }
  async function load(before) {
    const session=endpoint
    try {
      const entries=await request(endpoint+(before?'?before='+before:''))
      if (endpoint!==session || !modal.open) return
      if (!before) {
        latest=entries[0]?.version
        addVersion=versionGroups(rail)
      }
      for (const item of entries) {
        const button=document.createElement('button')
        button.dataset.version=item.version
        const name=document.createElement('strong')
        name.textContent='Version '+item.version+(item.version===latest?'  ·  Latest':'')
        const info=document.createElement('span')
        info.textContent=item.author+'  ·  '+date.format(new Date(item.savedAt))
        button.append(name,info)
        button.onclick=()=>select(item,button)
        addVersion(item,button)
      }
      if(entries.length===30 && entries.at(-1).version>1) {
        const more=document.createElement('button')
        more.textContent='Load earlier versions'
        more.onclick=()=>{more.remove();load(entries.at(-1).version)}
        rail.append(more)
      }
      if(!before && entries.length) select(entries[0],rail.querySelector('[data-version]'))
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
  restore.onclick=()=>{
    if (!snapshot || !writable) return
    $('restoreHelp').textContent='Replace the shared title and text with version '+snapshot.version+
      '? Your current version will remain in history.'
    prompt.showModal()
  }
  $('cancelRestore').onclick=()=>prompt.close()
  $('confirmRestore').onclick=()=>{
    prompt.close()
    if (!snapshot || !writable || isOffline() || denied) return
    if (active.dirty || latest!==active.version || announced>latest) {
      message.textContent='The document changed. Reopen history to review the latest version.'
      return
    }
    // Apply the historical content as one new edit on the current Yjs history.
    // Test its encoded size in isolation before touching the shared document.
    const draft=new Y.Doc()
    let temp
    try {
      Y.applyUpdate(draft,Y.encodeStateAsUpdate(active.doc))
      temp=new Editor({element:document.createElement('div'),extensions:extensions(draft)})
      const paragraph=document.createElement('p')
      paragraph.textContent=snapshot.content
      temp.commands.setContent(preview?preview.getJSON():paragraph.outerHTML)
      draft.getMap('meta').set('title',snapshot.title)
      if (encode(draft).length>100000) throw Error('This document is too large to restore. Try saving a copy.')
      const update=Y.encodeStateAsUpdate(draft,Y.encodeStateVector(active.doc))
      active.undo.stopCapturing()
      Y.applyUpdate(active.doc,update,restoreOrigin)
      active.undo.stopCapturing()
      refreshTitle()
      modal.close()
      schedule(0)
    } catch (e) { message.textContent=e.message }
    finally { temp?.destroy();draft.destroy() }
  }
  copy.onclick=async()=>{
    if (!snapshot || !writable || active.dirty) return
    copy.disabled=true
    const prefix=snapshot.title.slice(0,160).replace(/[\uD800-\uDBFF]$/, '')
    const title=prefix+' (version '+snapshot.version+')'
    try {
      const row=await write('documents','POST',{title,content:renamed(snapshot.content,title)})
      navigate(row.id)
    } catch(e) {message.textContent=e.message;copy.disabled=false}
  }
}
historyViewer()
start().catch(e=>{
  if (e.code===403 || demoEnded(e)) return unavailable('removed')
  if (e.code===404) return unavailable()
  error(e)
})
