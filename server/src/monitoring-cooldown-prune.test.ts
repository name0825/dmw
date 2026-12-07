import test, { after } from 'node:test'
import assert from 'node:assert/strict'

process.env.DB_PATH = ':memory:'
delete process.env.DISCORD_WEBHOOK_URL
delete process.env.SLACK_WEBHOOK_URL
delete process.env.TELEGRAM_BOT_TOKEN
delete process.env.TELEGRAM_CHAT_ID

const { closePool, initPool } = await import('./database/index.js')
const { updateOfflineStates, hasAlertCooldownFor } = await import('./services/monitoring.js')
const { handleDeleteDevice } = await import('./services/devices.js')
const db = await initPool()

after(async () => closePool())

const STALE = '2000-01-01T00:00:00.000Z'

test('deleting a device drops its alert cooldown entries', async () => {
  const result = await db.run(
    'INSERT INTO devices (name, mac_address, ip_address, last_seen, status, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    ['gone', 'AA:BB:CC:00:20:01', '192.168.1.60', STALE, 'ONLINE', STALE],
  )
  const deviceId = result.lastID as number

  await updateOfflineStates()
  assert.equal(hasAlertCooldownFor(deviceId), true)

  const reply = { code: () => reply, send: () => reply }
  await handleDeleteDevice({ params: { id: String(deviceId) } }, reply)

  assert.equal(hasAlertCooldownFor(deviceId), false)
})

test('deleting by a zero-padded id still drops the cooldown entries', async () => {
  const result = await db.run(
    'INSERT INTO devices (name, mac_address, ip_address, last_seen, status, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    ['padded', 'AA:BB:CC:00:20:02', '192.168.1.61', STALE, 'ONLINE', STALE],
  )
  const deviceId = result.lastID as number

  await updateOfflineStates()
  assert.equal(hasAlertCooldownFor(deviceId), true)

  const reply = { code: () => reply, send: () => reply }
  await handleDeleteDevice({ params: { id: `0${deviceId}` } }, reply)

  assert.equal(hasAlertCooldownFor(deviceId), false)
})
