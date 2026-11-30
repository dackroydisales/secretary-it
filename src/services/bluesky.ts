export class BlueskyError extends Error {
  readonly status: number
  readonly code?: string

  constructor(status: number, code?: string) {
    super(code
      ? `Bluesky API request failed with ${status} (${code}).`
      : `Bluesky API request failed with ${status}.`)
    this.name = 'BlueskyError'
    this.status = status
    this.code = code
  }
}

type Session = {
  did: string
  accessJwt: string
  serviceUrl: URL
}

function pdsEndpoint(didDoc: unknown): URL | undefined {
  if (!didDoc || typeof didDoc !== 'object') return undefined
  const services = (didDoc as { service?: unknown }).service
  if (!Array.isArray(services)) return undefined
  for (const entry of services) {
    if (!entry || typeof entry !== 'object') continue
    const candidate = entry as {
      id?: unknown
      type?: unknown
      serviceEndpoint?: unknown
    }
    if (candidate.id !== '#atproto_pds' && candidate.type !== 'AtprotoData') continue
    if (typeof candidate.serviceEndpoint !== 'string') continue
    try {
      const url = new URL(candidate.serviceEndpoint)
      if (url.protocol === 'https:') return url
    } catch {
      // An invalid DID document service entry is ignored.
    }
  }
  return undefined
}

export class BlueskyService {
  readonly #handle: string
  readonly #appPassword: string
  readonly #serviceUrl: URL
  #session?: Session
  #sessionExpiresAt = 0

  constructor(input: {
    handle: string
    appPassword: string
    serviceUrl?: string
  }) {
    this.#handle = input.handle
    this.#appPassword = input.appPassword
    this.#serviceUrl = new URL(input.serviceUrl ?? 'https://bsky.social')
  }

  async #request(path: string, input: {
    method?: 'GET' | 'POST'
    body?: unknown
    query?: Record<string, string>
    auth?: boolean
    serviceUrl?: URL
  } = {}): Promise<Record<string, unknown>> {
    const serviceUrl = input.serviceUrl ?? this.#session?.serviceUrl ?? this.#serviceUrl
    const url = new URL(`/xrpc/${path}`, serviceUrl)
    for (const [key, value] of Object.entries(input.query ?? {})) {
      url.searchParams.set(key, value)
    }
    const response = await fetch(url, {
      method: input.method ?? 'GET',
      headers: {
        ...(input.body ? { 'Content-Type': 'application/json' } : {}),
        ...(input.auth && this.#session
          ? { Authorization: `Bearer ${this.#session.accessJwt}` }
          : {}),
      },
      ...(input.body ? { body: JSON.stringify(input.body) } : {}),
      signal: AbortSignal.timeout(15_000),
    })
    if (!response.ok) {
      let code: string | undefined
      try {
        const body: unknown = await response.json()
        if (body && typeof body === 'object') {
          const candidate = (body as { error?: unknown }).error
          if (typeof candidate === 'string' && /^[A-Za-z][A-Za-z0-9_]*$/.test(candidate)) {
            code = candidate
          }
        }
      } catch {
        // A non-JSON error body has no safe code to report.
      }
      throw new BlueskyError(response.status, code)
    }
    const result: unknown = await response.json()
    if (!result || typeof result !== 'object') throw new Error('Bluesky response is invalid.')
    return result as Record<string, unknown>
  }

  async #ensureSession(): Promise<Session> {
    if (this.#session && Date.now() < this.#sessionExpiresAt) return this.#session
    const value = await this.#request('com.atproto.server.createSession', {
      method: 'POST',
      body: { identifier: this.#handle, password: this.#appPassword },
      serviceUrl: this.#serviceUrl,
    })
    if (typeof value.did !== 'string' || typeof value.accessJwt !== 'string') {
      throw new Error('Bluesky session response is incomplete.')
    }
    this.#session = {
      did: value.did,
      accessJwt: value.accessJwt,
      serviceUrl: pdsEndpoint(value.didDoc) ?? this.#serviceUrl,
    }
    this.#sessionExpiresAt = Date.now() + 45 * 60 * 1000
    return this.#session
  }

  async publish(input: {
    id: string
    text: string
    facets: Array<{
      index: { byteStart: number; byteEnd: number }
      features: Array<{ $type: string; uri: string }>
    }>
  }): Promise<string> {
    const session = await this.#ensureSession()
    const record = {
      $type: 'app.bsky.feed.post',
      text: input.text,
      createdAt: new Date().toISOString(),
      facets: input.facets,
    }

    try {
      const result = await this.#request('com.atproto.repo.createRecord', {
        method: 'POST',
        auth: true,
        serviceUrl: session.serviceUrl,
        body: {
          repo: session.did,
          collection: 'app.bsky.feed.post',
          rkey: input.id,
          record,
        },
      })
      if (typeof result.uri !== 'string') throw new Error('Bluesky createRecord response has no URI.')
      return result.uri
    } catch (error) {
      if (!(error instanceof BlueskyError) || ![400, 409].includes(error.status)) throw error
      // Only duplicate-record responses can be made idempotent. Any other
      // rejection is reported as-is, including its error code.
      if (error.code && error.code !== 'RecordAlreadyExists') throw error
      const existing = await this.#request('com.atproto.repo.getRecord', {
        auth: true,
        serviceUrl: session.serviceUrl,
        query: {
          repo: session.did,
          collection: 'app.bsky.feed.post',
          rkey: input.id,
        },
      }).catch(() => {
        throw error
      })
      const value = existing.value as { text?: unknown } | undefined
      if (typeof existing.uri === 'string' && value?.text === input.text) return existing.uri
      throw error
    }
  }
}
