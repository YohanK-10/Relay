// A reload can resume the one document that was open in this tab. The saved
// baseline is separate from pending edits in the account-scoped draft journal.
const key='relay-offline-tab'
let sessionStamp
try { sessionStamp=localStorage.getItem('relay-logout') } catch {}

export function installShell() {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/relay-sw.js').catch(()=>{
      // Private browsing or a restricted origin may disallow service workers.
      // Normal editing and local draft recovery still work.
    })
  }
}

export function forgetTab() {
  try { sessionStorage.removeItem(key) } catch {}
}

export function rememberTab(active,account,fixture,role,guest) {
  forgetTab()
  if (!active || active.storageFailed || location.hash!=='#'+active.id) return
  try {
    if (sessionStamp!==localStorage.getItem('relay-logout')) return
    const row={id:active.id,version:active.version,content:active.committed,
      title:active.committed.startsWith('y1:')?active.doc.getMap('meta').get('title'):active.originalTitle,
      incremental:active.incremental}
    sessionStorage.setItem(key,JSON.stringify({row,account,fixture,role,guest,
      logout:sessionStamp}))
  } catch { /* Storage unavailable. Do not rely on an older snapshot. */ }
}

export function resumeTab() {
  try {
    if (navigator.onLine || location.search || performance.getEntriesByType('navigation')[0]?.type!=='reload') return
    const saved=JSON.parse(sessionStorage.getItem(key))
    if (!saved || location.hash!=='#'+saved.row.id || saved.logout!==localStorage.getItem('relay-logout')) return
    if (saved.fixture && saved.account!==(sessionStorage.relayAccount||'alice')) return
    return saved
  } catch { return }
  finally { forgetTab() }
}
