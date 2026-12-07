import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

const moduleDir = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(moduleDir, '..')

const readDmwConfig = (): Record<string, string> => {
  const confPath = process.env.DMW_CONFIG || path.join(repoRoot, 'dmw.conf')
  const result: Record<string, string> = {}
  let content: string

  try {
    content = fs.readFileSync(confPath, 'utf-8')
  } catch {
    return result
  }

  for (const line of content.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const eq = trimmed.indexOf('=')
    if (eq === -1) continue
    const value = trimmed.slice(eq + 1).replace(/\s+#.*$/, '').trim()
    result[trimmed.slice(0, eq).trim()] = value.replace(/^(['"])(.*)\1$/, '$2')
  }

  return result
}

const dmwConf = readDmwConfig()
const serverPort = Number(process.env.PORT || process.env.SERVER_PORT || dmwConf.SERVER_PORT || 3001)
const wsPort = Number(process.env.WS_PORT || dmwConf.WS_PORT || serverPort + 1)
const devPort = Number(process.env.WEB_DEV_PORT || dmwConf.WEB_DEV_PORT || 5173)
const previewPort = Number(process.env.WEB_PREVIEW_PORT || dmwConf.WEB_PREVIEW_PORT || 4173)

type ForwardTarget = { setHeader: (name: string, value: string) => void; removeHeader: (name: string) => void }
type ForwardSource = { socket: { remoteAddress?: string }; headers: Record<string, string | string[] | undefined> }

const overwriteForwardedHeaders = (proxyReq: ForwardTarget, req: ForwardSource) => {
  for (const name of Object.keys(req.headers)) {
    if (name === 'forwarded' || name === 'x-real-ip' || name.startsWith('x-forwarded-')) proxyReq.removeHeader(name)
  }
  const remote = (req.socket.remoteAddress ?? '').replace(/^::ffff:/i, '')
  if (remote) proxyReq.setHeader('x-forwarded-for', remote)
  else proxyReq.removeHeader('x-forwarded-for')
}

const configureProxy = (proxyServer: { on: (event: string, listener: (...args: any[]) => void) => unknown }) => {
  proxyServer.on('proxyReq', (proxyReq: ForwardTarget, req: ForwardSource) => overwriteForwardedHeaders(proxyReq, req))
  proxyServer.on('proxyReqWs', (proxyReq: ForwardTarget, req: ForwardSource) => overwriteForwardedHeaders(proxyReq, req))
}

const apiResponseHeaders: Record<string, string> = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
}

const configureApiProxy = (proxyServer: Parameters<typeof configureProxy>[0]) => {
  configureProxy(proxyServer)
  proxyServer.on('proxyRes', (proxyRes: { headers: Record<string, string | string[] | undefined> }) => {
    Object.assign(proxyRes.headers, apiResponseHeaders)
  })
}

const proxy = {
  '/api': {
    target: `http://localhost:${serverPort}`,
    changeOrigin: true,
    rewrite: (p: string) => p.replace(/^\/api/, ''),
    configure: configureApiProxy,
  },
  '/ws': {
    target: `ws://localhost:${wsPort}`,
    ws: true,
    rewrite: (p: string) => p.replace(/^\/ws/, ''),
    configure: configureProxy,
  },
}

const securityHeaders = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self' ws: wss:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'",
}

export default defineConfig({
  plugins: [react()],
  server: {
    port: devPort,
    host: '0.0.0.0',
    proxy,
  },
  preview: {
    port: previewPort,
    host: '0.0.0.0',
    proxy,
    headers: securityHeaders,
  },
})
