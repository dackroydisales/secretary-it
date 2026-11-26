import test from 'node:test'
import assert from 'node:assert/strict'
import { AnnouncementJob, buildAnnouncement } from '../src/jobs/announce.ts'
import { FeedService } from '../src/services/feed.ts'

const baseUrl = 'https://example.invalid'

function item(id, extra = {}) {
  const url = `${baseUrl}/posts/${id}/`
  return {
    id: url,
    url,
    date_published: '2026-12-01T11:00:00.000Z',
    ...extra,
  }
}

test('announcement text uses only an authored description/title and links to the post', () => {
  const described = buildAnnouncement(item('p-123456789abc', {
    title: 'Authored title',
    summary: 'Café notes',
    content_text: 'Never use this body as a summary.',
  }))
  assert.equal(
    described.text,
    'Café notes\nhttps://example.invalid/posts/p-123456789abc/',
  )
  assert.equal(described.facets[0].index.byteStart, Buffer.byteLength('Café notes\n'))

  const titled = buildAnnouncement(item('p-abcdef012345', { title: 'An authored title' }))
  assert.match(titled.text, /^An authored title\n/)
  const linkOnly = buildAnnouncement(item('p-fedcba987654'))
  assert.equal(linkOnly.text, 'https://example.invalid/posts/p-fedcba987654/')
  assert.throws(
    () => buildAnnouncement(item('p-123456789abc', { summary: 'x'.repeat(300) })),
    /platform limit/,
  )
})

test('feed reader caps its response, validates URLs, and returns only authored metadata', async () => {
  const oldFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(JSON.stringify({
    version: 'https://jsonfeed.org/version/1.1',
    items: [item('p-123456789abc', { summary: 'Written description', content_text: 'Body.' })],
  }), { status: 200, headers: { 'Content-Type': 'application/feed+json' } })
  try {
    const feed = new FeedService({
      site: {
        feedUrl: new URL(`${baseUrl}/feed.json`),
        publicUrl: new URL(`${baseUrl}/`),
      },
    })
    const [entry] = await feed.readItems()
    assert.equal(entry.summary, 'Written description')
    assert.equal(entry.content_text, 'Body.')
  } finally {
    globalThis.fetch = oldFetch
  }
})

test('announcement polling establishes a baseline and posts each later item once', async () => {
  const storeValues = new Map()
  const seen = new Set()
  const sent = new Map()
  let feedItems = [item('p-111111111111')]
  const store = {
    get: (key) => storeValues.get(key),
    set: (key, value) => storeValues.set(key, value),
    delete: (key) => storeValues.delete(key),
    hasSeenPost: (id) => seen.has(id),
    markSeenPost: (id) => seen.add(id),
    getAnnouncement: (id, platform) => sent.get(`${platform}:${id}`),
    recordAnnouncement: (id, platform, uri) => sent.set(`${platform}:${id}`, uri),
  }
  const published = []
  const job = new AnnouncementJob({
    feed: { readItems: async () => feedItems },
    bluesky: {
      publish: async (post) => {
        published.push(post)
        return `at://did:example/app.bsky.feed.post/${post.id}`
      },
    },
    store,
    notify: async () => {},
  })

  assert.deepEqual(await job.poll(), { baseline: true, announced: 0 })
  feedItems = [item('p-222222222222', { summary: 'Authored description' }), ...feedItems]
  assert.deepEqual(await job.poll(), { baseline: false, announced: 1 })
  assert.deepEqual(await job.poll(), { baseline: false, announced: 0 })
  assert.equal(published.length, 1)
  assert.equal(published[0].id, 'p-222222222222')
  assert.equal(published[0].text, 'Authored description\nhttps://example.invalid/posts/p-222222222222/')
})
