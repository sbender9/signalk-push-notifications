import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import createPlugin from '../dist/index.js'

test('registers devices with or without a signed token', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'push-registration-'))
  const configDir = path.join(dir, 'plugin-config-data')
  const devicesFile = path.join(configDir, 'push-notifications-devices.json')
  fs.mkdirSync(configDir)
  const directoryMode = fs.statSync(configDir).mode
  t.after(() => {
    if (fs.existsSync(devicesFile)) fs.unlinkSync(devicesFile)
    fs.rmdirSync(configDir)
    fs.rmdirSync(dir)
  })

  const logs = []
  const app = {
    config: { configPath: dir },
    debug: (...args) => logs.push(args),
    error: (...args) => logs.push(args)
  }
  const routes = new Map()
  createPlugin(app).signalKApiRoutes({
    post: (route, handler) => routes.set(route, handler)
  })
  const register = routes.get('/wsk/push/registerDevice')
  const send = (body) =>
    new Promise((resolve) => {
      const response = {
        statusCode: 200,
        status(code) {
          this.statusCode = code
          return this
        },
        send(message) {
          resolve({ status: this.statusCode, message })
        }
      }
      register({ body }, response)
    })
  const device = {
    deviceToken: 'device-token',
    deviceName: 'iPhone',
    production: true
  }

  assert.equal((await send(device)).status, 200)
  assert.equal(fs.statSync(devicesFile).mode & 0o777, 0o600)
  assert.equal(fs.statSync(configDir).mode, directoryMode)
  assert.deepEqual(JSON.parse(fs.readFileSync(devicesFile)), {
    'device-token': device
  })

  fs.chmodSync(devicesFile, 0o644)
  const signedDevice = { ...device, signedToken: 'signed-credential' }
  assert.equal((await send(signedDevice)).status, 200)
  assert.equal(fs.statSync(devicesFile).mode & 0o777, 0o600)
  assert.deepEqual(JSON.parse(fs.readFileSync(devicesFile)), {
    'device-token': signedDevice
  })

  for (const signedToken of ['', null, 123]) {
    assert.equal((await send({ ...device, signedToken })).status, 400)
  }
  assert.equal(
    (await send({ signedToken: 'secret-invalid-request' })).status,
    400
  )
  assert.doesNotMatch(JSON.stringify(logs), /secret-invalid-request/)
  assert.deepEqual(JSON.parse(fs.readFileSync(devicesFile)), {
    'device-token': signedDevice
  })

  fs.writeFileSync(devicesFile, '{"signedToken":"secret-from-broken-file"')
  assert.equal((await send(device)).status, 200)
  assert.doesNotMatch(JSON.stringify(logs), /secret-from-broken-file/)

  const contents = fs.readFileSync(devicesFile, 'utf8')
  const chmod = t.mock.method(fs, 'fchmodSync', () => {
    throw new Error('permission denied')
  })
  assert.throws(() => register({ body: device }, {}), /permission denied/)
  chmod.mock.restore()
  assert.equal(fs.readFileSync(devicesFile, 'utf8'), contents)
  assert.match(JSON.stringify(logs), /Could not restrict permissions/)

  const open = t.mock.method(fs.promises, 'open', async () => ({
    chmod: async () => {
      throw new Error('cannot secure file')
    },
    close: async () => {}
  }))
  const result = await send(device)
  open.mock.restore()
  assert.equal(result.status, 500)
  assert.equal(fs.readFileSync(devicesFile, 'utf8'), contents)
  assert.match(JSON.stringify(logs), /cannot secure file/)
})

test('restricts an existing device file on startup', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'push-startup-'))
  const configDir = path.join(dir, 'plugin-config-data')
  const devicesFile = path.join(configDir, 'push-notifications-devices.json')
  fs.mkdirSync(configDir)
  fs.writeFileSync(devicesFile, '{}')
  fs.chmodSync(devicesFile, 0o644)
  const directoryMode = fs.statSync(configDir).mode
  const server = new EventEmitter()
  server.listen = () => server
  server.close = () => {}
  t.mock.method(net, 'createServer', () => server)
  const plugin = createPlugin({
    config: { configPath: dir },
    debug: () => {},
    error: () => {},
    subscriptionmanager: { subscribe: () => {} }
  })
  t.after(() => {
    plugin.stop()
    fs.unlinkSync(devicesFile)
    fs.rmdirSync(configDir)
    fs.rmdirSync(dir)
  })

  plugin.start({})
  assert.equal(fs.statSync(devicesFile).mode & 0o777, 0o600)
  assert.equal(fs.statSync(configDir).mode, directoryMode)
})
