import { parseArgs } from 'node:util'
import { createApp, resolvePublicBaseUrl } from './app.js'

const { values } = parseArgs({ options: { port: { type: 'string' } } })
const port = Number(values.port ?? (process.env.PORT || 3000))
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  throw new Error('Port must be an integer between 0 and 65535')
}

if (process.env.NODE_ENV === 'production' && !resolvePublicBaseUrl(process.env.PUBLIC_BASE_URL)) {
  throw new Error(
    'PUBLIC_BASE_URL must be set to a valid http(s) origin when NODE_ENV=production (e.g. https://md.example.com)',
  )
}

const { app, db, roomHub } = createApp()
const server = app.listen(port, '0.0.0.0')

server.once('listening', () => {
  const address = server.address()
  if (address && typeof address !== 'string') {
    console.log(`Markdown 小黑板 listening on http://${address.address}:${address.port}`)
  }
})
server.once('error', (error) => {
  console.error(error)
  db.close()
  process.exitCode = 1
})
server.once('close', () => db.close())

function shutdown() {
  roomHub.closeAll()
  server.close()
}

process.once('SIGINT', shutdown)
process.once('SIGTERM', shutdown)
