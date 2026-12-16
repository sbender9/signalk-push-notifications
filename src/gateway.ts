type PushFunction =
  | 'sendControlUpdate'
  | 'sendAlertPush'
  | 'sendLiveActivityPush'

function describeError(error: unknown): string {
  const pending: unknown[] = [error]
  const seen = new Set<unknown>()
  const details: string[] = []

  while (pending.length > 0 && seen.size < 10) {
    const current = pending.shift()
    if (seen.has(current)) continue
    seen.add(current)

    if (current instanceof Error) {
      const code =
        'code' in current && typeof current.code === 'string'
          ? current.code
          : undefined
      let detail = current.message
        ? `${current.name}: ${current.message}`
        : current.name
      if (code && !detail.includes(code)) detail += ` (${code})`
      details.push(detail)
      if (current.cause !== undefined) pending.push(current.cause)
      if (current instanceof AggregateError) pending.push(...current.errors)
    } else {
      details.push(String(current))
    }
  }
  return details.join('; ')
}

export async function invokeGateway(
  baseUrl: string | undefined,
  functionName: PushFunction,
  payload: unknown
): Promise<string> {
  if (!baseUrl) {
    throw new Error(
      'Remote push requires an API Gateway URL in plugin settings'
    )
  }

  const url = new URL(baseUrl)
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error(
      'API Gateway URL must be an HTTPS URL without credentials, query, or fragment'
    )
  }
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/${functionName}`

  const context = `API Gateway ${functionName} at ${url.origin}`
  const body = JSON.stringify(payload)
  let response: Response
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(30000)
    })
  } catch (error) {
    throw new Error(`${context} request failed: ${describeError(error)}`, {
      cause: error
    })
  }
  if (!response.ok) {
    throw new Error(`${context} request failed with HTTP ${response.status}`)
  }
  try {
    return await response.text()
  } catch (error) {
    throw new Error(`${context} response failed: ${describeError(error)}`, {
      cause: error
    })
  }
}
