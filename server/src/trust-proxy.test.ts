import test from 'node:test'
import assert from 'node:assert/strict'
import Fastify from 'fastify'

import { ACCOUNT_LOCK_THRESHOLD, beginLoginAttempt, resetPasswordThrottles } from './auth.js'

const buildApp = async () => {
  const app = Fastify({ logger: false, trustProxy: 'loopback' })
  app.get('/ip', async (request) => ({ ip: request.ip }))
  await app.ready()
  return app
}

test('X-Forwarded-For is honored only when the socket peer is loopback', async () => {
  const app = await buildApp()
  try {
    const fromProxy = await app.inject({ method: 'GET', url: '/ip', remoteAddress: '127.0.0.1', headers: { 'x-forwarded-for': '192.168.0.50' } })
    assert.equal(fromProxy.json().ip, '192.168.0.50')

    const spoofed = await app.inject({ method: 'GET', url: '/ip', remoteAddress: '192.168.0.77', headers: { 'x-forwarded-for': '192.168.0.50' } })
    assert.equal(spoofed.json().ip, '192.168.0.77')
  } finally {
    await app.close()
  }
})

test('a login lockout for one client IP does not lock another client IP', () => {
  resetPasswordThrottles()
  for (let i = 0; i < ACCOUNT_LOCK_THRESHOLD; i += 1) {
    assert.equal(beginLoginAttempt('admin@example.com', '192.168.0.10').lockedMs, 0)
  }
  assert.ok(beginLoginAttempt('admin@example.com', '192.168.0.10').lockedMs > 0)
  assert.equal(beginLoginAttempt('admin@example.com', '192.168.0.11').lockedMs, 0)
  resetPasswordThrottles()
})
