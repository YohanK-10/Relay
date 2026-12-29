import {agent, prepare} from './writers-client.mjs'
const counts=(process.env.WRITERS || '10,50,100,250').split(',').map(Number)
if (!counts.length || counts.length>10 || counts.some((n,i)=>!Number.isInteger(n) || n<2 || n>3000 || (i && n<=counts[i-1]))) {
  throw Error('WRITERS must contain ascending counts from 2 through 3000')
}
const rounds=Number(process.env.WRITER_ROUNDS || '3')
if (![1,3].includes(rounds)) throw Error('WRITER_ROUNDS must be 1 or 3')
if (rounds===3 && counts.at(-1)>1000 && process.env.WRITER_PREPARE!=='1') {
  throw Error('Choose WRITER_ROUNDS=1 above 1,000 writers for the 100,000 character limit')
}
try {
  const sessions=await prepare(counts.at(-1))
  if(process.env.WRITER_PREPARE!=='1') {
    const {measure}=await import('./writers-measure.mjs')
    await measure(counts,sessions)
  }
} finally { agent.destroy() }
