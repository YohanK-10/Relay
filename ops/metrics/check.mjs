// Run with no arguments to check dashboard wiring offline. Pass a loopback
// Prometheus URL to check the actual scraped series and execute every panel.
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'

const read = file => readFile(new URL(file, import.meta.url), 'utf8')
const dashboard = JSON.parse(await read('./dashboards/relay.json'))
const source = await read('./provisioning/datasources/prometheus.yml')
const java = await read('../../src/main/java/dev/relay/RelayMetrics.java')
const queries = dashboard.panels.flatMap(panel => panel.targets)
assert.equal(new Set(dashboard.panels.map(p => p.id)).size, dashboard.panels.length)
assert(dashboard.panels.length && queries.length)
for (const target of queries) {
  assert(source.includes('uid: ' + target.datasource.uid))
  assert.match(target.expr, /job="relay"/)
}
const metrics = Array.from(java.matchAll(/meters\.(counter|gauge)\("([^"]+)"/g),
  ([,kind,name]) => name.replaceAll('.', '_') + (kind === 'counter' ? '_total' : ''))
assert.equal(metrics.length, 6)
for (const name of metrics) {
  assert(queries.some(q => q.expr.includes(name + '{')), 'Missing panel for ' + name)
}
console.log('PASS dashboard wiring for', metrics.length, 'Relay metrics')

if (process.argv[2]) {
  const base = new URL(process.argv[2])
  assert(['localhost','127.0.0.1','[::1]'].includes(base.hostname) && base.protocol === 'http:')
  const query = async expr => {
    const url = new URL('/api/v1/query', base)
    url.searchParams.set('query',expr)
    const res = await fetch(url,{signal:AbortSignal.timeout(6000), redirect:'error'})
    assert(res.ok, expr + ' failed with HTTP ' + res.status)
    const body = await res.json()
    assert.equal(body.status,'success')
    return body.data.result
  }
  const replicas = ['a','b']
  const up = await query('up{job="relay"} == 1')
  assert.deepEqual(up.map(row => row.metric.replica).sort(), replicas, 'Expected two healthy scrape targets')
  for (const name of metrics) {
    const rows = await query(name+'{job="relay"}')
    assert.deepEqual(rows.map(row => row.metric.replica).sort(), replicas, 'Expected one series per replica for ' + name)
    for (const row of rows) {
      assert(Number(row.value[1]) >= 0)
      assert.deepEqual(Object.keys(row.metric).sort(), ['__name__','instance','job','replica'])
    }
  }
  for (const {expr} of queries) await query(expr)
  console.log('PASS two healthy targets, one time series per metric per replica and', queries.length, 'valid PromQL queries')
  if (process.argv.includes('--after-save')) {
    const series = await query('http_server_requests_seconds_bucket{job="relay",method="POST",status="200",uri=~"/api/documents/[^/]+/updates",le="+Inf"} > 0')
    assert(series.length, 'No successful save histogram yet. Save a document and wait for the next scrape.')
    console.log('PASS successful save histogram')
  }
}
