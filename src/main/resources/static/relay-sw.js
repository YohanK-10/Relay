// Only the public editor shell is shared between tabs. Never intercept API calls,
// login responses or document data. Online requests always use the current build.
// Bump this when changing the offline page, browser bundle or styles.
const name='relay-shell-v2'
const files=['/','/style.css','/accounts.css','/app.js']
self.addEventListener('install',event=>{
  event.waitUntil((async()=>{
    const cache=await caches.open(name)
    await cache.addAll(files.map(path=>new Request(path,{credentials:'omit',cache:'reload'})))
    await self.skipWaiting()
  })())
})
self.addEventListener('activate',event=>{
  event.waitUntil((async()=>{
    for (const key of await caches.keys()) {
      if (key.startsWith('relay-shell-') && key!==name) await caches.delete(key)
    }
    await self.clients.claim()
  })())
})
self.addEventListener('fetch',event=>{
  const request=event.request
  const url=new URL(request.url)
  if (request.method!=='GET' || url.origin!==self.location.origin || !files.includes(url.pathname)) return
  if (url.pathname==='/' && request.mode!=='navigate') return
  event.respondWith(fetch(request).catch(async()=>{
    const cached=await caches.match(url.pathname,{cacheName:name})
    return cached || Response.error()
  }))
})
