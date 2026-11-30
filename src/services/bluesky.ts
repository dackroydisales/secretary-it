export class BlueskyError extends Error {
  readonly status: number
  readonly code?: string
  readonly detail?: string

  constructor(status: number, code?: string, detail?: string) {
    const label = [code, detail].filter(Boolean).join(', ')
    super(label
      ? `Bluesky API request failed with ${status} (${label}).`
      : `Bluesky API request failed with ${status}.`)
    this.name = 'BlueskyError'
    this.status = status
    this.code = code
    this.detail = detail
  }
}

const RECORD_ERROR_PREFIX = 'Invalid app.bsky.feed.post record:'

function safeRecordDetail(message: string): string | undefined {
  if (!message.startsWith(RECORD_ERROR_PREFIX)) return undefined
  const body = message.slice(RECORD_ERROR_PREFIX.length)
  const field = body.match(/Record\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*/)?.[0]
  if (!field) return undefined
  const reason = body.match(
    /must not be longer than \d+ graphemes|must be an integer|must be a string|must be a boolean|must be an object|must be an array|must be a valid [\w-]+|must be less than or equal to \d+|must be greater than or equal to \d+|must be at most \d+ characters|must be at least \d+ characters/i,
  )?.[0]
  return reason ? `${field}: ${reason}` : field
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
      let detail: string | undefined
      try {
        const body: unknown = await response.json()
        if (body && typeof body === 'object') {
          const candidate = body as { error?: unknown; message?: unknown }
          if (typeof candidate.error === 'string' && /^[A-Za-z][A-Za-z0-9_]*$/.test(candidate.error)) {
            code = candidate.error
          }
          if (typeof candidate.message === 'string') {
            detail = safeRecordDetail(candidate.message)
          }
        }
      } catch {
        // A non-JSON error body has no safe code or detail to report.
      }
      throw new BlueskyError(response.status, code, detail)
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
