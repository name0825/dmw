import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import bcrypt from 'bcryptjs'

const databaseDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'dmw-server-boot-rotation-test-'))
const strong = 'a-very-strong-admin-password'
const placeholder = 'replace-with-strong-password'
process.env.NODE_ENV = 'production'
process.env.DB_PATH = path.join(databaseDirectory, 'dmw.db')
process.env.ADMIN_PASSWORD = strong

const { initPool, closePool } = await import('./index.js')

test('a fresh production initPool rotates a placeholder-seeded admin instead of failing to boot', async () => {
  try {
    const first = await initPool()
    await first.run('UPDATE users SET password_hash = ? WHERE role = ?', [await bcrypt.hash(placeholder, 4), 'admin'])
    await closePool()

    const db = await initPool()
    const row = await db.get('SELECT password_hash FROM users WHERE role = ?', ['admin'])
    assert.equal(await bcrypt.compare(placeholder, row.password_hash), false)
    assert.ok(await bcrypt.compare(strong, row.password_hash))
  } finally {
    await closePool()
    fs.rmSync(databaseDirectory, { recursive: true, force: true })
  }
})
