export class BlueskyError extends Error {
  readonly status: number

  constructor(status: number) {
    super(`Bluesky API request failed with ${status}.`)
    this.name = 'BlueskyError'
    this.status = status
  }
}

type Session = {
  did: string
  accessJwt: string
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
  } = {}): Promise<Record<string, unknown>> {
    const url = new URL(`/xrpc/${path}`, this.#serviceUrl)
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
    if (!response.ok) throw new BlueskyError(response.status)
    const result: unknown = await response.json()
    if (!result || typeof result !== 'object') throw new Error('Bluesky response is invalid.')
    return result as Record<string, unknown>
  }

  async #ensureSession(): Promise<Session> {
    if (this.#session && Date.now() < this.#sessionExpiresAt) return this.#session
    const value = await this.#request('com.atproto.server.createSession', {
      method: 'POST',
      body: { identifier: this.#handle, password: this.#appPassword },
    })
    if (typeof value.did !== 'string' || typeof value.accessJwt !== 'string') {
      throw new Error('Bluesky session response is incomplete.')
    }
    this.#session = { did: value.did, accessJwt: value.accessJwt }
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
      const existing = await this.#request('com.atproto.repo.getRecord', {
        auth: true,
        query: {
          repo: session.did,
          collection: 'app.bsky.feed.post',
          rkey: input.id,
        },
      })
      const value = existing.value as { text?: unknown } | undefined
      if (typeof existing.uri === 'string' && value?.text === input.text) return existing.uri
      throw error
    }
  }
}
