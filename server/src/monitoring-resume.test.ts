import test, { after } from 'node:test'
import assert from 'node:assert/strict'

process.env.DB_PATH = ':memory:'
delete process.env.DISCORD_WEBHOOK_URL
delete process.env.SLACK_WEBHOOK_URL
delete process.env.TELEGRAM_BOT_TOKEN
delete process.env.TELEGRAM_CHAT_ID

const { closePool, initPool } = await import('./database/index.js')
const { markSchedulerTick, updateOfflineStates } = await import('./services/monitoring.js')
const db = await initPool()

after(async () => closePool())

const start = Date.now()
const at = (offsetMs: number) => new Date(start + offsetMs)

const seedDevice = async (mac: string, lastSeen: Date) => {
  const result = await db.run(
    'INSERT INTO devices (name, mac_address, ip_address, agent_paired, last_seen, status, updated_at) VALUES (?, ?, ?, 1, ?, ?, ?)',
    ['device', mac, '192.168.1.10', lastSeen.toISOString(), 'ONLINE', lastSeen.toISOString()],
  )
  return result.lastID as number
}

const state = async (id: number) => [
  (await db.get('SELECT status FROM devices WHERE id = ?', [id])).status,
  (await db.get('SELECT COUNT(*) AS count FROM alerts WHERE device_id = ?', [id])).count,
]

test('after downtime only devices silent past the grace go OFFLINE and alert', async () => {
  markSchedulerTick(start)
  const silent = await seedDevice('AA:BB:CC:00:01:01', at(-600_000))
  const reported = await seedDevice('AA:BB:CC:00:01:02', at(5_000))

  await updateOfflineStates(at(30_000))
  assert.deepEqual(await state(silent), ['ONLINE', 0])

  await updateOfflineStates(at(66_000))
  assert.deepEqual(await state(reported), ['OFFLINE', 1])
  assert.deepEqual(await state(silent), ['ONLINE', 0])

  await updateOfflineStates(at(361_000))
  assert.deepEqual(await state(silent), ['OFFLINE', 1])
})

test('a gap between ticks restarts the grace, regular ticks do not', async () => {
  markSchedulerTick(start)
  markSchedulerTick(start + 3_600_000)
  const id = await seedDevice('AA:BB:CC:00:01:03', at(3_000_000))

  await updateOfflineStates(at(3_610_000))
  assert.deepEqual(await state(id), ['ONLINE', 0])

  for (let offset = 3_610_000; offset <= 3_970_000; offset += 10_000) markSchedulerTick(start + offset)
  await updateOfflineStates(at(3_970_000))
  assert.deepEqual(await state(id), ['OFFLINE', 1])
})

test('a backward clock step restarts a bounded grace', async () => {
  markSchedulerTick(start + 10_000_000)
  markSchedulerTick(start + 5_000_000)
  const id = await seedDevice('AA:BB:CC:00:01:04', at(4_000_000))

  await updateOfflineStates(at(5_030_000))
  assert.deepEqual(await state(id), ['ONLINE', 0])

  await updateOfflineStates(at(5_361_000))
  assert.deepEqual(await state(id), ['OFFLINE', 1])
})
