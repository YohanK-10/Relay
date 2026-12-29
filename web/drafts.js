import * as Y from 'yjs'

export function encode(doc) {
  const bytes = Y.encodeStateAsUpdate(doc)
  let raw = ''
  for (let i=0; i<bytes.length; i+=8192) raw += String.fromCharCode(...bytes.subarray(i,i+8192))
  return 'y1:' + btoa(raw)
}

export const decode = content => Uint8Array.from(atob(content.slice(3)), c => c.charCodeAt(0))

// Each tab writes a fresh key before retiring its previous one. Only the exact
// snapshots incorporated into a confirmed save may be removed by another tab.
export function draftJournal(account, id) {
  const prefix='relay-draft:'+account+':'+id
  const pending=new Map()
  let previous, unreadable=0, cleanupFailed=false, scanFailed=false

  function remove(key) {
    try {
      if (localStorage.getItem(key)===pending.get(key)) localStorage.removeItem(key)
      pending.delete(key)
    } catch { cleanupFailed=true }
  }

  function recover(serverDoc) {
    let doc=serverDoc
    let keys
    try { keys=Object.keys(localStorage) }
    catch { scanFailed=true; return doc }
    for (const key of keys) {
      if (key!==prefix && !key.startsWith(prefix+':')) continue
      let value
      try { value=localStorage.getItem(key) }
      catch { scanFailed=true; continue }
      if (value===null) continue
      // Yjs can partially apply malformed bytes before throwing. Merge into
      // an isolated candidate so a damaged entry cannot poison the editor.
      const candidate=new Y.Doc()
      try {
        if (!value.startsWith('y1:')) throw Error('Unknown draft format')
        Y.applyUpdate(candidate,decode(value))
        if (typeof candidate.getMap('meta').get('title')!=='string') throw Error('Invalid draft')
        Y.applyUpdate(candidate,Y.encodeStateAsUpdate(doc))
      } catch {
        candidate.destroy()
        unreadable++
        continue
      }
      doc.destroy()
      doc=candidate
      pending.set(key,value)
    }
    return doc
  }

  function save(doc) {
    const snapshot=encode(doc)
    const key=prefix+':'+crypto.randomUUID()
    localStorage.setItem(key,snapshot)
    pending.set(key,snapshot)
    if (previous) remove(previous)
    previous=key
  }

  function confirm() {
    cleanupFailed=false
    for (const key of pending.keys()) remove(key)
    pending.clear()
    previous=null
  }

  function warning() {
    if (scanFailed) return 'Some local drafts could not be checked. Restore browser storage access and reopen this document.'
    if (unreadable) return 'An unreadable draft was kept on this device and skipped during recovery.'
    if (cleanupFailed) return 'A local draft copy could not be removed from this device.'
    return ''
  }
  return {recover,save,confirm,warning,hasPending:()=>pending.size>0}
}
