import * as Y from 'yjs'

export function percentiles(values) {
  if (!values.length) return null
  const sorted = [...values].sort((a,b) => a-b)
  const rank = q => sorted[Math.ceil(sorted.length * q) - 1]
  return {count: sorted.length, p50: rank(.5), p95: rank(.95), p99: rank(.99), max: sorted.at(-1)}
}

export function seededDelays(seed, count) {
  let state = seed
  return Array.from({length: count}, () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return 20 + state % 41
  })
}

// Model one writer using the same metadata and ProseMirror Yjs fragment
// as the browser editor. Each sample extends the same text node.
export function notebook(title) {
  const doc = new Y.Doc()
  const paragraph = new Y.XmlElement('paragraph')
  const body = new Y.XmlText()
  doc.getMap('meta').set('title', title)
  doc.getXmlFragment('default').insert(0, [paragraph])
  paragraph.insert(0, [body])
  const snapshot = () => ({title, content:'y1:' + Buffer.from(Y.encodeStateAsUpdate(doc)).toString('base64')})
  return {
    snapshot,
    append(i) {
      body.insert(body.length, 'edit-' + i + '. ')
      return snapshot()
    },
    verify(received, version) {
      if (received.version !== version || received.title !== title || !received.content.startsWith('y1:')) {
        throw Error('Peer revision, title or encoding mismatch')
      }
      const copy = new Y.Doc()
      try {
        Y.applyUpdate(copy, Buffer.from(received.content.slice(3), 'base64'))
        if (copy.getMap('meta').get('title') !== title ||
            copy.getXmlFragment('default').toString() !== doc.getXmlFragment('default').toString()) {
          throw Error('Peer Yjs snapshot differs from writer')
        }
      } finally { copy.destroy() }
    }
  }
}

// Counts the first matching revision per socket. Duplicate or older
// heartbeats cannot finish a wave, even if they arrive out of order.
export function delivery(targetVersion, count, onObserver) {
  const arrived = new Set()
  let done, fail, latest
  const all = new Promise((resolve,reject) => { done = resolve; fail = reject })
  return {
    all,
    fail,
    state(index, version, now) {
      if (version < targetVersion || arrived.has(index)) return
      if (version !== targetVersion) return fail(Error('Unexpected revision during fan-out'))
      arrived.add(index)
      latest = now
      if (index === 0) onObserver(now)
      if (arrived.size === count) done(latest)
    }
  }
}
