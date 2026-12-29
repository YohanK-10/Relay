import * as Y from 'yjs'
import {absolutePositionToRelativePosition, relativePositionToAbsolutePosition, ySyncPluginKey} from '@tiptap/y-tiptap'

// Relative positions follow an item as other users insert text before it.
// Only these opaque anchors travel over the socket. Identity comes from Relay.
function pack(pos, sync) {
  const rel=absolutePositionToRelativePosition(pos,sync.type,sync.binding.mapping)
  const bytes=Y.encodeRelativePosition(rel)
  return btoa(String.fromCharCode(...bytes)).replaceAll('+','-').replaceAll('/','_').replace(/=+$/,'')
}

function resolve(value,sync) {
  if (typeof value!=='string' || !/^[a-zA-Z0-9_-]{1,512}$/.test(value)) return null
  const bytes=Uint8Array.from(atob(value.replaceAll('-','+').replaceAll('_','/')), c=>c.charCodeAt(0))
  const rel=Y.decodeRelativePosition(bytes)
  if (rel.tname!=null && rel.tname!=='default') return null
  return relativePositionToAbsolutePosition(sync.doc,sync.type,rel,sync.binding.mapping)
}

const colors=['#006c66','#5749ac','#1d63ab','#a93866','#805719','#ae401c']
export function ink(username) {
  if (username==='alice') return colors[5]
  if (username==='sam') return colors[0]
  if (username==='eve') return colors[1]
  let hash=0
  for (const c of username) hash=(Math.imul(31,hash)+c.charCodeAt(0))>>>0
  return colors[hash%colors.length]
}

function marker(className,user,rect,origin) {
  const node=document.createElement('span')
  node.className=className
  node.dataset.user=user
  node.style.setProperty('--ink-user',ink(user))
  node.style.left=(rect.left-origin.left)+'px'
  node.style.top=(rect.top-origin.top)+'px'
  node.style.height=(rect.bottom-rect.top)+'px'
  return node
}

function paintSelection(view,anchor,head,user,layer,area,clip) {
  const start=view.domAtPos(Math.min(anchor,head),1)
  const end=view.domAtPos(Math.max(anchor,head),-1)
  const range=new Range()
  range.setStart(start.node,start.offset)
  range.setEnd(end.node,end.offset)
  // Range rectangles wrap with the local reader's viewport. Large parent
  // rectangles enclosing several lines are skipped in favour of text runs.
  for (const rect of range.getClientRects()) {
    if (!rect.width || rect.height>44 || rect.bottom<clip.top || rect.top>clip.bottom) continue
    const highlight=marker('peer-selection',user,rect,area)
    highlight.style.width=rect.width+'px'
    layer.append(highlight)
  }
}

export function cursorLayer(editor,account,send) {
  const canvas=document.querySelector('.canvas')
  // Keep markers outside the editable DOM and outside the Yjs history.
  const layer=document.createElement('div')
  layer.className='peer-layer'
  layer.setAttribute('aria-hidden','true')
  editor.view.dom.parentElement.append(layer)
  let connected=false, peers=[], nextSend=0, last='', lastSent=0
  let timer, heartbeat, animation, previousKey

  function draw() {
    animation=null
    if (!connected || editor.isDestroyed) return
    const {view}=editor, state=view.state, sync=ySyncPluginKey.getState(state)
    const area=layer.getBoundingClientRect(), clip=canvas.getBoundingClientRect()
    const nodes=document.createDocumentFragment(), occupied=[]
    for (const peer of peers) {
      try {
        const anchor=resolve(peer.anchor,sync), head=resolve(peer.head,sync)
        // A cursor can arrive before its text. A document transaction will
        // resolve the positions again without waiting for another movement.
        if (head==null || anchor==null || Math.max(head,anchor)>state.doc.content.size) continue
        if (anchor!==head) paintSelection(view,anchor,head,peer.username,nodes,area,clip)
        const rect=view.coordsAtPos(head)
        if (rect.bottom<clip.top || rect.top>clip.bottom+24) continue
        const caret=marker('peer-caret',peer.username,rect,area)
        const label=document.createElement('span')
        label.textContent=peer.username
        if (rect.left+150>area.right) caret.classList.add('peer-flip')
        if (occupied.some(p=>Math.abs(p.left-rect.left)<135 && Math.abs(p.top-rect.top)<22)) {
          caret.classList.add('peer-compact')
        } else occupied.push(rect)
        caret.append(label)
        nodes.append(caret)
      } catch {
        // Invalid or stale cursor metadata must not interrupt document sync.
      }
    }
    layer.replaceChildren(nodes)
  }
  function repaint() {
    if (connected && !animation) animation=requestAnimationFrame(draw)
  }
  function transmit() {
    timer=null
    if (!connected || editor.isDestroyed) return
    let anchor=null, head=null
    if (editor.isEditable && editor.view.hasFocus() && document.hasFocus() && !document.hidden) {
      const state=editor.view.state, sync=ySyncPluginKey.getState(state)
      try {
        anchor=pack(state.selection.anchor,sync)
        head=pack(state.selection.head,sync)
      } catch { return }
    }
    const key=head ? anchor+':'+head : ''
    const now=performance.now()
    if (key===last && (!key || now-lastSent<4500)) return
    if (!send({type:'cursor',anchor,head})) return
    last=key
    lastSent=now
    nextSend=now+130
  }
  function queue() {
    if (!connected || timer!=null) return
    timer=setTimeout(transmit,Math.max(0,Math.ceil(nextSend-performance.now())))
  }
  function transaction({transaction}) {
    if (transaction.docChanged) repaint()
    if (transaction.docChanged || transaction.selectionSet) queue()
  }
  const resize=new ResizeObserver(repaint)
  resize.observe(editor.view.dom)
  canvas.addEventListener('scroll',repaint,{passive:true})
  window.addEventListener('resize',repaint)
  window.addEventListener('focus',queue)
  window.addEventListener('blur',queue)
  document.addEventListener('visibilitychange',queue)
  editor.on('focus',queue).on('blur',queue).on('transaction',transaction)
  editor.on('destroy',()=>{
    clear()
    resize.disconnect()
    canvas.removeEventListener('scroll',repaint)
    window.removeEventListener('resize',repaint)
    window.removeEventListener('focus',queue)
    window.removeEventListener('blur',queue)
    document.removeEventListener('visibilitychange',queue)
    layer.remove()
  })

  function clear() {
    connected=false
    clearTimeout(timer)
    clearInterval(heartbeat)
    cancelAnimationFrame(animation)
    timer=animation=previousKey=null
    last=''
    peers=[]
    layer.replaceChildren()
  }
  function receive(cursors) {
    if (!connected) {
      connected=true
      heartbeat=setInterval(queue,5000)
      queue()
    }
    const others=Array.isArray(cursors) ? cursors.filter(c=>c && c.username!==account).slice(0,32) : []
    const key=JSON.stringify(others)
    if (key===previousKey) return
    previousKey=key
    peers=others
    repaint()
  }
  return {receive,clear}
}
