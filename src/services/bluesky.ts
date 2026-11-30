export class BlueskyError extends Error {
  readonly status: number
  readonly code?: string
  readonly detail?: string
  readonly debugMessage?: string

  constructor(status: number, code?: string, detail?: string, debugMessage?: string) {
    const label = [code, detail].filter(Boolean).join(', ')
    super(label
      ? `Bluesky API request failed with ${status} (${label}).`
      : `Bluesky API request failed with ${status}.`)
    this.name = 'BlueskyError'
    this.status = status
    this.code = code
    this.detail = detail
    this.debugMessage = debugMessage
  }
}

function redactBlueskyMessage(message: string): string | undefined {
  const redacted = message
    .replace(/https?:\/\/\S+/gi, '<url>')
    .replace(/at:\/\/\S+/gi, '<at-uri>')
    .replace(/(['"`])(?:\\.|(?!\1)[^\\])*\1/g, '<value>')
    .replace(/\s+/g, ' ')
    .trim()
  if (!redacted) return undefined
  return redacted.slice(0, 240)
}

function safeRecordDetail(message: string): string | undefined {
  const compact = redactBlueskyMessage(message)
  if (!compact) return undefined
  const field = compact.match(/Record\/[A-Za-z0-9_./-]+/i)?.[0]
    ?? compact.match(/(?:field|property|key)\s+[A-Za-z0-9_./-]+/i)?.[0]
  const reasonSource = compact
    .replace(/<[^>]+>/g, ' ')
    .replace(/(?:\s+(?:at|and))+\s*$/i, '')
  const reason = reasonSource.match(
    /must (?:not be longer than|be) [A-Za-z0-9 ,_>=+.-]{1,80}|should be [A-Za-z0-9 ,_>=+.-]{1,80}|expected [A-Za-z0-9 ,_>=+.-]{1,80}|invalid [A-Za-z0-9 ,_>=+.-]{1,80}|cannot be [A-Za-z0-9 ,_>=+.-]{1,80}|too (?:long|short)/i,
  )?.[0]
  const known = compact.match(
    /Missing required field: [A-Za-z0-9_./-]+|Invalid [A-Za-z0-9_.-]+|Unsupported [A-Za-z0-9_.-]+|Unknown field [A-Za-z0-9_./-]+/i,
  )?.[0]
  if (field && reason) return `${field}: ${reason}`
  if (field) return field
  if (known) return known
  return undefined
}

export function blueskyPostRkey(uri: string): string | null {
  if (!uri.startsWith('at://')) return null
  const parts = uri.slice('at://'.length).split('/')
  if (parts.length !== 3) return null
  const [, collection, rkey] = parts
  if (collection !== 'app.bsky.feed.post') return null
  return /^[234567abcdefghijklmnopqrstuvwxyz]{13}$/.test(rkey) ? rkey : null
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
      let debugMessage: string | undefined
      try {
        const body: unknown = await response.json()
        if (body && typeof body === 'object') {
          const candidate = body as { error?: unknown; message?: unknown }
          if (typeof candidate.error === 'string' && /^[A-Za-z][A-Za-z0-9_]*$/.test(candidate.error)) {
            code = candidate.error
          }
          if (typeof candidate.message === 'string') {
            detail = safeRecordDetail(candidate.message)
            debugMessage = redactBlueskyMessage(candidate.message)
          }
        }
      } catch {
        // A non-JSON error body has no safe code or detail to report.
      }
      throw new BlueskyError(response.status, code, detail, debugMessage)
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
    rkey: string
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
          rkey: input.rkey,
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
          rkey: input.rkey,
        },
      }).catch(() => {
        throw error
      })
      const value = existing.value as { text?: unknown } | undefined
      if (typeof existing.uri === 'string' && value?.text === input.text) return existing.uri
      throw error
    }
  }

  async remove(uri: string): Promise<void> {
    const rkey = blueskyPostRkey(uri)
    if (!rkey) throw new Error('Bluesky announcement URI is invalid.')
    const session = await this.#ensureSession()
    try {
      await this.#request('com.atproto.repo.deleteRecord', {
        method: 'POST',
        auth: true,
        serviceUrl: session.serviceUrl,
        body: {
          repo: session.did,
          collection: 'app.bsky.feed.post',
          rkey,
        },
      })
    } catch (error) {
      // A record the author already removed needs no further deletion.
      if (error instanceof BlueskyError
        && (error.status === 404 || ['RecordNotFound', 'NotFound'].includes(error.code ?? ''))) {
        return
      }
      throw error
    }
  }
}
