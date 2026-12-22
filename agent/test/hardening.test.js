import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { collectWindowsMetrics } from '../src/metrics/windows.js'
import { parseVmStat } from '../src/metrics/unix.js'
import { ensureStateDir } from '../src/credentials.js'
import { autostartNodePath, installLauncher, stableNodePath } from '../src/autostart.js'
import { getSelfNetworkInfo } from '../src/network.js'

const brewNode = '/opt/homebrew/Cellar/node/22.1.0/bin/node'
const fakeFs = (links) => ({
  realpathSync: (file) => { if (!(file in links)) throw new Error('ENOENT'); return links[file] },
  existsSync: (file) => file in links,
})

test('a Homebrew Cellar node path resolves to the stable link', () => {
  const opt = '/opt/homebrew/opt/node/bin/node'
  const bin = '/opt/homebrew/bin/node'
  assert.equal(stableNodePath(brewNode, fakeFs({ [brewNode]: brewNode, [opt]: brewNode, [bin]: brewNode })), opt)
  assert.equal(stableNodePath(brewNode, fakeFs({ [brewNode]: brewNode, [opt]: '/other/node', [bin]: brewNode })), bin)
  assert.equal(stableNodePath(brewNode, fakeFs({ [brewNode]: brewNode, [bin]: '/other/node' })), brewNode)
  assert.equal(stableNodePath(brewNode, fakeFs({ [bin]: '/opt/homebrew/Cellar/node/23.0.0/bin/node' })), bin)
  assert.equal(stableNodePath(brewNode, fakeFs({})), brewNode)
  assert.equal(stableNodePath('/usr/local/bin/node', fakeFs({})), '/usr/local/bin/node')
})

test('the autostart entry keeps the opt link even after it moved to a newer version', () => {
  const opt = '/opt/homebrew/opt/node/bin/node'
  const upgraded = fakeFs({ [brewNode]: brewNode, [opt]: '/opt/homebrew/Cellar/node/23.0.0/bin/node' })
  assert.equal(autostartNodePath(brewNode, upgraded), opt)
  assert.equal(stableNodePath(brewNode, upgraded), brewNode)
  assert.equal(autostartNodePath(brewNode, fakeFs({ [brewNode]: brewNode })), brewNode)
})

test('the generated launcher spawns through the stable node path', () => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'dmw-launcher-'))
  const saved = process.env.DMW_STATE_DIR
  process.env.DMW_STATE_DIR = state
  try {
    const source = fs.readFileSync(installLauncher(), 'utf8')
    assert.match(source, /spawn\(stableNodePath\(\), /)
    const embedded = /const stableNodePath = ([\s\S]*?\n\});?\n/.exec(source)[1]
    const resolve = new Function('fs', `return (${embedded})`)(fs)
    assert.equal(resolve(brewNode, fakeFs({ '/opt/homebrew/bin/node': brewNode, [brewNode]: brewNode })), '/opt/homebrew/bin/node')
  } finally {
    if (saved === undefined) delete process.env.DMW_STATE_DIR
    else process.env.DMW_STATE_DIR = saved
    fs.rmSync(state, { recursive: true, force: true })
  }
})

test('network info follows the route to the server and otherwise puts virtual adapters last', async () => {
  const entry = (address, mac) => [{ family: 'IPv4', internal: false, address, mac }]
  const interfaces = {
    'vEthernet (WSL)': entry('172.20.0.1', '00:15:5d:00:00:01'),
    Ethernet: entry('192.168.0.5', 'aa:bb:cc:00:00:01'),
    'Wi-Fi': entry('10.0.0.5', 'aa:bb:cc:00:00:02'),
  }
  const pick = async (local) => (await getSelfNetworkInfo('http://server:3001', { interfaces, localAddressFor: async () => local })).ipAddress
  const log = console.log
  console.log = () => {}
  try {
    assert.equal(await pick('10.0.0.5'), '10.0.0.5')
    assert.equal(await pick(null), '192.168.0.5')
    assert.equal(await pick('127.0.0.1'), '192.168.0.5')
    assert.equal((await getSelfNetworkInfo('http://127.0.0.1:3001', { interfaces })).ipAddress, '192.168.0.5')
  } finally { console.log = log }
})

const quiet = async (fn) => {
  const original = console.warn
  const warnings = []
  console.warn = (message) => warnings.push(message)
  try { return [await fn(), warnings] } finally { console.warn = original }
}

test('macOS memory matches Activity Monitor and excludes file cache', () => {
  const stdout = [
    'Mach Virtual Memory Statistics: (page size of 16384 bytes)',
    'Pages free:                                3000.',
    'Pages active:                            400000.',
    'Pages inactive:                          190000.',
    'Pages speculative:                         5000.',
    'Pages wired down:                        100000.',
    'Pages purgeable:                          10000.',
    'Pages purged:                             20000.',
    'File-backed pages:                       380000.',
    'Anonymous pages:                         210000.',
    'Pages stored in compressor:              150000.',
    'Pages occupied by compressor:             50000.',
  ].join('\n')
  const usage = parseVmStat(stdout, 16 * 1024 ** 3)
  assert.ok(Math.abs(usage - 33.38) < 0.01, `got ${usage}`)
})

test('macOS memory returns undefined when vm_stat lacks needed fields', () => {
  assert.equal(parseVmStat('Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages active: 5.', 16 * 1024 ** 3), undefined)
})

test('windows metrics pass a timeout to PowerShell', async () => {
  let options
  const stdout = 'Cpu : 10\nFreeMem : 250\nTotalMem : 1000\nFreeDisk : 400\nTotalDisk : 1000\n'
  const metrics = await collectWindowsMetrics({ exec: async (_cmd, _args, opts) => { options = opts; return { stdout } } })
  assert.ok(options.timeout > 0 && options.timeout < 20000)
  assert.deepEqual(metrics, { cpuUsage: 10, memoryUsage: 75, diskUsage: 60 })
})

test('windows metrics return undefined fields when PowerShell times out', async () => {
  const [metrics, warnings] = await quiet(() => collectWindowsMetrics({
    exec: async () => { throw Object.assign(new Error('Command failed: timed out'), { killed: true, signal: 'SIGTERM' }) },
  }))
  assert.equal(metrics.cpuUsage, undefined)
  assert.equal(metrics.memoryUsage, undefined)
  assert.equal(metrics.diskUsage, undefined)
  assert.equal(warnings.length, 2)
})

test('windows disk temperature runs in its own PowerShell call so its failure keeps other metrics', async () => {
  const scripts = []
  const [metrics] = await quiet(() => collectWindowsMetrics({
    exec: async (_cmd, args) => {
      scripts.push(args[3])
      if (args[3].includes('Get-PhysicalDisk')) throw Object.assign(new Error('timed out'), { killed: true })
      return { stdout: 'Cpu : 10\nFreeMem : 250\nTotalMem : 1000\nDisk : C:|400|1000|\n' }
    },
  }))
  assert.equal(scripts.length, 2)
  assert.equal(scripts.filter((script) => script.includes('Get-PhysicalDisk')).length, 1)
  assert.deepEqual(metrics, { cpuUsage: 10, memoryUsage: 75, disks: [{ name: 'C:', usage: 60 }], diskUsage: 60 })

  const merged = await collectWindowsMetrics({
    exec: async (_cmd, args) => ({ stdout: args[3].includes('Get-PhysicalDisk') ? 'DiskTemp : C:|41\n' : 'Disk : C:|400|1000|\n' }),
    select: ['disk_usage', 'disk_temp'],
  })
  assert.deepEqual(merged, { disks: [{ name: 'C:', usage: 60, tempC: 41 }], diskUsage: 60 })
})

test('windows metrics return undefined (not 0) for unparseable fields', async () => {
  const metrics = await collectWindowsMetrics({ exec: async () => ({ stdout: 'Cpu : 5\ngarbage\n' }) })
  assert.equal(metrics.cpuUsage, 5)
  assert.equal(metrics.memoryUsage, undefined)
  assert.equal(metrics.diskUsage, undefined)
  assert.equal('memoryUsage' in metrics, false)
})

test('state dir is created with 0700 and existing dirs are chmodded on non-Windows', { skip: process.platform === 'win32' }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dmw-dir-'))
  try {
    const fresh = path.join(root, 'fresh')
    ensureStateDir(fresh)
    assert.equal(fs.statSync(fresh).mode & 0o777, 0o700)
    const existing = path.join(root, 'existing')
    fs.mkdirSync(existing, { mode: 0o755 })
    fs.chmodSync(existing, 0o755)
    ensureStateDir(existing)
    assert.equal(fs.statSync(existing).mode & 0o777, 0o700)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('windows state dir ACL is restricted once, at creation, via icacls args array', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dmw-acl-'))
  const previous = { user: process.env.USERNAME, domain: process.env.USERDOMAIN }
  process.env.USERNAME = 'tester'
  delete process.env.USERDOMAIN
  try {
    const calls = []
    const run = (...args) => { calls.push(args) }
    const dir = path.join(root, 'state')
    ensureStateDir(dir, { platform: 'win32', run })
    ensureStateDir(dir, { platform: 'win32', run })
    assert.equal(calls.length, 1)
    assert.equal(calls[0][0], 'icacls')
    assert.ok(Array.isArray(calls[0][1]))
    assert.equal(calls[0][1][0], dir)
    assert.ok(calls[0][1].some((arg) => arg.startsWith('tester:')))
    assert.ok(calls[0][1].some((arg) => arg.startsWith('*S-1-5-18:')))
    assert.ok(calls[0][1].some((arg) => arg.startsWith('*S-1-5-32-544:')))
  } finally {
    if (previous.user === undefined) delete process.env.USERNAME; else process.env.USERNAME = previous.user
    if (previous.domain === undefined) delete process.env.USERDOMAIN; else process.env.USERDOMAIN = previous.domain
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('windows ACL is applied to an existing dir without marker, and retried after failure', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dmw-aclmarker-'))
  const previous = { user: process.env.USERNAME, domain: process.env.USERDOMAIN }
  process.env.USERNAME = 'tester'
  delete process.env.USERDOMAIN
  const warn = console.warn
  try {
    const dir = path.join(root, 'state')
    fs.mkdirSync(dir)
    let calls = 0
    console.warn = () => {}
    ensureStateDir(dir, { platform: 'win32', run: () => { calls++; throw new Error('boom') } })
    console.warn = warn
    ensureStateDir(dir, { platform: 'win32', run: () => { calls++ } })
    ensureStateDir(dir, { platform: 'win32', run: () => { calls++ } })
    assert.equal(calls, 2)
    assert.ok(fs.existsSync(path.join(dir, '.acl-v1')))
  } finally {
    console.warn = warn
    if (previous.user === undefined) delete process.env.USERNAME; else process.env.USERNAME = previous.user
    if (previous.domain === undefined) delete process.env.USERDOMAIN; else process.env.USERDOMAIN = previous.domain
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('windows ACL failure only warns', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dmw-aclfail-'))
  const savedUser = process.env.USERNAME
  process.env.USERNAME ??= 'dmw-test'
  try {
    const [, warnings] = await quiet(() => ensureStateDir(path.join(root, 'state'), {
      platform: 'win32',
      run: () => { throw new Error('icacls boom') },
    }))
    assert.equal(warnings.length, 1)
    assert.match(warnings[0], /icacls boom/)
  } finally {
    if (savedUser === undefined) delete process.env.USERNAME
    fs.rmSync(root, { recursive: true, force: true })
  }
})
