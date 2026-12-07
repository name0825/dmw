import test from 'node:test'
import assert from 'node:assert/strict'

import { notifyAlerts } from './notifications.js'

test('sends Telegram alerts with the configured bot credentials', async () => {
  const previousFetch = globalThis.fetch
  const previousDiscordWebhook = process.env.DISCORD_WEBHOOK_URL
  const previousSlackWebhook = process.env.SLACK_WEBHOOK_URL
  const previousTelegramBotToken = process.env.TELEGRAM_BOT_TOKEN
  const previousTelegramChatId = process.env.TELEGRAM_CHAT_ID
  const calls: Array<{ input: Parameters<typeof fetch>[0], init: Parameters<typeof fetch>[1] }> = []

  try {
    delete process.env.DISCORD_WEBHOOK_URL
    delete process.env.SLACK_WEBHOOK_URL
    process.env.TELEGRAM_BOT_TOKEN = '123456:token'
    process.env.TELEGRAM_CHAT_ID = '-100123'
    globalThis.fetch = async (input, init) => {
      calls.push({ input, init })
      return new Response(null, { status: 200 })
    }

    await notifyAlerts([{
      deviceId: 42,
      deviceName: 'NAS',
      level: 'critical',
      metric: 'offline',
      value: 0,
      message: '디바이스가 오프라인 상태가 되었습니다.',
      createdAt: '2026-09-16T00:00:00.000Z',
    }])

    assert.equal(calls.length, 1)
    assert.equal(calls[0].input, 'https://api.telegram.org/bot123456:token/sendMessage')
    assert.deepEqual(JSON.parse(String(calls[0].init?.body)), {
      chat_id: '-100123',
      text: 'DMW Alert\n[NAS] OFFLINE · 디바이스가 오프라인 상태가 되었습니다.',
    })
  } finally {
    globalThis.fetch = previousFetch

    if (previousDiscordWebhook === undefined) delete process.env.DISCORD_WEBHOOK_URL
    else process.env.DISCORD_WEBHOOK_URL = previousDiscordWebhook

    if (previousSlackWebhook === undefined) delete process.env.SLACK_WEBHOOK_URL
    else process.env.SLACK_WEBHOOK_URL = previousSlackWebhook

    if (previousTelegramBotToken === undefined) delete process.env.TELEGRAM_BOT_TOKEN
    else process.env.TELEGRAM_BOT_TOKEN = previousTelegramBotToken

    if (previousTelegramChatId === undefined) delete process.env.TELEGRAM_CHAT_ID
    else process.env.TELEGRAM_CHAT_ID = previousTelegramChatId
  }
})

const withWebhookEnv = async (env: Record<string, string>, run: (calls: Array<{ input: unknown, body: any }>) => Promise<void>) => {
  const keys = ['DISCORD_WEBHOOK_URL', 'SLACK_WEBHOOK_URL', 'TELEGRAM_BOT_TOKEN', 'TELEGRAM_CHAT_ID']
  const previousFetch = globalThis.fetch
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]))
  const calls: Array<{ input: unknown, body: any }> = []

  try {
    for (const key of keys) delete process.env[key]
    Object.assign(process.env, env)
    globalThis.fetch = async (input, init) => {
      calls.push({ input, body: JSON.parse(String(init?.body)) })
      return new Response(null, { status: 200 })
    }
    await run(calls)
  } finally {
    globalThis.fetch = previousFetch
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key]
      else process.env[key] = previous[key]
    }
  }
}

const hostileAlert = {
  deviceId: 7,
  deviceName: '<!channel> [x](http://evil.example) @everyone',
  level: 'critical' as const,
  metric: 'offline' as const,
  value: 0,
  message: '<!here> <@U123> & more',
  createdAt: '2026-09-16T00:00:00.000Z',
}

test('Slack alerts escape control characters in device names and messages', async () => {
  await withWebhookEnv({ SLACK_WEBHOOK_URL: 'https://hooks.slack.example/T/B/X' }, async (calls) => {
    await notifyAlerts([hostileAlert])

    assert.equal(calls.length, 1)
    const text: string = calls[0].body.text
    assert.ok(!text.includes('<!channel>'))
    assert.ok(!text.includes('<!here>'))
    assert.ok(!text.includes('<@U123>'))
    assert.ok(text.includes('&lt;!channel&gt;'))
    assert.ok(text.includes('&amp; more'))
  })
})

test('Discord alerts suppress mentions and neutralize markdown links', async () => {
  await withWebhookEnv({ DISCORD_WEBHOOK_URL: 'https://discord.com/api/webhooks/1/x' }, async (calls) => {
    await notifyAlerts([hostileAlert])

    assert.equal(calls.length, 1)
    assert.deepEqual(calls[0].body.allowed_mentions, { parse: [] })
    const description: string = calls[0].body.embeds[0].description
    assert.ok(!/(^|[^\\])\[x\]\(/.test(description))
    assert.ok(description.includes('\\[x\\]\\(http'))
    assert.ok(!description.includes('@everyone'))
    assert.ok(!description.includes('<!here>'))
  })
})

test('Discord truncation never cuts inside an escape sequence', async () => {
  await withWebhookEnv({ DISCORD_WEBHOOK_URL: 'https://discord.com/api/webhooks/1/x' }, async (calls) => {
    for (const filler of ['*', '@', 'a*', 'a@']) {
      calls.length = 0
      await notifyAlerts([{ ...hostileAlert, deviceName: 'n', message: filler.repeat(4000) }])

      const description: string = calls[0].body.embeds[0].description
      assert.ok(description.length <= 4096)
      assert.ok(description.length >= 4094)
      const stripped = description.replace(/\\[\s\S]|@​/g, '')
      assert.ok(!stripped.includes('\\'))
      assert.ok(!stripped.includes('@'))
      assert.ok(!description.endsWith('\\') || description.endsWith('\\\\'))
    }
  })
})

test('Alert metric is upper-cased before escaping so entities stay intact', async () => {
  await withWebhookEnv({ SLACK_WEBHOOK_URL: 'https://hooks.slack.example/T/B/X' }, async (calls) => {
    await notifyAlerts([{ ...hostileAlert, metric: '<b>&cpu' }])

    assert.ok(calls[0].body.text.includes('&lt;B&gt;&amp;CPU 0%'))
    assert.ok(!calls[0].body.text.includes('&LT;'))
  })
})

test('Telegram alerts stay plain text without parse_mode', async () => {
  await withWebhookEnv({ TELEGRAM_BOT_TOKEN: '123456:token', TELEGRAM_CHAT_ID: '-100123' }, async (calls) => {
    await notifyAlerts([hostileAlert])

    assert.equal(calls.length, 1)
    assert.equal(calls[0].body.parse_mode, undefined)
    assert.equal(
      calls[0].body.text,
      'DMW Alert\n[<!channel> [x](http://evil.example) @everyone] OFFLINE · <!here> <@U123> & more',
    )
  })
})
