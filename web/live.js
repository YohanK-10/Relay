import {cursorLayer,ink} from './cursors.js'

const $ = id => document.getElementById(id)
const labels = {
  live: 'WebSocket connected. This list shows accounts with the document open. Saving to the server is tracked separately.',
  poll: 'Checking for changes every two seconds. Presence is unavailable in polling mode.',
  connecting: 'Connecting to the document. Changes can still be saved over HTTP.',
  offline: 'Live updates are paused. Reconnect to merge pending changes.',
  denied: 'This account no longer has access to this document.'
}
function face(user) {
  const avatar=document.createElement('span')
  avatar.className='face'
  avatar.dataset.user=user
  avatar.textContent=user[0].toUpperCase()
  avatar.title=user
  avatar.style.setProperty('--ink-user',ink(user))
  return avatar
}

export function liveRoom({account,editor,ticket,versionChanged,transportChanged,accessLost,roleChanged}) {
  const button=$('presence'), modal=$('connections')
  const polling=sessionStorage.relayTransport==='poll'
  let socket, retry, watchdog, generation=0, failures=0, previous
  const markers=cursorLayer(editor,account,message=>{
    if (socket?.readyState!==WebSocket.OPEN || socket.bufferedAmount>4096) return false
    socket.send(JSON.stringify(message))
    return true
  })
  button.onclick=()=>modal.showModal()
  $('closeRoom').onclick=()=>modal.close()
  function render(mode,people=[],count=people.length) {
    const key=[mode,count,...people].join('/')
    if (key===previous) return
    previous=key
    button.dataset.mode=mode
    const names=people.map(name=>name[0].toUpperCase()+name.slice(1)+(name===account?' (you)':''))
    $('faces').replaceChildren(...people.slice(0,3).map(face))
    if (count>3) {
      const extra=document.createElement('span')
      extra.className='peer-extra'
      extra.textContent='+'+(count-3)
      $('faces').append(extra)
    }
    $('liveLabel').textContent=mode==='live'?count+' online':
      ({poll:'Polling',connecting:'Joining…',offline:'Paused',denied:'Access lost'})[mode]
    button.title=(names.join(', ')||labels[mode])+(count>names.length?' and '+(count-names.length)+' more':'')
    button.setAttribute('aria-label','Connection and collaborators. '+button.title)
    $('transportDetail').textContent=(count>names.length?'Showing '+names.length+' of '+count+' accounts. ':'')+labels[mode]
    $('roster').replaceChildren(...people.map((name,i)=>{
      const row=document.createElement('div')
      const badge=document.createElement('small')
      badge.textContent='Online'
      row.append(face(name),names[i],badge)
      return row
    }))
    transportChanged(mode)
  }
  function stop() {
    markers.clear()
    generation++
    clearTimeout(retry)
    clearTimeout(watchdog)
    socket?.close()
    socket=null
  }
  function denied() {
    stop()
    render('denied')
    accessLost()
  }
  function fallback() {
    stop()
    render('poll')
    if (!polling) retry=setTimeout(connect,Math.min(15000,1000*2**Math.min(4,failures++)))
  }
  async function connect() {
    stop()
    if (polling) return render('poll')
    if (!navigator.onLine) return render('offline')
    if (!failures) render('connecting')
    const attempt=generation
    try {
      const grant=await ticket()
      if (attempt!==generation) return
      const url=new URL('/live',location.href)
      url.protocol=location.protocol==='https:'?'wss:':'ws:'
      socket=new WebSocket(url,['relay.v1','ticket.'+grant.ticket])
      watchdog=setTimeout(fallback,10000)
      socket.onclose=e=>{
        if (attempt!==generation) return
        if (e.code===1008) denied()
        else fallback()
      }
      socket.onmessage=event=>{
        if (attempt!==generation) return
        const msg=JSON.parse(event.data)
        if (msg.type!=='state') return
        clearTimeout(watchdog)
        watchdog=setTimeout(fallback,20000)
        failures=0
        render('live',msg.people,msg.peerCount)
        if (msg.ownRole) roleChanged?.(msg.ownRole)
        markers.receive(msg.cursors)
        versionChanged(msg.version)
      }
    } catch (e) {
      if (attempt!==generation) return
      if ([401,403,404].includes(e.code)) denied()
      else fallback()
    }
  }
  return {connect,stop,pause(){stop();render('offline')},denied}
}
