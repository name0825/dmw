import test, { mock } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { AddressInfo } from 'node:net'
import { WebSocket, WebSocketServer } from 'ws'

process.env.DB_PATH = ':memory:'

const { startHeartbeat, trackHeartbeat } = await import('./services/ws.js')

const open = async (autoPong: boolean) => {
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1' })
  await once(server, 'listening')
  server.on('connection', (client) => trackHeartbeat(client))
  const { port } = server.address() as AddressInfo
  const client = new WebSocket(`ws://127.0.0.1:${port}`, { autoPong })
  await once(client, 'open')
  return { server, client }
}

test('heartbeat keeps clients that answer pings and terminates ones that do not', async () => {
  const responsive = await open(true)
  const silent = await open(false)
  mock.timers.enable({ apis: ['setInterval'] })
  const timers = [responsive, silent].map(({ server }) => startHeartbeat(server, 50))
  try {
    const [responsiveConn] = responsive.server.clients
    const ponged = once(responsiveConn, 'pong')
    mock.timers.tick(50)
    await ponged
    const [silentConn] = silent.server.clients
    const closed = Promise.all([once(silent.client, 'close'), once(silentConn, 'close')])
    mock.timers.tick(50)
    await closed
    assert.equal(silent.server.clients.size, 0)
    assert.equal(responsive.client.readyState, WebSocket.OPEN)
    assert.equal(responsive.server.clients.size, 1)
  } finally {
    timers.forEach(clearInterval)
    mock.timers.reset()
    responsive.client.terminate()
    await Promise.all([responsive, silent].map(({ server }) => new Promise((resolve) => server.close(resolve))))
  }
})
