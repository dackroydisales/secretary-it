import { createHash } from 'node:crypto'
import type { StateStore } from '../db/store.ts'
import { PostIdSchema } from '../post-id.ts'
import { blueskyPostRkey, type BlueskyService } from '../services/bluesky.ts'
import type { FeedItem, FeedService } from '../services/feed.ts'

export class AnnouncementValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'AnnouncementValidationError'
  }
}

export type Announcement = {
  text: string
  facets: Array<{
    index: { byteStart: number; byteEnd: number }
    features: Array<{ $type: string; uri: string }>
  }>
}

const MAX_POST_GRAPHEMES = 300

function graphemes(value: string): string[] {
  return [...new Intl.Segmenter('en', { granularity: 'grapheme' }).segment(value)]
    .map((part) => part.segment)
}

function fitAuthoredText(value: string, maximum: number): string {
  const parts = graphemes(value)
  if (parts.length <= maximum) return value
  if (maximum <= 0) return ''
  return `${parts.slice(0, maximum - 1).join('').trimEnd()}…`
}

// The feed carries the author's Markdown. Bluesky posts should contain the
// author's words as plain text: link labels survive, link and image targets do
// not, and the only added link remains the post permalink below.
function plainAuthoredText(value: string): string {
  return value
    .replace(/\r\n?/g, '\n')
    .replace(/!\[[^\]]*\]\((?:[^()]|\([^()]*\))*\)/g, '')
    .replace(/<https?:\/\/[^>]+>/gi, '')
    .replace(/\[([^\]]*)\]\((?:[^()]|\([^()]*\))*\)/g, '$1')
    .replace(/\\([!-/:-@[-`{-~])/g, '$1')
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/__([^_\n]+)__/g, '$1')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/\*([^*\n]+)\*/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s*>\s?/gm, '')
    .replace(/^\s*(?:[-*+]|\d+\.)\s+/gm, '')
    .split('\n')
    .map((line) => line.trimEnd())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

export function buildAnnouncement(item: FeedItem): Announcement {
  const urlLength = graphemes(item.url).length
  if (urlLength > MAX_POST_GRAPHEMES) {
    throw new AnnouncementValidationError('Post link exceeds the platform limit.')
  }
  const availableText = MAX_POST_GRAPHEMES - urlLength - 1
  const source = item.title?.trim()
    ? item.title
    : item.content_text?.trim() || item.summary?.trim() || ''
  const authoredText = fitAuthoredText(plainAuthoredText(source), availableText)
  const text = authoredText ? `${authoredText}\n${item.url}` : item.url

  const byteStart = authoredText ? Buffer.byteLength(`${authoredText}\n`, 'utf8') : 0
  const byteEnd = byteStart + Buffer.byteLength(item.url, 'utf8')
  return {
    text,
    facets: [{
      index: { byteStart, byteEnd },
      features: [{ $type: 'app.bsky.richtext.facet#link', uri: item.url }],
    }],
  }
}

function postIdFromFeedItem(item: FeedItem): string | null {
  const path = new URL(item.url).pathname.split('/').filter(Boolean)
  const id = path.at(-1)
  if (!id || !PostIdSchema.safeParse(id).success) return null
  return id
}

function validationFingerprint(item: FeedItem): string {
  return createHash('sha256')
    .update(`${item.summary ?? ''}\0${item.title ?? ''}\0${item.content_text ?? ''}\0${item.url}`)
    .digest('hex')
}

const TID_ALPHABET = '234567abcdefghijklmnopqrstuvwxyz'
// 51 timestamp bits plus a 10-bit clock keep the first base32 character in
// the TID-safe range while leaving room to mix in the content fingerprint.
const TID_TIMESTAMP_MASK = (1n << 51n) - 1n

function announcementRkey(item: FeedItem, text: string): string {
  const publishedAt = Date.parse(item.date_published)
  const timestamp = BigInt(Number.isFinite(publishedAt) ? publishedAt : Date.now()) * 1000n
  const digest = createHash('sha256').update(`${item.url}\0${text}`).digest()
  const mixed = (timestamp & TID_TIMESTAMP_MASK)
    ^ (digest.readBigUInt64BE(0) & TID_TIMESTAMP_MASK)
  const clock = BigInt(digest.readUInt16BE(8) & 1023)
  let value = (mixed << 10n) | clock
  let rkey = ''
  for (let index = 0; index < 13; index += 1) {
    rkey = TID_ALPHABET[Number(value & 31n)] + rkey
    value >>= 5n
  }
  return rkey
}

export type ForceAnnouncementResult =
  | { status: 'published' }
  | { status: 'replaced' }
  | { status: 'already_announced' }
  | { status: 'not_found' }
  | { status: 'invalid_id' }
  | { status: 'too_long' }

type PublishResult = 'published' | 'too_long'

export class AnnouncementJob {
  readonly #feed: FeedService
  readonly #bluesky: BlueskyService
  readonly #store: StateStore
  readonly #notify: (message: string) => Promise<void>
  #operation: Promise<unknown> = Promise.resolve()

  constructor(input: {
    feed: FeedService
    bluesky: BlueskyService
    store: StateStore
    notify: (message: string) => Promise<void>
  }) {
    this.#feed = input.feed
    this.#bluesky = input.bluesky
    this.#store = input.store
    this.#notify = input.notify
  }

  async poll(): Promise<{ baseline: boolean; announced: number }> {
    return this.#exclusive(() => this.#poll())
  }

  async announceOne(id: string): Promise<ForceAnnouncementResult> {
    if (!PostIdSchema.safeParse(id).success) return { status: 'invalid_id' }
    return this.#exclusive(async () => {
      const items = await this.#feed.readItems()
      const now = new Date().toISOString()
      if (this.#store.get('feed_initialized') !== 'true') {
        this.#establishBaseline(items, now)
      }
      const item = items.find((candidate) => postIdFromFeedItem(candidate) === id)
      if (!item) return { status: 'not_found' }

      const prepared = await this.#prepare(item, id)
      if (!prepared) return { status: 'too_long' }
      const previousUri = this.#store.getAnnouncement(id, 'bluesky')
      // A stored announcement with a different key means the authored content
      // changed after it went out. Re-running /announce replaces that post
      // instead of silently claiming the stale version is current.
      if (previousUri && blueskyPostRkey(previousUri) === prepared.rkey) {
        return { status: 'already_announced' }
      }
      const result = await this.#publishPrepared(item, id, now, prepared, previousUri)
      return { status: result }
    })
  }

  async #poll(): Promise<{ baseline: boolean; announced: number }> {
    const items = await this.#feed.readItems()
    const now = new Date().toISOString()
    if (this.#store.get('feed_initialized') !== 'true') {
      this.#establishBaseline(items, now)
      return { baseline: true, announced: 0 }
    }

    let announced = 0
    for (const item of [...items].reverse()) {
      const id = postIdFromFeedItem(item)
      // An item whose URL is not a post is skipped, not fatal.
      if (!id) continue
      if (this.#store.hasSeenPost(id) || this.#store.getAnnouncement(id, 'bluesky')) {
        continue
      }
      const result = await this.#publishItem(item, id, now)
      if (result === 'published') announced += 1
    }

    return { baseline: false, announced }
  }

  #establishBaseline(items: FeedItem[], now: string): void {
    for (const item of items) {
      const id = postIdFromFeedItem(item)
      if (id) this.#store.markSeenPost(id, now)
    }
    this.#store.set('feed_initialized', 'true')
  }

  async #prepare(
    item: FeedItem,
    id: string,
  ): Promise<{ content: Announcement; rkey: string } | undefined> {
    const validationKey = `announcement-validation:${id}`
    const fingerprint = validationFingerprint(item)
    if (this.#store.get(validationKey) === fingerprint) return undefined

    let content: Announcement
    try {
      content = buildAnnouncement(item)
    } catch (error) {
      if (!(error instanceof AnnouncementValidationError)) throw error
      this.#store.set(validationKey, fingerprint)
      await this.#notify(`Could not announce \`${id}\`: authored announcement text is too long.`)
      return undefined
    }
    return { content, rkey: announcementRkey(item, content.text) }
  }

  async #publishItem(item: FeedItem, id: string, now: string): Promise<PublishResult> {
    const prepared = await this.#prepare(item, id)
    if (!prepared) return 'too_long'
    const result = await this.#publishPrepared(item, id, now, prepared)
    return result === 'published' ? 'published' : 'too_long'
  }

  async #publishPrepared(
    item: FeedItem,
    id: string,
    now: string,
    prepared: { content: Announcement; rkey: string },
    previousUri?: string,
  ): Promise<'published' | 'replaced'> {
    if (previousUri) await this.#bluesky.remove(previousUri)
    const uri = await this.#bluesky.publish({
      id,
      rkey: prepared.rkey,
      text: prepared.content.text,
      facets: prepared.content.facets,
    })
    this.#store.recordAnnouncement(id, 'bluesky', uri, now)
    this.#store.markSeenPost(id, now)
    this.#store.set('bluesky_last_success', now)
    this.#store.delete(`announcement-validation:${id}`)
    return previousUri ? 'replaced' : 'published'
  }

  #exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.#operation.then(() => operation())
    this.#operation = result.then(() => undefined, () => undefined)
    return result
  }
}
