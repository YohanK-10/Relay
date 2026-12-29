import {readFile, writeFile, mkdir} from 'node:fs/promises'
import {randomUUID} from 'node:crypto'
import {request, Agent} from 'node:http'

const port=Number(process.env.WRITER_PORT || '18800')
if (![18800,18801].includes(port)) throw Error('Use an isolated Relay loopback stack')
export const origin='http://127.0.0.1:'+port
export const agent=new Agent({keepAlive:true,maxSockets:3500,maxFreeSockets:3500})

export async function batch(list,limit,task) {
  const results=[]
  let next=0, failure
  await Promise.all(Array.from({length:Math.min(limit,list.length)},async()=>{
    while(!failure && next<list.length) {
      const i=next++
      try { results[i]=await task(list[i],i) }
      catch(error) { failure??=error }
    }
  }))
  if(failure) throw failure
  return results
}

class Client {
  cookies=new Map()
  async warm() {
    // Reserve a distinct keep-alive connection for each editor. The GET
    // checks the session and routing before the synchronized write barrier.
    this.transport=new Agent({keepAlive:true,maxSockets:1,maxFreeSockets:1,timeout:120000})
    const me=await this.send('me')
    if(me.username!==this.username || me.role!=='editor') throw Error('Wrong warm connection identity')
  }
  release() {
    this.transport?.destroy()
    this.transport=undefined
  }
  cookie(){ return Array.from(this.cookies,([k,v])=>k+'='+v).join('; ') }
  async send(path,body,watch) {
    const form=body instanceof URLSearchParams
    const data=body && (form ? body.toString() : JSON.stringify(body))
    const method=data ? 'POST' : 'GET'
    const headers={Cookie:this.cookie()}
    if(data) {
      headers[this.csrf.headerName]=this.csrf.token
      headers['Content-Type']=form?'application/x-www-form-urlencoded':'application/json'
      headers['Content-Length']=Buffer.byteLength(data)
    }
    return new Promise((resolve,reject)=>{
      const req=request(origin+'/api/'+path,{method,headers,agent:this.transport??agent})
      const timer=setTimeout(()=>req.destroy(Error('Request timeout')),60000)
      const finish=()=>clearTimeout(timer)
      req.once('close',finish)
      req.once('error',error=>reject(Error(method+' '+path+' '+(error.code || 'timeout'))))
      if(watch) req.once('finish',()=>watch.sent(req.reusedSocket))
      req.once('response',res=>{
        watch?.headers()
        const node=res.headers['x-relay-node']
        const chunks=[]
        res.on('data',chunk=>chunks.push(chunk))
        res.once('error',()=>reject(Error('Response interrupted')))
        res.once('end',()=>{
          finish()
          if (res.statusCode<200 || res.statusCode>=300) return reject(Error(method+' '+path+' HTTP '+res.statusCode))
          if (!['a','b'].includes(node) || (this.node && this.node!==node)) return reject(Error('Unexpected replica change'))
          this.node=node
          for(const pair of res.headers['set-cookie'] || []) {
            const value=pair.split(';')[0], sep=value.indexOf('=')
            this.cookies.set(value.slice(0,sep),value.slice(sep+1))
          }
          try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null) }
          catch { reject(Error('Invalid JSON response')) }
        })
      })
      req.end(data)
    })
  }
}

async function anonymous(target) {
  for(let i=0;i<24;i++) {
    const client=new Client()
    const session=await client.send('session')
    if(session.demo || session.username) throw Error('Use the private accounts-only Compose stack')
    if(target && client.node!==target) continue
    client.csrf=await client.send('csrf')
    return client
  }
  throw Error('Could not route a fresh session to replica '+target)
}

export async function login({username,password,role},target,inviter,provisionOnly=false) {
  const client=await anonymous(target)
  if(inviter) {
    const {token}=await inviter.send('invitations',{username,role})
    const enrolled=await client.send('invitations/accept',{token,password})
    if(enrolled.username!==username || enrolled.role!==role) throw Error('Unexpected invitation result')
    if(provisionOnly) return
  }
  await client.send('login',new URLSearchParams({username,password}))
  const me=await client.send('me')
  if(me.username!==username || me.role!==role) throw Error('Mismatched user or role')
  client.username=username
  client.csrf=await client.send('csrf')
  return client
}

export async function prepare(size) {
  if (!process.env.RELAY_OWNER_PASSWORD) throw Error('Set RELAY_OWNER_PASSWORD')
  const owner=await login({username:'alice',password:process.env.RELAY_OWNER_PASSWORD,role:'owner'})
  const members=new Set((await owner.send('members')).map(m=>m.username))
  const file='.local/writers-'+port+'.json'
  await mkdir('.local',{recursive:true})
  let pool=[]
  try { pool=JSON.parse(await readFile(file,'utf8')) }
  catch(e) { if(e.code!=='ENOENT') throw Error('Could not read the private account cache') }
  // Persist synthetic credentials before enrolling anyone. A later run can
  // resume after partial provisioning by checking current workspace members.
  for(let i=pool.length;i<=size;i++) {
    pool.push({username:'w_'+randomUUID().replaceAll('-','').slice(0,12),password:randomUUID(),role:i?'editor':'viewer'})
  }
  await writeFile(file,JSON.stringify(pool),{mode:0o600})
  const viewer=pool[0]
  const accounts=pool.slice(1,size+1)
  const fresh=({username})=>members.has(username)?undefined:owner
  if(fresh(viewer)) await login(viewer,undefined,owner,true)
  if (process.env.WRITER_PREPARE==='1') {
    const needed=accounts.filter(fresh)
    let prepared=0
    await batch(needed,12,async(user,i)=>{
      await login(user,i<2?['a','b'][i]:undefined,owner,true)
      if(++prepared%100===0) console.log('Enrolled',prepared,'of',needed.length,'new accounts')
    })
    console.log('Provisioned',prepared,'new accounts and reused',size-needed.length,'editor memberships')
    return
  }
  let done=0
  const clients=await batch(accounts,12,async(user,i)=>{
    const client=await login(user,i<2?['a','b'][i]:undefined,fresh(user))
    if(++done%50===0) console.log('Prepared',done,'of',size,'editor accounts')
    return client
  })
  if(new Set(clients.map(c=>c.username)).size!==size || new Set(clients.map(c=>c.cookie())).size!==size) {
    throw Error('Writer identities must be distinct')
  }
  console.log('PASS',size,'different editor accounts with authenticated sessions')
  return {owner,clients,viewer}
}
