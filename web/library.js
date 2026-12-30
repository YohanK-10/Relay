import * as Y from 'yjs'
import {decode} from './drafts.js'

const $=id=>document.getElementById(id)
const icon='<svg aria-hidden="true" viewBox="0 0 24 24"><path d="M14 3H5v18h14V8z"/><path d="M14 3v6h5M8 13h8M8 17h5"/></svg>'
const date=new Intl.DateTimeFormat(undefined,{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'})

// Only inspect the visible text of authorized snapshots, never HTML or deleted Yjs items.
function plainText(content) {
  if (!content.startsWith('y1:')) return content
  const doc=new Y.Doc()
  try {
    Y.applyUpdate(doc,decode(content))
    const text=node=>node instanceof Y.XmlText
      ? node.toDelta().map(part=>typeof part.insert==='string'?part.insert:'').join('')
      : node.toArray?.().map(text).join(' ') || ''
    return text(doc.getXmlFragment('default'))
  } finally { doc.destroy() }
}

export function library({request,write,navigate,renamed,state,offline}) {
  const root=$('docs'), search=$('search'), dialog=$('docActions')
  let trash=false, rows=[], selected, processing=false, generation=0, searchTimer, fetchId=0
  const matches=new Map()
  const query=()=>search.value.toLowerCase().trim()

  function render() {
    const {active,writable}=state()
    const filter=query()
    const focused=root.contains(document.activeElement)?document.activeElement.dataset.key:null
    const nodes=[]
    for (const item of rows) {
      const current=!trash && item.id===active?.id
      const title=current?active.doc.getMap('meta').get('title')||'Untitled':item.title
      if (!title.toLowerCase().includes(filter) && matches.get(item.id)!==filter) continue
      const row=document.createElement('div')
      row.className='docRow'+(current?' current':'')
      const button=document.createElement('button')
      button.className='doc'+(current?' active':'')
      button.dataset.key=item.id
      button.innerHTML=icon+'<span></span>'
      button.lastChild.textContent=title
      button.title=title
      if (current) button.setAttribute('aria-current','page')
      if (item.savedAt) {
        const info=document.createElement('small')
        info.textContent=item.author+' · '+date.format(new Date(item.savedAt))
        button.lastChild.append(info)
      }
      button.onclick=()=>trash?actions(item):navigate(item.id)
      button.disabled=trash && !writable
      row.append(button)
      if (writable) {
        const more=document.createElement('button')
        more.className='docMore'
        more.dataset.key='more-'+item.id
        more.textContent=trash?'Restore':'•••'
        more.setAttribute('aria-label',(trash?'Restore ':'Actions for ')+title)
        more.onclick=()=>actions(item)
        row.append(more)
      }
      nodes.push(row)
    }
    root.replaceChildren(...nodes)
    if (!nodes.length) root.textContent=trash&&!filter?'Trash is empty':'No documents found'
    if (focused) [...root.querySelectorAll('button')].find(el=>el.dataset.key===focused)?.focus({preventScroll:true})
  }

  async function refresh(next=trash) {
    if (offline() || processing) return
    const serial=++fetchId
    const fresh=await request(next?'documents?trash=true':'documents')
    if (serial!==fetchId || dialog.open || offline()) return
    if (next===trash && JSON.stringify(rows)===JSON.stringify(fresh)) return
    if (next!==trash) {
      search.value=''
      trash=next
      $('listHeading').textContent=trash?'Trash':'Documents'
      $('trashToggle').textContent=trash?'Documents':'Trash'
      $('trashToggle').setAttribute('aria-pressed',String(trash))
      root.setAttribute('aria-label',trash?'Trash':'Documents')
    }
    rows=fresh
    filterRows()
  }

  function filterRows() {
    clearTimeout(searchTimer)
    const current=++generation
    matches.clear()
    render()
    const term=query()
    if (trash || term.length<2 || offline()) return
    // Keep requests bounded. A keystroke or list refresh cancels the previous scan.
    searchTimer=setTimeout(async()=>{
      const remaining=rows.filter(r=>!r.title.toLowerCase().includes(term))
      let failed=false
      async function scan() {
        while (generation===current && remaining.length && !offline()) {
          const item=remaining.shift()
          try {
            const {active}=state()
            const body=item.id===active?.id?active.editor.getText():plainText((await request('documents/'+item.id)).content)
            if (generation===current && body.toLowerCase().includes(term)) matches.set(item.id,term)
          } catch { failed=true }
        }
      }
      await Promise.all([scan(),scan()])
      if (generation!==current) return
      render()
      if (failed || remaining.length) root.append(' Some documents could not be searched.')
    },350)
  }

  function actions(item) {
    if (offline() || !state().writable || processing) return
    const {active}=state()
    // The local editor may have confirmed a save since the last sidebar poll.
    selected=!trash && item.id===active?.id
      ? {...item,version:active.version,title:active.doc.getMap('meta').get('title')||'Untitled'} : item
    $('docName').textContent=selected.title
    $('docInfo').textContent=trash?'Restore this document and its history for everyone in the workspace?':
      item.savedAt?'Last edited by '+item.author+' · '+date.format(new Date(item.savedAt)):'Document actions'
    $('docError').textContent=''
    $('docChoices').hidden=false
    $('trashConfirm').hidden=true
    $('renameDoc').hidden=$('duplicateDoc').hidden=trash
    $('trashDoc').textContent=trash?'Restore document':'Move to Trash'
    dialog.showModal()
  }
  async function perform(action) {
    if (processing) return
    if (offline() || state().active?.dirty || !state().writable) {
      $('docError').textContent='Reconnect and wait for your edits to save before changing documents.'
      return
    }
    processing=true
    dialog.querySelectorAll('button').forEach(button=>button.disabled=true)
    try {
      await action(selected)
      dialog.close()
    } catch (e) {
      $('docError').textContent=e.code===409?'This document changed. Close this window and try again.':e.message
      dialog.addEventListener('close',()=>refresh().catch(()=>{}),{once:true})
    } finally {
      processing=false
      dialog.querySelectorAll('button').forEach(button=>button.disabled=false)
    }
  }
  dialog.oncancel=e=>{ if (processing) e.preventDefault() }
  $('cancelDoc').onclick=()=>dialog.close()
  $('renameDoc').onclick=()=>perform(async item=>{
    if (item.id!==state().active?.id) {
      sessionStorage.relayRename=item.id
      return navigate(item.id)
    }
    dialog.close()
    state().closeSidebar()
    $('title').focus()
    $('title').select()
  })
  $('duplicateDoc').onclick=()=>perform(async item=>{
    const source=await request('documents/'+item.id)
    const title=('Copy of '+source.title).slice(0,200).trim()
    const copy=await write('documents','POST',{title,content:renamed(source.content,title)})
    await navigate(copy.id)
  })
  function move(item) {
    return perform(async()=>{
      await write('documents/'+item.id+'/trash','POST',{version:item.version,trashed:!trash})
      if (trash) {
        history.replaceState(null,'','/#'+item.id)
        location.reload()
      } else if (item.id===state().active?.id) location.replace('/')
      else {
        rows=rows.filter(row=>row.id!==item.id)
        render()
      }
    })
  }
  $('trashDoc').onclick=()=>{
    if (trash) return move(selected)
    $('docChoices').hidden=true
    $('trashConfirm').hidden=false
    $('keepDoc').focus()
  }
  $('keepDoc').onclick=()=>dialog.close()
  $('confirmTrash').onclick=()=>move(selected)
  $('trashToggle').onclick=()=>refresh(!trash).catch(()=>{root.textContent='Unable to load documents. Reconnect and try again.'})
  search.oninput=filterRows
  search.onkeydown=e=>{
    if (e.key==='Enter' && !e.isComposing && !offline()) root.querySelector('.doc')?.click()
  }
  document.addEventListener('keydown',e=>{
    if (!(e.ctrlKey || e.metaKey) || e.key.toLowerCase()!=='k' || document.querySelector('dialog[open]') ||
        $('gate').hidden===false || $('sidebar').hidden) return
    e.preventDefault()
    if (!$('sidebar').getClientRects().length) $('menu').click()
    search.focus()
    search.select()
  })
  return {
    render,
    start(initial) {
      rows=initial
      render()
      const poll=()=>{
        if (!document.hidden && !offline() && !processing && !dialog.open && !$('sidebar').hidden)
          refresh().catch(()=>{}) // A transient failure leaves the last successful list in place.
      }
      setInterval(poll,8000)
      window.addEventListener('focus',poll)
      window.addEventListener('online',poll)
    }
  }
}
