import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import bcrypt from 'bcryptjs'

const databaseDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'dmw-server-isolation-test-'))
process.env.DB_PATH = path.join(databaseDirectory, 'dmw.db')

const { initPool, closePool, getDb, withTransaction } = await import('./index.js')
const { replaceDevDefaultAdminPasswords } = await import('./auth.js')

before(async () => {
  await initPool()
  await getDb().exec('CREATE TABLE IF NOT EXISTS iso_probe (id INTEGER PRIMARY KEY, label TEXT NOT NULL)')
})

after(async () => {
  await closePool()
  fs.rmSync(databaseDirectory, { recursive: true, force: true })
})

const labels = async (): Promise<string[]> =>
  (await getDb().all('SELECT label FROM iso_probe ORDER BY id')).map((row: any) => row.label)

test('a standalone write issued during a transaction that rolls back survives the rollback', async () => {
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  let started!: () => void
  const inside = new Promise<void>((resolve) => { started = resolve })

  const tx = withTransaction(async (db) => {
    await db.run('INSERT INTO iso_probe (label) VALUES (?)', ['tx-row'])
    started()
    await gate
    throw new Error('boom')
  })
  const txOutcome = tx.then(() => 'committed', () => 'rolled-back')

  await inside
  const standalone = getDb().run('INSERT INTO iso_probe (label) VALUES (?)', ['audit-row'])
  await new Promise((resolve) => setTimeout(resolve, 20))
  release()

  assert.equal(await txOutcome, 'rolled-back')
  await standalone
  assert.deepEqual(await labels(), ['audit-row'])
  await getDb().run('DELETE FROM iso_probe')
})

test('queries made through getDb() inside a transaction callback do not deadlock and roll back with it', async () => {
  await assert.rejects(
    withTransaction(async () => {
      await getDb().run('INSERT INTO iso_probe (label) VALUES (?)', ['inner'])
      throw new Error('boom')
    }),
    /boom/,
  )
  assert.deepEqual(await labels(), [])
})

test('production replaces a dev-default admin hash with the configured strong password and invalidates sessions', async () => {
  const db = getDb()
  const strong = 'a-very-strong-admin-password'
  const admin = await db.get('SELECT id, token_version FROM users WHERE role = ?', ['admin'])
  assert.ok(await bcrypt.compare('admin123', (await db.get('SELECT password_hash FROM users WHERE id = ?', [admin.id])).password_hash))

  await replaceDevDefaultAdminPasswords(db, { production: false, adminPassword: strong })
  assert.ok(await bcrypt.compare('admin123', (await db.get('SELECT password_hash FROM users WHERE id = ?', [admin.id])).password_hash))

  await replaceDevDefaultAdminPasswords(db, { production: true, adminPassword: strong })
  const after = await db.get('SELECT password_hash, token_version FROM users WHERE id = ?', [admin.id])
  assert.equal(await bcrypt.compare('admin123', after.password_hash), false)
  assert.ok(await bcrypt.compare(strong, after.password_hash))
  assert.equal(after.token_version, admin.token_version + 1)

  await replaceDevDefaultAdminPasswords(db, { production: true, adminPassword: 'another-strong-password' })
  const unchanged = await db.get('SELECT password_hash FROM users WHERE id = ?', [admin.id])
  assert.ok(await bcrypt.compare(strong, unchanged.password_hash))
})

test('production rotates an admin hash seeded with the .env placeholder password', async () => {
  const db = getDb()
  const placeholder = 'replace-with-strong-password'
  const strong = 'a-very-strong-admin-password'
  await db.run('UPDATE users SET password_hash = ? WHERE role = ?', [await bcrypt.hash(placeholder, 4), 'admin'])

  await assert.rejects(replaceDevDefaultAdminPasswords(db, { production: true, adminPassword: placeholder }), /known default password/)
  assert.ok(await bcrypt.compare(placeholder, (await db.get('SELECT password_hash FROM users WHERE role = ?', ['admin'])).password_hash))

  await replaceDevDefaultAdminPasswords(db, { production: true, adminPassword: strong })
  const after = await db.get('SELECT password_hash FROM users WHERE role = ?', ['admin'])
  assert.equal(await bcrypt.compare(placeholder, after.password_hash), false)
  assert.ok(await bcrypt.compare(strong, after.password_hash))
})

test('production refuses to start when the stored admin keeps the dev default and no strong ADMIN_PASSWORD is configured', async () => {
  const db = getDb()
  const hash = await bcrypt.hash('admin123', 4)
  await db.run('UPDATE users SET password_hash = ? WHERE role = ?', [hash, 'admin'])

  for (const adminPassword of ['', 'admin123', 'short']) {
    await assert.rejects(replaceDevDefaultAdminPasswords(db, { production: true, adminPassword }), /known default password/)
  }
  assert.ok(await bcrypt.compare('admin123', (await db.get('SELECT password_hash FROM users WHERE role = ?', ['admin'])).password_hash))
})
