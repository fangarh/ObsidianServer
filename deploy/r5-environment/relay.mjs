import { rmSync } from 'node:fs'
import { createConnection, createServer } from 'node:net'

function relay(listen, target) {
  const server = createServer(client => {
    const upstream = createConnection(target)
    const close = () => {
      client.destroy()
      upstream.destroy()
    }
    for (const socket of [client, upstream]) {
      socket.setTimeout(300_000, close)
      socket.on('error', close)
    }
    client.pipe(upstream).pipe(client)
  })
  server.maxConnections = 32
  server.listen(listen)
}

if (process.argv[2] === 'ui') {
  process.umask(0o177)
  for (const [uiPort, host, port] of [[40504, 'gitea', 3000], [40505, 'jenkins', 8080]]) {
    const path = `/route/${uiPort}.sock`
    rmSync(path, { force: true })
    relay({ path }, { host, port })
  }
} else {
  relay({ host: '0.0.0.0', port: Number(process.argv[2]) }, { path: '/route/upstream.sock' })
}
