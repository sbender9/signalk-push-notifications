import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { setImmediate } from 'node:timers'
import createPlugin from '../dist/index.js'

test('forwards credentials on alert, background and control pushes without logging them', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'signed-push-'))
  const configDir = path.join(dir, 'plugin-config-data')
  const devicesFile = path.join(configDir, 'push-notifications-devices.json')
  fs.mkdirSync(configDir)
  fs.writeFileSync(
    devicesFile,
    JSON.stringify({
      'device-token': {
        deviceToken: 'device-token',
        deviceName: 'iPhone',
        production: true,
        signedToken: 'device-credential',
        registeredPaths: {
          'electrical.switches.test.state': {
            controls: [
              { token: 'control-token' },
              { token: 'legacy-control-token' }
            ],
            widgets: [{ id: 'widget' }]
          }
        }
      },
      'legacy-device': {
        deviceToken: 'legacy-device',
        deviceName: 'Old iPhone',
        production: false,
        registeredPaths: {
          'electrical.switches.test.state': {
            controls: [{ token: 'old-device-control' }]
          }
        }
      }
    })
  )

  const server = new EventEmitter()
  server.listen = () => server
  server.close = () => {}
  t.mock.method(net, 'createServer', () => server)
  const fetch = t.mock.method(globalThis, 'fetch', async () => ({
    ok: true,
    text: async () => '{"body":{"failed":[]}}'
  }))
  const logs = []
  let onDelta
  const app = {
    config: { configPath: dir },
    debug: (...args) => logs.push(args),
    error: (...args) => logs.push(args),
    getSelfPath: () => undefined,
    subscriptionmanager: {
      subscribe: (_command, _unsubscribes, _onError, callback) => {
        onDelta = callback
      }
    }
  }
  const plugin = createPlugin(app)
  plugin.start({ secureApiGatewayUrl: 'https://example.com' })
  t.after(() => {
    plugin.stop()
    fs.unlinkSync(devicesFile)
    fs.rmdirSync(configDir)
    fs.rmdirSync(dir)
  })

  onDelta({
    updates: [
      {
        values: [
          {
            path: 'notifications.test',
            value: { message: 'Test', state: 'warn', method: ['sound'] }
          }
        ]
      }
    ]
  })
  const switchDelta = (value) => ({
    updates: [{ values: [{ path: 'electrical.switches.test.state', value }] }]
  })
  onDelta(switchDelta(false))
  onDelta(switchDelta(true))
  await new Promise((resolve) => setImmediate(resolve))

  assert.equal(fetch.mock.callCount(), 4)
  const requests = fetch.mock.calls.map(({ arguments: args }) => ({
    route: args[0].pathname,
    body: JSON.parse(args[1].body)
  }))
  const alert = requests.find(({ body }) => body.type === 'alert').body
  assert.deepEqual(alert.tokens, [
    {
      token: 'device-token',
      production: true,
      signedToken: 'device-credential'
    },
    { token: 'legacy-device', production: false }
  ])
  const background = requests.find(
    ({ body }) => body.type === 'background'
  ).body
  assert.deepEqual(background.tokens, [
    {
      token: 'device-token',
      production: true,
      signedToken: 'device-credential'
    }
  ])
  const control = requests.find(
    ({ route, body }) =>
      route === '/sendControlUpdate' && body.production === true
  ).body
  assert.deepEqual(control.tokens, ['control-token', 'legacy-control-token'])
  assert.equal(control.deviceToken, 'device-token')
  assert.equal(control.signedToken, 'device-credential')
  assert.equal(control.signedTokens, undefined)
  const legacyControl = requests.find(
    ({ route, body }) =>
      route === '/sendControlUpdate' &&
      body.tokens.includes('old-device-control')
  ).body
  assert.deepEqual(legacyControl, {
    production: false,
    tokens: ['old-device-control']
  })
  assert.doesNotMatch(JSON.stringify(logs), /device-credential/)
})
