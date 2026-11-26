import type { Config } from '../config.ts'

export type FeedItem = {
  id: string
  url: string
  date_published: string
  title?: string
  summary?: string
  content_text?: string
}

const MAX_FEED_BYTES = 256 * 1024

async function readBodyLimited(response: Response, maximum: number): Promise<string> {
  const length = Number(response.headers.get('content-length') ?? 0)
  if (length > maximum) throw new Error('Feed exceeds the configured size limit.')
  if (!response.body) throw new Error('Feed response has no body.')

  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > maximum) {
      await reader.cancel()
      throw new Error('Feed exceeds the configured size limit.')
    }
    chunks.push(value)
  }

  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
}

export class FeedService {
  readonly #config: Config

  constructor(config: Config) {
    this.#config = config
  }

  async readItems(): Promise<FeedItem[]> {
    const response = await fetch(this.#config.site.feedUrl, {
      headers: { Accept: 'application/feed+json, application/json' },
      signal: AbortSignal.timeout(15_000),
    })
    if (!response.ok) throw new Error(`Feed request failed with ${response.status}.`)

    let value: unknown
    try {
      value = JSON.parse(await readBodyLimited(response, MAX_FEED_BYTES))
    } catch (error) {
      if (error instanceof Error && error.message.includes('size limit')) throw error
      throw new Error('Feed response is not valid UTF-8 JSON.')
    }
    if (!value || typeof value !== 'object' || !Array.isArray((value as { items?: unknown }).items)) {
      throw new Error('Feed response has no items array.')
    }

    return (value as { items: unknown[] }).items.map((item): FeedItem => {
      if (!item || typeof item !== 'object') throw new Error('Feed item is invalid.')
      const candidate = item as Record<string, unknown>
      if (
        typeof candidate.id !== 'string'
        || typeof candidate.url !== 'string'
        || typeof candidate.date_published !== 'string'
        || !Number.isFinite(Date.parse(candidate.date_published))
      ) {
        throw new Error('Feed item metadata is invalid.')
      }

      const url = new URL(candidate.url)
      if (url.protocol !== 'https:' || url.origin !== this.#config.site.publicUrl.origin) {
        throw new Error('Feed item URL is outside the configured public site.')
      }

      return {
        id: candidate.id,
        url: url.toString(),
        date_published: candidate.date_published,
        ...(typeof candidate.title === 'string' ? { title: candidate.title } : {}),
        ...(typeof candidate.summary === 'string' ? { summary: candidate.summary } : {}),
        ...(typeof candidate.content_text === 'string' ? { content_text: candidate.content_text } : {}),
      }
    })
  }
}
