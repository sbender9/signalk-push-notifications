import assert from 'node:assert/strict'
import { test } from 'node:test'
import { invokeGateway } from '../dist/gateway.js'

test('posts the unchanged payload to the selected gateway route', async (t) => {
  const payload = { tokens: ['token'], priority: 10 }
  const fetch = t.mock.method(globalThis, 'fetch', async () => ({
    ok: true,
    text: async () => '{"body":{"failed":[]}}'
  }))

  const result = await invokeGateway(
    'https://example.com/prod/',
    'sendControlUpdate',
    payload
  )

  assert.equal(result, '{"body":{"failed":[]}}')
  assert.equal(
    fetch.mock.calls[0].arguments[0].href,
    'https://example.com/prod/sendControlUpdate'
  )
  assert.equal(fetch.mock.calls[0].arguments[1].method, 'POST')
  assert.equal(fetch.mock.calls[0].arguments[1].redirect, 'error')
  assert.equal(
    fetch.mock.calls[0].arguments[1].headers['Content-Type'],
    'application/json'
  )
  assert.deepEqual(JSON.parse(fetch.mock.calls[0].arguments[1].body), payload)
})

test('uses the default gateway URL when none is provided', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => ({
    ok: true,
    text: async () => 'ok'
  }))

  assert.equal(await invokeGateway(undefined, 'sendAlertPush', {}), 'ok')
  assert.equal(
    fetch.mock.calls[0].arguments[0].href,
    'https://hgrql9alak.execute-api.us-east-1.amazonaws.com/prod/sendAlertPush'
  )
})

test('rejects insecure gateway URLs before sending', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('Unexpected fetch')
  })
  await assert.rejects(
    invokeGateway('http://example.com', 'sendAlertPush', {}),
    /must be an HTTPS URL/
  )
  await assert.rejects(
    invokeGateway('https://example.com/?key=secret', 'sendAlertPush', {}),
    /must be an HTTPS URL/
  )
  assert.equal(fetch.mock.callCount(), 0)
})

test('rejects unsuccessful gateway responses', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => ({ ok: false, status: 403 }))
  await assert.rejects(
    invokeGateway('https://example.com', 'sendLiveActivityPush', {}),
    /API Gateway sendLiveActivityPush at https:\/\/example.com request failed with HTTP 403/
  )
})

test('reports the underlying network error and preserves its cause', async (t) => {
  const dnsError = Object.assign(
    new Error('getaddrinfo ENOTFOUND example.com'),
    {
      code: 'ENOTFOUND'
    }
  )
  const failure = new TypeError('fetch failed', { cause: dnsError })
  t.mock.method(globalThis, 'fetch', async () => {
    throw failure
  })
  await assert.rejects(
    invokeGateway('https://example.com/prod', 'sendAlertPush', {}),
    (error) => {
      assert.match(error.message, /sendAlertPush at https:\/\/example.com/)
      assert.match(
        error.message,
        /fetch failed.*getaddrinfo ENOTFOUND example.com/
      )
      assert.equal(error.cause, failure)
      return true
    }
  )
})

test('reports aggregate connection errors and timeouts', async (t) => {
  const errors = [
    Object.assign(new Error('connect failed'), { code: 'ECONNREFUSED' }),
    Object.assign(new Error('connect timed out'), { code: 'ETIMEDOUT' })
  ]
  t.mock.method(globalThis, 'fetch', async () => {
    throw new TypeError('fetch failed', {
      cause: new AggregateError(errors)
    })
  })
  await assert.rejects(
    invokeGateway('https://example.com', 'sendAlertPush', {}),
    /ECONNREFUSED.*ETIMEDOUT/
  )
})

test('reports errors reading the response body', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => ({
    ok: true,
    text: async () => {
      throw new Error('connection terminated')
    }
  }))
  await assert.rejects(
    invokeGateway('https://example.com', 'sendControlUpdate', {}),
    /sendControlUpdate.*response failed: Error: connection terminated/
  )
})
