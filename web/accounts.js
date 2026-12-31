const $ = id => document.getElementById(id)
const invite = location.hash.startsWith('#invite=') ? location.hash.slice(8) : null
if (invite !== null) history.replaceState(null, '', '/?signin=1')

async function sessionPost(path, data) {
  const csrf = await fetch('/api/csrf', {cache:'no-store'}).then(r => r.json())
  const headers = {[csrf.headerName]:csrf.token}
  if (data && !(data instanceof URLSearchParams)) {
    headers['Content-Type']='application/json'
    data=JSON.stringify(data)
  }
  return fetch('/api/'+path, {method:'POST', headers, body:data})
}

function showGate() {
  document.body.className='auth'
  $('gate').hidden=false
  $('entryBrand').append(document.querySelector('.brand'))
  const cover=document.querySelector('.cover')
  cover.setAttribute('viewBox','495 0 200 200')
  $('landscape').append(cover)
}
function warn(message) {
  $('authError').textContent=message
  $('authError').hidden=false
}
export function leave(fragment=location.hash) {
  location.replace('/?signin=1'+fragment)
}
// Both demo seats share one cookie, so each tab remembers which one it holds. The
// partner's name is unique to a demo, so a value left by an earlier one never matches.
function seat({username,partner}) {
  if (new URLSearchParams(location.search).get('as')==='teammate') sessionStorage.relaySeat=partner
  const account=sessionStorage.relaySeat===partner ? partner : username
  sessionStorage.relaySeat=account
  if (location.search) history.replaceState(null,'','/'+location.hash)
  return account
}
export async function newDemo(button, report) {
  button.disabled=true
  try {
    const res=await sessionPost('demo')
    if (res.ok) {
      // The old address may name a document that the new workspace does not have.
      location.replace('/')
      return
    }
    report({404:'The demo is not available right now.',
      409:'You are already signed in. Reload to open your workspace.',
      429:'Too many demos were started from this network. Try again later.',
      503:'Every demo workspace is in use. Try again in a few minutes.'}[res.status] ||
      'Unable to start the demo. Try again.')
  } catch { report('Unable to reach Relay. Check your connection and try again.') }
  button.disabled=false
}
export async function identify() {
  let session
  try {
    const res=await fetch('/api/session',{cache:'no-store'})
    if (!res.ok) throw Error()
    session=await res.json()
  } catch {
    showGate()
    warn('Unable to reach Relay. Check your connection and reload.')
    return
  }
  if (invite === null) {
    if (session.guest) return {account:seat(session.guest), fixture:false, guest:session.guest}
    if (session.username) {
      delete sessionStorage.relaySeat
      return {account:session.username, fixture:false}
    }
    if (session.demo && !new URLSearchParams(location.search).has('signin')) {
      const saved=sessionStorage.relayAccount
      return {account:['alice','sam','eve'].includes(saved) ? saved : 'alice', fixture:true}
    }
  }
  // Signing in navigates to the same address with its fragment, which the browser
  // treats as a scroll unless the query differs. Keep the shared note's fragment.
  if (invite === null) history.replaceState(null, '', '/?signin=1'+location.hash)
  showGate()
  for (const button of document.querySelectorAll('.passwordField button')) {
    const field=$(button.getAttribute('aria-controls'))
    button.onclick=()=>{
      const reveal=field.type==='password'
      field.type=reveal?'text':'password'
      button.textContent=reveal?'Hide':'Show'
    }
  }
  if (invite===null && location.hash) $('loginIntro').textContent='Sign in to open this shared document. You need to be a member of its workspace.'
  if (session.username) {
    warn('You are signed in as '+session.username+'. Save any open work before signing out, or open this invitation in a private window.')
    $('accessNote').innerHTML='<a href="/">Return to workspace</a>'
    const signOut=$('leaveForInvite')
    signOut.hidden=false
    signOut.onclick=async()=>{
      signOut.disabled=true
      try {
        if (!(await sessionPost('logout')).ok) throw Error()
        try { localStorage.setItem('relay-logout',crypto.randomUUID()) } catch {}
        location.replace('/#invite='+invite)
      } catch {
        warn('Unable to sign out. Reconnect and try again.')
        signOut.disabled=false
      }
    }
    return
  }
  const joining=invite!==null
  if (joining) {
    $('accessNote').innerHTML='<a href="/?signin=1">Return to sign in</a>'
    try {
      const response=await sessionPost('invitations/preview',{token:invite})
      if (response.status===400) return warn('This invitation is invalid, expired or already used. Ask the owner for a new link.')
      if (!response.ok) throw Error()
      const {username,role,invitedBy}=await response.json()
      $('joinIntro').textContent=(invitedBy||'The workspace owner')+' invited you as '+(role==='editor'?'an editor':'a viewer')+'. Your sign-in username is '
      const name=document.createElement('strong')
      name.textContent=username
      $('joinIntro').append(name,'.')
    } catch { return warn('Unable to check this invitation. Reconnect and reopen your link.') }
  }
  const form=$(joining?'joinForm':'loginForm')
  form.hidden=false
  $('demoHint').hidden=!session.demo || session.guests
  if (session.guests && !joining) {
    $('guestEntry').hidden=false
    if (!location.hash) $('loginIntro').textContent='Already have an account? Sign in to your workspace.'
    if (sessionStorage.relaySeat) {
      $('guestHeading').textContent='This demo has ended'
      $('tryDemo').textContent='Start a new demo'
    }
    delete sessionStorage.relaySeat
    $('tryDemo').onclick=()=>{
      $('authError').hidden=true
      $('guestEntry').append($('authError'))
      newDemo($('tryDemo'),warn)
    }
  }
  form.onsubmit=async event=>{
    event.preventDefault()
    const submit=$(joining?'joinSubmit':'loginSubmit')
    submit.disabled=true
    $('authError').hidden=true
    form.after($('authError'))
    let username=$('loginName').value.trim()
    const password=$(joining?'joinPassword':'loginPassword').value
    let joined=false
    try {
      if (joining) {
        if ([...password].length<12 || !password.trim()) return warn('Choose a password with at least 12 characters.')
        if (new TextEncoder().encode(password).length>72) return warn('This password exceeds 72 bytes. Try a shorter password.')
        const response=await sessionPost('invitations/accept',{token:invite,password})
        if (!response.ok) return warn('This invitation is invalid, expired or already used. Ask the owner for a new link.')
        username=(await response.json()).username
        joined=true
      }
      const result=await sessionPost('login',new URLSearchParams({username,password}))
      if (result.status===429) return warn('Too many sign-in attempts. Wait five minutes and try again.')
      if (!result.ok) throw Error()
      location.replace('/'+location.hash)
    } catch {
      warn(joined ? 'Your account is ready. Return to sign in as '+username+'.' :
        joining ? 'Unable to join. Check your connection and try again.' : 'Unable to sign in. Check your username and password.')
    } finally { submit.disabled=false }
  }
}

function demoSwitcher(account, switchTo) {
  const trigger=$('account'), menu=$('accountMenu'), items=[...menu.children]
  const current=items.find(item=>item.value===account)
  const avatar=trigger.querySelector('.face')
  avatar.dataset.user=account
  avatar.textContent=current.querySelector('.face').textContent
  trigger.querySelector('strong').textContent=current.querySelector('strong').textContent+' · '+current.querySelector('small').textContent
  trigger.value=account
  trigger.setAttribute('aria-label','Switch demo account, '+trigger.querySelector('strong').textContent)
  const close=()=>{
    menu.hidden=true
    trigger.setAttribute('aria-expanded','false')
  }
  const open=item=>{
    menu.hidden=false
    trigger.setAttribute('aria-expanded','true')
    item.focus()
  }
  for (const item of items) {
    item.setAttribute('aria-checked',String(item===current))
    item.onclick=()=>{
      close()
      trigger.focus()
      if (item!==current) switchTo(item.value)
    }
  }
  trigger.onclick=()=>menu.hidden ? open(current) : close()
  trigger.onkeydown=e=>{
    if (e.key!=='ArrowUp' && e.key!=='ArrowDown') return
    e.preventDefault()
    open(e.key==='ArrowDown'?items[0]:items.at(-1))
  }
  menu.onkeydown=e=>{
    if (e.key==='Escape' || e.key==='Tab') {
      e.stopPropagation()
      close()
      trigger.focus()
      return
    }
    const index=items.indexOf(e.target)
    const next={ArrowDown:(index+1)%items.length,ArrowUp:(index+items.length-1)%items.length,
      Home:0,End:items.length-1}[e.key]
    if (next===undefined) return
    e.preventDefault()
    items[next].focus()
  }
  document.addEventListener('click',e=>{
    if (!$('switcher').contains(e.target)) close()
  })
  return close
}

export function profile({account,fixture,guest,write,unsaved,switchTo}) {
  $('avatar').textContent=account[0].toUpperCase()
  $('signIn').hidden=!fixture
  $('signOut').hidden=fixture
  $('switcher').hidden=!fixture
  document.querySelector('.profile').hidden=fixture
  const closeSwitcher=fixture ? demoSwitcher(account,switchTo) : ()=>{}
  const compact=matchMedia('(max-width: 820px)')
  function drawer(open) {
    const wasOpen=document.body.classList.contains('menu-open')
    closeSwitcher()
    document.body.classList.toggle('menu-open',open)
    $('menu').setAttribute('aria-expanded',String(open))
    document.querySelector('main').inert=open
    if (wasOpen && !open && compact.matches) $('menu').focus()
  }
  $('menu').onclick=()=>drawer(!document.body.classList.contains('menu-open'))
  $('shade').onclick=()=>drawer(false)
  compact.onchange=()=>drawer(false)
  document.addEventListener('keydown',e=>{
    if (e.key==='Escape' && document.body.classList.contains('menu-open') && !document.querySelector('dialog[open]')) drawer(false)
  })
  if (!fixture) {
    $('identity').textContent=account
    if (guest) $('signOut').textContent='End demo'
    // A demo document cannot be opened after signing in, so do not carry its address over.
    const exit=()=>guest ? leave('') : leave()
    $('signOut').onclick=async()=>{
      if (unsaved()) {
        $('notice').textContent='Reconnect and wait for your changes to save before '+(guest?'ending the demo.':'signing out.')
        drawer(false)
        return
      }
      try {
        await write('logout','POST')
      } catch {
        $('notice').textContent='Could not '+(guest?'end the demo':'sign out')+'. Reconnect and try again.'
        drawer(false)
        return
      }
      try { localStorage.setItem('relay-logout',crypto.randomUUID()) } catch { /* Storage may be disabled. */ }
      if (guest) delete sessionStorage.relaySeat
      exit()
    }
    window.addEventListener('storage',e=>{ if(e.key==='relay-logout') exit() })
  }
  document.body.classList.remove('booting')
  return ()=>drawer(false)
}

export function team(me, request, write) {
  const dialog=$('teamDialog'), status=$('teamStatus'), link=$('inviteLink')
  document.querySelector('.profile-caption').textContent=me.role
  const clear=()=>{
    link.value=''
    $('grant').hidden=true
    $('copyInvite').textContent='Copy link'
    status.textContent=''
  }
  $('inviteForm').hidden=me.role!=='owner'
  const search=$('memberSearch'), access=$('accessDialog'), roleSelect=$('accessForm').elements.namedItem('role')
  const save=$('saveAccess'), remove=$('removeAccess'), cancel=$('cancelAccess')
  let members=[], selected, deleting=false, saving=false, sequence=0

  function showAccess() {
    $('accessRole').hidden=deleting
    remove.hidden=deleting
    $('accessHelp').textContent=deleting
      ? 'This ends access to every document in the workspace. Saved edits and the account name are kept. You cannot undo removal here.'
      : roleSelect.value==='editor'
        ? 'Editors can create and edit documents and copy previous versions.'
        : 'Viewers can read documents and their history. They cannot save changes.'
    save.textContent=deleting?'Remove access':'Save role'
    save.classList.toggle('danger',deleting)
    save.disabled=saving || (!deleting && roleSelect.value===selected.role)
    $('accessRole').disabled=remove.disabled=cancel.disabled=saving
  }
  function manage(member) {
    selected=member
    deleting=false
    roleSelect.value=member.role
    $('accessHeading').textContent='Manage access'
    $('accessName').textContent=member.username
    $('accessStatus').textContent=''
    showAccess()
    access.showModal()
  }
  function renderMembers() {
    const filter=search.value.trim().toLowerCase()
    const matches=members.filter(m=>m.username.includes(filter))
    $('memberCount').textContent='Members · '+(filter?matches.length+' of ':'')+members.length
    $('members').replaceChildren(...matches.map(member=>{
      const {username,role,manageable}=member
      const row=document.createElement('div')
      row.dataset.role=role
      row.dataset.username=username
      const face=document.createElement('span'), tag=document.createElement('small')
      face.className='face'
      face.setAttribute('aria-hidden','true')
      face.textContent=username[0].toUpperCase()
      tag.textContent=role
      const name=document.createElement('span')
      name.className='memberName'
      name.textContent=username+(username===me.username?' (you)':'')
      row.append(face,name,tag)
      if (manageable && me.role==='owner') {
        const button=document.createElement('button')
        button.textContent='Manage'
        button.className='secondary'
        button.setAttribute('aria-label','Manage access for '+username)
        button.onclick=()=>manage(member)
        row.append(button)
      }
      return row
    }))
    if (!matches.length) $('members').textContent='No matching members'
  }
  async function loadMembers() {
    const current=++sequence
    $('members').replaceChildren()
    $('memberCount').textContent='Loading members…'
    search.disabled=true
    try {
      const fresh=await request('members')
      if (!dialog.open || current!==sequence) return
      members=fresh
      search.hidden=members.length<8 && !search.value
      search.disabled=false
      renderMembers()
    } catch(e) { if (current===sequence) $('memberCount').textContent=e.message }
  }
  search.oninput=renderMembers
  $('accessRole').onchange=showAccess
  cancel.onclick=()=>access.close()
  access.oncancel=e=>{ if (saving) e.preventDefault() }
  remove.onclick=()=>{
    deleting=true
    $('accessHeading').textContent='Remove this member?'
    showAccess()
    cancel.focus()
  }
  $('accessForm').onsubmit=async e=>{
    e.preventDefault()
    if (save.disabled || !access.open) return
    const {username,role:expectedRole}=selected
    const role=roleSelect.value
    const removeMembership=deleting
    saving=true
    showAccess()
    $('accessStatus').textContent='Saving…'
    try {
      await write('members/'+encodeURIComponent(username)+(removeMembership?'/remove':'/role'),
        'POST',removeMembership?{expectedRole}:{expectedRole,role})
      access.close()
      status.textContent=removeMembership?username+' no longer has access.':username+' is now a '+role+'.'
      await loadMembers()
    } catch(e) {
      if ([403,404,409].includes(e.code)) {
        access.close()
        status.textContent='Access changed since this list was opened. Review the current members.'
        await loadMembers()
      } else {
        $('accessStatus').textContent='Could not confirm this change. Refresh the list before trying again.'
      }
    } finally {
      saving=false
      showAccess()
    }
  }
  $('refreshMembers').onclick=()=>{ loadMembers(); loadPending() }
  function openTeam(sharing=false) {
    $('sharePanel').hidden=!sharing
    $('showInvite').hidden=me.role!=='owner'
    $('showInvite').setAttribute('aria-expanded','false')
    $('inviteForm').hidden=sharing || me.role!=='owner'
    $('teamHeading').textContent=sharing?'Share document':'Workspace team'
    search.value=''
    search.hidden=true
    dialog.showModal()
    dialog.scrollTop=0
    loadMembers()
    loadPending()
  }
  $('team').onclick=()=>openTeam()
  $('showInvite').onclick=()=>{
    const form=$('inviteForm')
    form.hidden=!form.hidden
    $('showInvite').setAttribute('aria-expanded',String(!form.hidden))
    if (!form.hidden) $('inviteName').focus()
  }
  $('closeTeam').onclick=()=>dialog.close()
  dialog.onclose=()=>{sequence++; pendingSequence++; access.close(); clear(); $('inviteForm').reset(); $('pending').open=false}
  $('inviteForm').oninput=clear
  $('inviteName').oninput=e=>{
    const field=e.target
    const start=field.selectionStart
    const value=field.value.toLowerCase().replace(/\s+/g,'-')
    if (value!==field.value) {
      field.value=value
      field.setSelectionRange(start,start)
    }
  }
  const recent=new Map()
  let pendingSequence=0
  function showLink({username,role,token}) {
    $('inviteForm').hidden=false
    $('showInvite').setAttribute('aria-expanded','true')
    link.value=location.origin+'/#invite='+token
    $('grant').hidden=false
    status.textContent='Send this link only to '+username+' ('+role+').'
    $('grant').scrollIntoView({block:'nearest'})
  }
  async function loadPending() {
    if (me.role!=='owner') return
    const current=++pendingSequence
    try {
      const rows=await request('invitations')
      if (!dialog.open || current!==pendingSequence) return
      $('pending').hidden=!rows.length
      $('pending').querySelector('summary').textContent='Pending invitations · '+rows.length
      $('pendingList').replaceChildren(...rows.map(item=>{
        const row=document.createElement('div'), label=document.createElement('span')
        const {username,role,invitationId,expiresAt}=item
        label.textContent=username+' · '+role
        const saved=recent.get(username)
        const reusable=saved?.expiresAt===expiresAt && saved.role===role
        row.append(label)
        for (const action of ['replace','cancel']) {
          const button=document.createElement('button')
          button.className='secondary'
          button.textContent=action==='cancel'?'Cancel':reusable?'Copy again':'Replace link'
          button.onclick=async()=>{
            clear()
            if (action==='replace' && reusable) {
              showLink(saved)
              $('copyInvite').click()
              return
            }
            button.disabled=true
            try {
              const next=await write('invitations/'+invitationId+'/'+action,'POST')
              recent.delete(username)
              if (!dialog.open) return
              if (next) {
                recent.set(username,next)
                showLink(next)
              } else status.textContent='Invitation cancelled for '+username+'.'
            } catch { status.textContent='Could not confirm the change. Check the invitation list.' }
            finally { if (dialog.open) loadPending() }
          }
          row.append(button)
        }
        return row
      }))
    } catch {
      if (current===pendingSequence) status.textContent='Could not load pending invitations. Try refreshing.'
    }
  }
  $('inviteForm').onsubmit=async e=>{
    e.preventDefault()
    clear()
    const roles=$('inviteForm').elements.namedItem('role')
    const username=$('inviteName').value, role=roles.value
    $('inviteSubmit').disabled=true
    try {
      const response=await write('invitations','POST',{username,role})
      if (!dialog.open || username!==$('inviteName').value || role!==roles.value) return
      recent.set(username,response)
      showLink(response)
      loadPending()
    } catch(e) {
      status.textContent=e.code===409?'That username is already taken.':e.code===400?'Check the username and role.':e.message
    } finally { $('inviteSubmit').disabled=false }
  }
  link.onclick=()=>link.select()
  $('copyInvite').onclick=async()=>{
    try {
      await navigator.clipboard.writeText(link.value)
      $('copyInvite').textContent='Copied'
    } catch { link.select();status.textContent='Copy the selected link.' }
  }
  return openTeam
}
