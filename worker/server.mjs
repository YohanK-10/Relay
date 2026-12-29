import {createWorker} from './http.mjs'

const server = createWorker()
server.listen(Number(process.env.PORT ?? 8787), process.env.HOST ?? '0.0.0.0')
process.once('SIGTERM', () => server.close())
