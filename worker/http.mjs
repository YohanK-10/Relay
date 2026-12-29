import {createServer} from 'node:http'
import {createMerger, InputError, MAX_ENCODED, MAX_UPDATES} from './merge.mjs'

const maxBody = (MAX_UPDATES + 1) * MAX_ENCODED + 4096
const maxBuffered = 12 * 1024 * 1024

function reply(res, status, body) {
  res.writeHead(status, {'content-type': 'application/json', 'cache-control': 'no-store'})
  res.end(JSON.stringify(body))
}

export function createWorker(merge = createMerger()) {
  let buffered = 0
  const server = createServer({requestTimeout: 10_000, headersTimeout: 5_000}, async (req, res) => {
    if (req.method === 'GET' && req.url === '/health') return reply(res, 200, {ok:true})
    if (req.method !== 'POST' || req.url !== '/merge') return reply(res, 404, {error:'Unknown route'})

    let length = 0
    try {
      if (Number(req.headers['content-length']) > maxBody) {
        res.setHeader('connection', 'close')
        return reply(res, 413, {error:'Request too large'})
      }
      const chunks = []
      for await (const chunk of req.iterator({destroyOnReturn:false})) {
        if (length + chunk.length > maxBody || buffered + chunk.length > maxBuffered) {
          res.setHeader('connection', 'close')
          return length + chunk.length > maxBody
            ? reply(res, 413, {error:'Request too large'})
            : reply(res, 503, {error:'Worker busy'})
        }
        length += chunk.length
        buffered += chunk.length
        chunks.push(chunk)
      }
      let body
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) }
      catch { throw new InputError() }
      reply(res, 200, merge(body))
    } catch (error) {
      if (res.destroyed || res.headersSent) return
      if (error instanceof InputError) reply(res, error.status, {error:error.message})
      else reply(res, 503, {error:'Merge unavailable'})
    } finally {
      buffered -= length
    }
  })
  server.maxConnections = 64
  return server
}
