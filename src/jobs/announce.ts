import { createHash } from 'node:crypto'
import type { StateStore } from '../db/store.ts'
import { PostIdSchema } from '../post-id.ts'
import type { BlueskyService } from '../services/bluesky.ts'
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

export function buildAnnouncement(item: FeedItem): Announcement {
  const urlLength = graphemes(item.url).length
  if (urlLength > MAX_POST_GRAPHEMES) {
    throw new AnnouncementValidationError('Post link exceeds the platform limit.')
  }
  const availableText = MAX_POST_GRAPHEMES - urlLength - 1
  const authoredText = item.title?.trim()
    ? fitAuthoredText(item.title.trim(), availableText)
    : fitAuthoredText(
      item.content_text?.trim() || item.summary?.trim() || '',
      availableText,
    )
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

export class AnnouncementJob {
  readonly #feed: FeedService
  readonly #bluesky: BlueskyService
  readonly #store: StateStore
  readonly #notify: (message: string) => Promise<void>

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
    const items = await this.#feed.readItems()
    const now = new Date().toISOString()
    if (this.#store.get('feed_initialized') !== 'true') {
      for (const item of items) {
        const id = postIdFromFeedItem(item)
        if (id) this.#store.markSeenPost(id, now)
      }
      this.#store.set('feed_initialized', 'true')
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
      const validationKey = `announcement-validation:${id}`
      const fingerprint = validationFingerprint(item)
      if (this.#store.get(validationKey) === fingerprint) continue

      let content: Announcement
      try {
        content = buildAnnouncement(item)
      } catch (error) {
        if (!(error instanceof AnnouncementValidationError)) throw error
        this.#store.set(validationKey, fingerprint)
        await this.#notify(`Could not announce \`${id}\`: authored announcement text is too long.`)
        continue
      }

      const uri = await this.#bluesky.publish({
        id,
        text: content.text,
        facets: content.facets,
      })
      this.#store.recordAnnouncement(id, 'bluesky', uri, now)
      this.#store.markSeenPost(id, now)
      this.#store.set('bluesky_last_success', now)
      this.#store.delete(validationKey)
      announced += 1
    }

    return { baseline: false, announced }
  }
}
