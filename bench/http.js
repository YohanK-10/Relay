// k6 HTTP smoke check, independent of the WebSocket convergence benchmark.
import http from 'k6/http'
import {check, fail, sleep} from 'k6'

export const options = {
  scenarios:{read:{executor:'per-vu-iterations',vus:3,iterations:20,maxDuration:'45s'}},
  maxRedirects:0, noCookiesReset:true,
  thresholds:{checks:['rate==1'],http_req_failed:['rate==0']}
}

const origin = __ENV.RELAY_K6_PROXY === 'compose' ? 'http://proxy' : 'http://127.0.0.1:18800'
if (!__ENV.RELAY_OWNER_PASSWORD) throw Error('Provide RELAY_OWNER_PASSWORD in the environment')

function assertResponse(response, name, test) {
  if (!check(response,{[name]:test})) fail(name + ' failed, HTTP ' + response.status)
}

let ready = false
export default function () {
  if (!ready) {
    const token = http.get(origin + '/api/csrf')
    assertResponse(token,'CSRF session',r => r.status === 200 && !!r.json('token'))
    const login = http.post(origin + '/api/login',
      {username:'alice',password:__ENV.RELAY_OWNER_PASSWORD},
      {headers:{[token.json('headerName')]:token.json('token')}})
    assertResponse(login,'Login',r => r.status === 204)
    ready = true
  }
  const identity = http.get(origin + '/api/me')
  assertResponse(identity,'Owner role',r => r.status === 200 &&
    r.json('username') === 'alice' && r.json('role') === 'owner')
  const list = http.get(origin + '/api/documents')
  assertResponse(list,'Authorized document list',r => r.status === 200 && Array.isArray(r.json()))
  sleep(.15)
}
