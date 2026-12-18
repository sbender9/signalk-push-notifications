import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { setImmediate, setTimeout } from 'node:timers'
import {
  credentialRejections,
  GatewayHttpError,
  invokeGateway,
  parseResponseBody
} from '../dist/gateway.js'
import createPlugin from '../dist/index.js'

// A proxy-integration push route response.
function reply(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, body: JSON.stringify(body) }
}

test('parses JSON response bodies', () => {
  assert.deepEqual(parseResponseBody('{"failed":[]}'), { failed: [] })
  assert.equal(parseResponseBody('not json'), undefined)
})

test('includes the response body in gateway HTTP errors', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => ({
    ok: false,
    status: 403,
    text: async () => '{"error":"invalid signed token"}'
  }))
  await assert.rejects(
    invokeGateway('https://example.com', 'sendControlUpdate', {}),
    (error) =>
      error instanceof GatewayHttpError &&
      error.status === 403 &&
      error.body === '{"error":"invalid signed token"}' &&
      /HTTP 403/.test(error.message)
  )
})

test('extracts well-formed credential rejections only', () => {
  assert.deepEqual(credentialRejections(undefined), [])
  assert.deepEqual(credentialRejections({ rejected: 'nope' }), [])
  assert.deepEqual(
    credentialRejections({
      rejected: [
        { token: 'a', production: true, reason: 'expired' },
        { token: 1, reason: 'invalid' },
        null
      ]
    }),
    [{ token: 'a', production: true, reason: 'expired' }]
  )
})

function startPlugin(t, devices, respond) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'push-response-'))
  const configDir = path.join(dir, 'plugin-config-data')
  const devicesFile = path.join(configDir, 'push-notifications-devices.json')
  fs.mkdirSync(configDir)
  fs.writeFileSync(devicesFile, JSON.stringify(devices))

  const server = new EventEmitter()
  server.listen = () => server
  server.close = () => {}
  t.mock.method(net, 'createServer', () => server)
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const { ok, status, body } = respond(url.pathname, JSON.parse(init.body))
    return { ok, status, text: async () => body }
  })

  const errors = []
  const routes = {}
  let onDelta
  const app = {
    config: { configPath: dir },
    debug: () => {},
    error: (...args) => errors.push(args.join(' ')),
    getSelfPath: () => undefined,
    subscriptionmanager: {
      subscribe: (_command, _unsubscribes, _onError, callback) => {
        onDelta = callback
      }
    }
  }
  const plugin = createPlugin(app)
  plugin.start({})
  plugin.signalKApiRoutes({
    post: (route, handler) => {
      routes[route] = handler
    }
  })
  t.after(() => {
    plugin.stop()
    fs.unlinkSync(devicesFile)
    fs.rmdirSync(configDir)
    fs.rmdirSync(dir)
  })

  const settle = () => new Promise((resolve) => setImmediate(resolve))
  return {
    errors,
    devicesFile,
    async notify(state = 'warn') {
      onDelta({
        updates: [
          {
            values: [
              {
                path: 'notifications.test',
                value: { message: 'Test', state, method: ['sound'] }
              }
            ]
          }
        ]
      })
      await settle()
    },
    async switchTo(value) {
      onDelta({
        updates: [
          { values: [{ path: 'electrical.switches.test.state', value }] }
        ]
      })
      await settle()
    },
    deviceEnabled(body) {
      const result = { status: 200 }
      routes['/wsk/push/deviceEnabled'](
        { body },
        {
          status: (status) => {
            result.status = status
          },
          send: (text) => {
            result.text = text
          },
          json: (value) => {
            result.json = value
          }
        }
      )
      return result
    },
    async register(device) {
      await new Promise((resolve) =>
        routes['/wsk/push/registerDevice'](
          { body: device },
          { status: () => {}, send: resolve }
        )
      )
    }
  }
}

test('logs each rejected device credential once, by device name, until it re-registers', async (t) => {
  const device = {
    deviceToken: 'device-token',
    deviceName: 'Test iPhone',
    production: true,
    signedToken: 'expired-credential'
  }
  const plugin = startPlugin(t, { 'device-token': device }, (route) =>
    route.endsWith('/sendAlertPush')
      ? reply({
          production: {},
          dev: {},
          rejected: [
            { token: 'device-token', production: true, reason: 'expired' }
          ]
        })
      : reply({})
  )

  await plugin.notify('warn')
  await plugin.notify('alarm')
  const expiredErrors = plugin.errors.filter((e) => e.includes('has expired'))
  assert.equal(expiredErrors.length, 1)
  assert.match(expiredErrors[0], /Test iPhone/)
  assert.doesNotMatch(
    plugin.errors.join('\n'),
    /device-token|expired-credential/
  )

  await plugin.register({ ...device, signedToken: 'renewed-credential' })
  await plugin.notify('warn')
  assert.equal(
    plugin.errors.filter((e) => e.includes('has expired')).length,
    2
  )
})

test('logs push relay errors with their status', async (t) => {
  const plugin = startPlugin(
    t,
    {
      'device-token': {
        deviceToken: 'device-token',
        deviceName: 'iPad',
        production: true
      }
    },
    () => reply({ error: 'invalid signed token' }, 403)
  )
  await plugin.notify()
  assert.ok(
    plugin.errors.some(
      (e) =>
        e.includes('sendAlertPush') &&
        e.includes('403') &&
        e.includes('invalid signed token')
    )
  )
})

test('logs the rejected credential when a control request is refused', async (t) => {
  const plugin = startPlugin(
    t,
    {
      'device-token': {
        deviceToken: 'device-token',
        deviceName: 'Test iPad',
        production: true,
        signedToken: 'stale-credential',
        registeredPaths: {
          'electrical.switches.test.state': {
            controls: [{ token: 'control' }]
          }
        }
      }
    },
    (route) =>
      route.endsWith('/sendControlUpdate')
        ? reply(
            {
              error: 'invalid signed token',
              rejected: [
                { token: 'device-token', production: true, reason: 'expired' }
              ]
            },
            403
          )
        : reply({})
  )
  await plugin.switchTo(false)
  await plugin.switchTo(true)
  await new Promise((resolve) => setImmediate(resolve))
  assert.ok(plugin.errors.some((e) => /HTTP 403: invalid signed token/.test(e)))
  assert.ok(plugin.errors.some((e) => /Test iPad has expired/.test(e)))
  assert.doesNotMatch(plugin.errors.join('\n'), /stale-credential/)
})

test('removes control tokens APNs reports as bad', async (t) => {
  let resolveSave
  const saved = new Promise((resolve) => {
    resolveSave = resolve
  })
  const open = fs.promises.open.bind(fs.promises)
  t.mock.method(fs.promises, 'open', async (...args) => {
    const file = await open(...args)
    const close = file.close.bind(file)
    file.close = async () => {
      await close()
      resolveSave()
    }
    return file
  })
  const plugin = startPlugin(
    t,
    {
      'device-token': {
        deviceToken: 'device-token',
        deviceName: 'iPhone',
        production: true,
        registeredPaths: {
          'electrical.switches.test.state': {
            controls: [{ token: 'bad-control' }, { token: 'good-control' }]
          }
        }
      }
    },
    (route) =>
      route.endsWith('/sendControlUpdate')
        ? reply({
            sent: [{ device: 'good-control' }],
            failed: [
              {
                device: 'bad-control',
                status: 400,
                response: { reason: 'BadDeviceToken' }
              }
            ],
            rejected: []
          })
        : reply({})
  )
  await plugin.switchTo(false)
  await plugin.switchTo(true)
  await Promise.race([
    saved,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error('Device save timed out')), 1000).unref()
    )
  ])
  const devices = JSON.parse(fs.readFileSync(plugin.devicesFile, 'utf8'))
  assert.deepEqual(
    devices['device-token'].registeredPaths['electrical.switches.test.state']
      .controls,
    [{ token: 'good-control' }]
  )
})

test('deviceEnabled reports whether a signed credential is stored, by hash only', (t) => {
  const plugin = startPlugin(
    t,
    {
      signed: {
        deviceToken: 'signed',
        deviceName: 'iPhone',
        production: true,
        signedToken: 'credential'
      },
      unsigned: { deviceToken: 'unsigned', deviceName: 'iPad', production: false }
    },
    () => reply({})
  )
  assert.deepEqual(plugin.deviceEnabled({ deviceToken: 'signed' }), {
    status: 200,
    json: {
      registered: true,
      production: true,
      hasSignedToken: true,
      signedTokenSha256: createHash('sha256').update('credential').digest('hex')
    }
  })
  assert.deepEqual(plugin.deviceEnabled({ deviceToken: 'unsigned' }), {
    status: 200,
    json: { registered: true, production: false, hasSignedToken: false }
  })
  assert.deepEqual(plugin.deviceEnabled({ deviceToken: 'unknown' }), {
    status: 404,
    text: 'Not registered'
  })
  assert.equal(plugin.deviceEnabled({}).status, 400)
})
