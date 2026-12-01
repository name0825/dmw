import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import Fastify from 'fastify'

const databaseDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'dmw-server-ws-startup-test-'))
process.env.DB_PATH = path.join(databaseDirectory, 'dmw.db')
process.env.WS_PORT = String(30_000 + (process.pid % 20_000))

const { registerRoutes, stopScheduler } = await import('./routes.js')
const { setupWebSocket, closeWebSocket, isWebSocketListening } = await import('./services/ws.js')

after(() => {
  stopScheduler()
  fs.rmSync(databaseDirectory, { recursive: true, force: true })
})

test('/health reports 503 until the WebSocket server is listening and after it closes', async () => {
  const app = Fastify()
  await registerRoutes(app)
  try {
    assert.equal(isWebSocketListening(), false)
    assert.equal((await app.inject({ method: 'GET', url: '/health' })).statusCode, 503)

    await setupWebSocket()
    assert.equal(isWebSocketListening(), true)
    assert.equal((await app.inject({ method: 'GET', url: '/health' })).statusCode, 200)

    await closeWebSocket()
    assert.equal(isWebSocketListening(), false)
    assert.equal((await app.inject({ method: 'GET', url: '/health' })).statusCode, 503)
  } finally {
    await closeWebSocket()
    await app.close()
    stopScheduler()
  }
})

test('setupWebSocket rejects and /health stays 503 when the port is already in use', async () => {
  const blocker = net.createServer()
  await new Promise<void>((resolve) => blocker.listen(Number(process.env.WS_PORT), '0.0.0.0', resolve))
  const app = Fastify()
  await registerRoutes(app)
  try {
    await assert.rejects(setupWebSocket(), (err: NodeJS.ErrnoException) => err.code === 'EADDRINUSE')
    assert.equal(isWebSocketListening(), false)
    assert.equal((await app.inject({ method: 'GET', url: '/health' })).statusCode, 503)
  } finally {
    await closeWebSocket()
    await new Promise<void>((resolve) => blocker.close(() => resolve()))
    await app.close()
    stopScheduler()
  }
})
