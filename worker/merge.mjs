import * as Y from 'yjs'
import {createDecoder, hasContent} from 'lib0/decoding'

export const MAX_ENCODED = 100_000
export const MAX_UPDATES = 32

export class InputError extends Error {
  constructor(status = 400) {
    super(status === 413 ? 'Document too large' : 'Invalid Yjs state')
    this.status = status
  }
}

function decode(value) {
  if (typeof value !== 'string' || !value.startsWith('y1:')) throw new InputError()
  if (value.length > MAX_ENCODED) throw new InputError(413)
  const encoded = value.slice(3)
  const bytes = Buffer.from(encoded, 'base64')
  // Node also accepts missing padding, whitespace and URL-safe characters.
  if (!bytes.length || bytes.toString('base64') !== encoded) throw new InputError()
  return bytes
}

function apply(doc, value) {
  const decoder = createDecoder(decode(value))
  try {
    // Same V1 integration as Y.applyUpdate, with the read cursor exposed.
    Y.readUpdate(decoder, doc)
  } catch {
    throw new InputError()
  }
  // Every prefix of a stored revision chain must be readable by itself.
  if (hasContent(decoder) || doc.store.pendingStructs || doc.store.pendingDs || doc.subdocs.size) {
    throw new InputError()
  }
  const raw = doc.getMap('meta').get('title')
  if (typeof raw !== 'string' || raw.includes('\0')) throw new InputError()
  const title = raw.trim() || 'Untitled'
  if (title.length > 200) throw new InputError()
  return title
}

// Each decoded document is cached by the complete encoded bytes of its state.
// Consume it exclusively, then retain it only under the new state. A failed
// merge, old read, transaction rollback or competing branch cannot poison a hit.
export function createMerger(capacity = 8) {
  const cache = new Map()
  return function merge(input) {
    if (!Array.isArray(input?.updates)) throw new InputError()
    if (input.updates.length > MAX_UPDATES) throw new InputError(413)
    const {snapshot, updates, checkpointAt} = input
    // A positive index denotes the one-based prefix that needs a full
    // checkpoint. Zero requests just the per-revision titles and final head.
    const batch = checkpointAt !== undefined
    if (batch && (!Number.isInteger(checkpointAt) || checkpointAt < 0 ||
      checkpointAt > updates.length || !updates.length)) throw new InputError()
    const cached = cache.get(snapshot)
    cache.delete(snapshot)
    const doc = cached?.doc ?? new Y.Doc()
    try {
      let title = cached?.title ?? apply(doc, snapshot)
      const titles = []
      let checkpoint = null, content
      function snapshotOfPrefix() {
        const bytes = Y.encodeStateAsUpdate(doc)
        if (3 + 4 * Math.ceil(bytes.length / 3) > MAX_ENCODED) throw new InputError(413)
        return bytes
      }
      for (const delta of updates) {
        title = apply(doc, delta)
        if (!batch) continue
        titles.push(title)
        // A later deletion can shrink the final head. Every intermediate
        // revision must independently fit the same limit as a solo save.
        const bytes = snapshotOfPrefix()
        if (titles.length === checkpointAt || titles.length === updates.length) {
          content = 'y1:' + Buffer.from(bytes).toString('base64')
          if (titles.length === checkpointAt) checkpoint = content
        }
      }
      if (!batch) content = 'y1:' + Buffer.from(snapshotOfPrefix()).toString('base64')
      cache.get(content)?.doc.destroy()
      cache.delete(content)
      cache.set(content, {doc, title})
      if (cache.size > capacity) {
        const oldest = cache.keys().next().value
        cache.get(oldest).doc.destroy()
        cache.delete(oldest)
      }
      return batch ? {title, content, titles, checkpoint} : {title, content}
    } catch (error) {
      doc.destroy()
      throw error
    }
  }
}
