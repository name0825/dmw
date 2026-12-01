import test, { after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import bcrypt from 'bcryptjs'
import Fastify from 'fastify'

const databaseDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'dmw-server-integration-agent-update-test-'))
process.env.DB_PATH = path.join(databaseDirectory, 'dmw.db')

const { initPool, closePool, getDb } = await import('./database/index.js')
const { API_KEY_HINT_LEN } = await import('./services/agent.js')
const { ADMIN_EMAIL } = await import('./config.js')
const { AGENT_UPDATE_TIMEOUT_MESSAGE } = await import('./config/constants.js')
const { authMiddleware } = await import('./middleware/auth.js')
const { isPublicRoute, createToken } = await import('./auth.js')
const { registerAgentRoutes } = await import('./routes/agent.js')
const { registerDeviceRoutes } = await import('./routes/devices.js')

const buildApp = () => {
  const app = Fastify()
  app.addHook('preHandler', async (request: any, reply: any) => {
    if (!isPublicRoute(request.url)) await authMiddleware(request, reply)
  })
  registerDeviceRoutes(app)
  registerAgentRoutes(app)
  return app
}

const adminAuthHeader = async () => {
  const admin = await getDb().get('SELECT token_version FROM users WHERE email = ?', [ADMIN_EMAIL])
  return { authorization: `Bearer ${createToken(ADMIN_EMAIL, admin.token_version ?? 0)}` }
}

const seedDevice = async (apiKey: string, { paired = true, version = '1.0.0' } = {}) => {
  const now = new Date().toISOString()
  const result = await getDb().run(
    'INSERT INTO devices (name, mac_address, ip_address, agent_key_hash, agent_key_hint, agent_paired, paired_at, last_seen, status, agent_version, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ['Agent Device', 'AA:BB:CC:DD:EE:30', '192.168.1.80', await bcrypt.hash(apiKey, 10), apiKey.slice(0, API_KEY_HINT_LEN), paired ? 1 : 0, now, now, 'ONLINE', version, now],
  )
  return result.lastID as number
}

const heartbeat = (app: any, apiKey: string, payload: Record<string, unknown> = {}) =>
  app.inject({ method: 'POST', url: '/agent/heartbeat', headers: { authorization: `Bearer ${apiKey}` }, payload })

const requestUpdate = async (app: any, id: number) =>
  app.inject({ method: 'POST', url: `/devices/${id}/agent-update`, headers: await adminAuthHeader() })

const updateRow = (id: number) =>
  getDb().get('SELECT update_state, update_message, agent_version FROM devices WHERE id = ?', [id])

beforeEach(async () => {
  await initPool()
  await getDb().exec('DELETE FROM devices; DELETE FROM device_metrics_latest; DELETE FROM device_metrics_history;')
})

after(async () => {
  await closePool()
  fs.rmSync(databaseDirectory, { recursive: true, force: true })
})

test('an update request is resent with the same id until the agent acknowledges it', async () => {
  const app = buildApp()
  try {
    const apiKey = 'update-flow-key-1234567890'
    const id = await seedDevice(apiKey)

    const requested = await requestUpdate(app, id)
    assert.equal(requested.statusCode, 200)
    assert.deepEqual(requested.json(), { status: 'requested' })
    assert.equal((await updateRow(id)).update_state, 'requested')

    const first = await heartbeat(app, apiKey, { agentVersion: '1.0.0' })
    assert.equal(first.statusCode, 200)
    assert.equal(first.json().update, true)
    const updateId = first.json().updateId
    assert.equal(typeof updateId, 'string')
    assert.equal((await updateRow(id)).update_state, 'delivered')

    const second = await heartbeat(app, apiKey, { agentVersion: '1.0.0' })
    assert.equal(second.json().update, true)
    assert.equal(second.json().updateId, updateId)
    assert.equal((await updateRow(id)).update_state, 'delivered')

    const mismatched = await heartbeat(app, apiKey, { agentVersion: '1.0.0', updateReport: { state: 'installing', requestId: 'other-request' } })
    assert.equal(mismatched.json().updateId, updateId)
    assert.equal((await updateRow(id)).update_state, 'delivered')

    const acked = await heartbeat(app, apiKey, { agentVersion: '1.0.0', updateReport: { state: 'installing', requestId: updateId } })
    assert.equal('update' in acked.json(), false)
    assert.equal((await updateRow(id)).update_state, 'installing')

    await heartbeat(app, apiKey, { agentVersion: '1.0.0', updateReport: { state: 'failed', message: '최신 릴리스가 이전에 롤백된 버전이라 설치를 차단했습니다', requestId: updateId } })
    const row = await updateRow(id)
    assert.equal(row.update_state, 'failed')
    assert.equal(row.update_message, '최신 릴리스가 이전에 롤백된 버전이라 설치를 차단했습니다')
  } finally {
    await app.close()
  }
})

test('an agent update report is stored with its message, and invalid reports are ignored', async () => {
  const app = buildApp()
  try {
    const apiKey = 'update-report-key-1234567890'
    const id = await seedDevice(apiKey)
    await requestUpdate(app, id)
    await heartbeat(app, apiKey, { agentVersion: '1.0.0' })

    for (const bad of [{ state: 'updated' }, { state: 'failed', message: 'x'.repeat(201) }, { state: 'failed', message: 5 }, 'failed', { state: 'installing', requestId: 5 }, { state: 'installing', requestId: 'x'.repeat(65) }]) {
      const response = await heartbeat(app, apiKey, { agentVersion: '1.0.0', updateReport: bad })
      assert.equal(response.statusCode, 200)
      assert.equal((await updateRow(id)).update_state, 'delivered')
    }

    await heartbeat(app, apiKey, { agentVersion: '1.0.0', updateReport: { state: 'installing' } })
    assert.equal((await updateRow(id)).update_state, 'installing')

    await heartbeat(app, apiKey, { agentVersion: '1.0.0', updateReport: { state: 'failed', message: '  GitHub HTTP 500  ' } })
    const row = await updateRow(id)
    assert.equal(row.update_state, 'failed')
    assert.equal(row.update_message, 'GitHub HTTP 500')

    await heartbeat(app, apiKey, { agentVersion: '1.0.0', updateReport: { state: 'up_to_date' } })
    assert.equal((await updateRow(id)).update_state, 'failed')
  } finally {
    await app.close()
  }
})

test('re-requesting while installing is not overwritten by the agent report and is delivered next', async () => {
  const app = buildApp()
  try {
    const apiKey = 'update-rerequest-key-1234567890'
    const id = await seedDevice(apiKey)
    await requestUpdate(app, id)
    await heartbeat(app, apiKey, { agentVersion: '1.0.0' })
    await heartbeat(app, apiKey, { agentVersion: '1.0.0', updateReport: { state: 'installing' } })

    await requestUpdate(app, id)
    assert.equal((await updateRow(id)).update_state, 'requested')

    const response = await heartbeat(app, apiKey, { agentVersion: '1.0.0', updateReport: { state: 'failed', message: 'stale' } })
    assert.equal(response.json().update, true)
    const row = await updateRow(id)
    assert.equal(row.update_state, 'delivered')
    assert.equal(row.update_message, null)
  } finally {
    await app.close()
  }
})

test('a report without a delivered request does not change the update state', async () => {
  const app = buildApp()
  try {
    const apiKey = 'update-unsolicited-key-1234567890'
    const id = await seedDevice(apiKey)
    await heartbeat(app, apiKey, { agentVersion: '1.0.0', updateReport: { state: 'failed', message: 'nope' } })
    assert.equal((await updateRow(id)).update_state, null)
  } finally {
    await app.close()
  }
})

test('a version change after delivery marks the update as updated', async () => {
  const app = buildApp()
  try {
    const apiKey = 'update-version-key-1234567890'
    const id = await seedDevice(apiKey)
    await requestUpdate(app, id)
    await heartbeat(app, apiKey, { agentVersion: '1.0.0' })
    await heartbeat(app, apiKey, { agentVersion: '1.0.0', updateReport: { state: 'installing' } })

    const response = await heartbeat(app, apiKey, { agentVersion: '1.1.0' })
    assert.equal(response.statusCode, 200)
    assert.equal('update' in response.json(), false)
    const row = await updateRow(id)
    assert.equal(row.update_state, 'updated')
    assert.equal(row.agent_version, '1.1.0')
  } finally {
    await app.close()
  }
})

test('an update can only be requested for an existing paired device by an authenticated user', async () => {
  const app = buildApp()
  try {
    const unpairedId = await seedDevice('update-unpaired-key-1234567890', { paired: false })

    assert.equal((await requestUpdate(app, unpairedId)).statusCode, 409)
    assert.equal((await updateRow(unpairedId)).update_state, null)
    assert.equal((await requestUpdate(app, unpairedId + 1000)).statusCode, 404)

    const anonymous = await app.inject({ method: 'POST', url: `/devices/${unpairedId}/agent-update` })
    assert.equal(anonymous.statusCode, 401)

    const latest = await app.inject({ method: 'GET', url: '/agent-release/latest' })
    assert.equal(latest.statusCode, 401)
  } finally {
    await app.close()
  }
})

test('a delivered or installing update with no progress for over 15 minutes becomes failed, a fresh one is unchanged', async () => {
  const app = buildApp()
  try {
    const apiKey = 'update-stale-key-1234567890'
    const id = await seedDevice(apiKey)
    const setState = (state: string, ageMs: number) =>
      getDb().run('UPDATE devices SET update_state = ?, update_message = NULL, update_state_at = ? WHERE id = ?', [state, new Date(Date.now() - ageMs).toISOString(), id])

    await setState('delivered', 60 * 1000)
    await heartbeat(app, apiKey, { agentVersion: '1.0.0' })
    assert.equal((await updateRow(id)).update_state, 'delivered')

    await setState('delivered', 16 * 60 * 1000)
    const response = await heartbeat(app, apiKey, { agentVersion: '1.0.0' })
    assert.equal(response.statusCode, 200)
    assert.equal('update' in response.json(), false)
    const row = await updateRow(id)
    assert.equal(row.update_state, 'failed')
    assert.equal(row.update_message, '에이전트가 응답하지 않아 업데이트 시간이 초과되었습니다')

    await setState('installing', 16 * 60 * 1000)
    await heartbeat(app, apiKey, { agentVersion: '1.0.0' })
    assert.equal((await updateRow(id)).update_state, 'failed')

    await setState('installing', 16 * 60 * 1000)
    await heartbeat(app, apiKey, { agentVersion: '1.1.0' })
    assert.equal((await updateRow(id)).update_state, 'updated')
  } finally {
    await app.close()
  }
})

test('the monitoring sweep fails stale delivered/installing updates without any heartbeat', async () => {
  const { updateOfflineStates } = await import('./services/monitoring.js')
  const apiKey = 'update-sweep-key-1234567890'
  const id = await seedDevice(apiKey)
  const setState = (state: string, ageMs: number) =>
    getDb().run('UPDATE devices SET update_state = ?, update_message = NULL, update_state_at = ? WHERE id = ?', [state, new Date(Date.now() - ageMs).toISOString(), id])

  await setState('installing', 60 * 1000)
  await updateOfflineStates()
  assert.equal((await updateRow(id)).update_state, 'installing')

  for (const state of ['delivered', 'installing']) {
    await setState(state, 16 * 60 * 1000)
    await updateOfflineStates()
    const row = await updateRow(id)
    assert.equal(row.update_state, 'failed')
    assert.equal(row.update_message, AGENT_UPDATE_TIMEOUT_MESSAGE)
  }

  await setState('requested', 16 * 60 * 1000)
  await updateOfflineStates()
  assert.equal((await updateRow(id)).update_state, 'requested')
})

test('an explicit empty disk list clears the stored snapshot, an omitted one preserves it', async () => {
  const app = buildApp()
  try {
    const apiKey = 'disk-clear-key-1234567890'
    const id = await seedDevice(apiKey)
    await getDb().run('UPDATE devices SET metric_selection = ? WHERE id = ?', [JSON.stringify(['disk_temp']), id])
    const disksJson = async () => (await getDb().get('SELECT disks_json FROM device_metrics_latest WHERE device_id = ?', [id]))?.disks_json

    await heartbeat(app, apiKey, { disks: [{ name: 'C:', tempC: 40 }] })
    assert.deepEqual(JSON.parse(await disksJson()), [{ name: 'C:', tempC: 40 }])

    await heartbeat(app, apiKey, { cpuUsage: 1 })
    assert.deepEqual(JSON.parse(await disksJson()), [{ name: 'C:', tempC: 40 }])

    await heartbeat(app, apiKey, { disks: [] })
    assert.deepEqual(JSON.parse(await disksJson()), [])
  } finally {
    await app.close()
  }
})

test('a timed-out update becomes updated when the new version reports, other failures stay failed', async () => {
  const app = buildApp()
  try {
    const apiKey = 'update-timeout-recover-key-1234567890'
    const id = await seedDevice(apiKey)
    await getDb().run(
      "UPDATE devices SET update_state = 'installing', update_message = NULL, update_state_at = ? WHERE id = ?",
      [new Date(Date.now() - 16 * 60 * 1000).toISOString(), id],
    )
    await heartbeat(app, apiKey, { agentVersion: '1.0.0' })
    const timedOut = await updateRow(id)
    assert.equal(timedOut.update_state, 'failed')
    assert.equal(timedOut.update_message, AGENT_UPDATE_TIMEOUT_MESSAGE)

    await heartbeat(app, apiKey, { agentVersion: '1.1.0' })
    const recovered = await updateRow(id)
    assert.equal(recovered.update_state, 'updated')
    assert.equal(recovered.update_message, null)

    await getDb().run(
      "UPDATE devices SET update_state = 'failed', update_message = 'GitHub HTTP 500', update_state_at = ? WHERE id = ?",
      [new Date().toISOString(), id],
    )
    await heartbeat(app, apiKey, { agentVersion: '1.2.0' })
    const other = await updateRow(id)
    assert.equal(other.update_state, 'failed')
    assert.equal(other.update_message, 'GitHub HTTP 500')
  } finally {
    await app.close()
  }
})

test('a non-admin user cannot request an agent update', async () => {
  const app = buildApp()
  try {
    const id = await seedDevice('update-nonadmin-key-1234567890')
    const email = 'plain-user@example.com'
    await getDb().run(
      "INSERT OR IGNORE INTO users (email, password_hash, role, created_at) VALUES (?, 'unused-hash', 'user', ?)",
      [email, new Date().toISOString()],
    )
    const user = await getDb().get('SELECT token_version FROM users WHERE email = ?', [email])
    const response = await app.inject({
      method: 'POST',
      url: `/devices/${id}/agent-update`,
      headers: { authorization: `Bearer ${createToken(email, user.token_version ?? 0)}` },
    })
    assert.equal(response.statusCode, 403)
    assert.equal((await updateRow(id)).update_state, null)
  } finally {
    await app.close()
  }
})

test('the update state is exposed by GET /devices', async () => {
  const app = buildApp()
  try {
    const id = await seedDevice('update-list-key-1234567890')
    await requestUpdate(app, id)
    const response = await app.inject({ method: 'GET', url: '/devices', headers: await adminAuthHeader() })
    const device = response.json().devices.find((item: any) => item.id === id)
    assert.equal(device.update_state, 'requested')
    assert.ok(device.update_state_at)
  } finally {
    await app.close()
  }
})
