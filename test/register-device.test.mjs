import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import createPlugin from '../dist/index.js'

test('registers devices with or without a signed token', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'push-registration-'))
  const configDir = path.join(dir, 'plugin-config-data')
  const devicesFile = path.join(configDir, 'push-notifications-devices.json')
  fs.mkdirSync(configDir)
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
  assert.deepEqual(JSON.parse(fs.readFileSync(devicesFile)), {
    'device-token': device
  })

  const signedDevice = { ...device, signedToken: 'signed-credential' }
  assert.equal((await send(signedDevice)).status, 200)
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
})
