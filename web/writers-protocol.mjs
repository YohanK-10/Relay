import * as Y from 'yjs'

const encode = bytes => 'y1:' + Buffer.from(bytes).toString('base64')
const decode = value => {
  if (typeof value !== 'string' || !value.startsWith('y1:')) throw Error('Expected Yjs update')
  return Buffer.from(value.slice(3),'base64')
}

export function seed(title) {
  const doc = new Y.Doc()
  const paragraph = new Y.XmlElement('paragraph')
  const body = new Y.XmlText()
  doc.getMap('meta').set('title',title)
  doc.getXmlFragment('default').push([paragraph])
  paragraph.push([body])
  body.insert(0,'|')
  const content = encode(Y.encodeStateAsUpdate(doc))
  doc.destroy()
  return {title, content}
}

// Each edit is one compact, unique fixed-width word. Keep the 1,000-writer
// multi-wave stage inside the snapshot budget, including CRDT metadata.
export const marker = (round,index) => (round*3000 + index).toString(36).padStart(3,'0') + ' '

export function replica(initial) {
  const doc = new Y.Doc()
  Y.applyUpdate(doc,decode(initial.content))
  const fragment = doc.getXmlFragment('default')
  const text = fragment.get(0)?.get(0)
  if (!(text instanceof Y.XmlText)) throw Error('Invalid editor fragment')
  let version = initial.version
  function append(word) {
    let update
    const capture = bytes => { update = encode(bytes) }
    doc.on('update',capture)
    text.insert(text.length,word)
    doc.off('update',capture)
    if (!update) throw Error('No local operation')
    return {update, fullBytes:encode(Y.encodeStateAsUpdate(doc)).length}
  }
  function apply(response) {
    if (!Number.isSafeInteger(response.version)) throw Error('Missing version')
    if (response.version <= version) return
    if (response.snapshot) Y.applyUpdate(doc,decode(response.snapshot))
    else {
      if (response.updates.length !== response.version-version) throw Error('Incomplete update range')
      for (const update of response.updates) Y.applyUpdate(doc,decode(update))
    }
    version = response.version
  }
  return {append,apply,close:()=>doc.destroy(),version:()=>version,text:()=>text.toString()}
}

export function exact(text,count,rounds) {
  const expected = new Set()
  for (let r=0;r<rounds;r++) for (let i=0;i<count;i++) expected.add(marker(r,i))
  if (!text.startsWith('|') || text.length!==1+4*expected.size) throw Error('Missing or extra content')
  for (let i=1;i<text.length;i+=4) {
    if (!expected.delete(text.slice(i,i+4))) throw Error('Unexpected or duplicate marker')
  }
  if (expected.size) throw Error('Missing marker')
}

export function verifyHistory(history,expectedAuthors,last) {
  if (history.length!==last) throw Error('Incomplete revision history')
  for (let i=0;i<history.length;i++) {
    const {version,author}=history[i]
    if (version!==last-i || expectedAuthors.get(version)!==author) throw Error('Revision order or author mismatch')
  }
}
