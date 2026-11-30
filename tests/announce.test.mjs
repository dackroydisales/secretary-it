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

test('weekday announcements use the authored body up to the single-post limit and link to the post', () => {
  const body = `${'A'.repeat(240)} 🌟 ${'café '.repeat(30)}`
  const announcement = buildAnnouncement(item('p-123456789abc', {
    summary: 'An authored description',
    content_text: body,
  }))
  const postLength = [...new Intl.Segmenter('en', { granularity: 'grapheme' }).segment(announcement.text)].length
  assert.ok(postLength <= 300)
  assert.ok(postLength >= 299)
  assert.ok(announcement.text.startsWith('A'.repeat(240)))
  assert.match(announcement.text, /…\nhttps:\/\/example\.invalid\/posts\/p-123456789abc\/$/)
  assert.equal(
    announcement.facets[0].index.byteStart,
    Buffer.byteLength(announcement.text.slice(0, announcement.text.indexOf('\n') + 1)),
  )
  assert.equal(
    buildAnnouncement(item('p-123456789abc', { summary: 'Authored fallback' })).text,
    'Authored fallback\nhttps://example.invalid/posts/p-123456789abc/',
  )
})

test('Saturday-style titled announcements use the authored headline and link, not body or description', () => {
  const titled = buildAnnouncement(item('p-abcdef012345', {
    title: 'An authored headline',
    summary: 'A different description',
    content_text: 'The long essay body.',
  }))
  assert.equal(titled.text, 'An authored headline\nhttps://example.invalid/posts/p-abcdef012345/')
  assert.equal(titled.facets[0].index.byteStart, Buffer.byteLength('An authored headline\n'))

  const linkOnly = buildAnnouncement(item('p-fedcba987654'))
  assert.equal(linkOnly.text, 'https://example.invalid/posts/p-fedcba987654/')
})

test('announcements strip authored Markdown links and images but keep the post permalink', () => {
  const titled = buildAnnouncement(item('p-999999999999', {
    title: '[An authored headline](https://example.invalid/source)',
    content_text: 'Ignored body.',
  }))
  const titleUrl = 'https://example.invalid/posts/p-999999999999/'
  assert.equal(titled.text, `An authored headline\n${titleUrl}`)
  assert.equal(titled.facets.length, 1)
  assert.equal(titled.facets[0].index.byteStart, Buffer.byteLength('An authored headline\n'))
  assert.equal(titled.facets[0].index.byteEnd, Buffer.byteLength(titled.text))
  assert.equal(titled.facets[0].features[0].uri, titleUrl)

  const weekday = buildAnnouncement(item('p-888888888888', {
    content_text: 'A [linked phrase](https://example.invalid/source)\n\n![inline image](https://example.invalid/image.png)\n\nThe rest.',
  }))
  assert.equal(
    weekday.text,
    'A linked phrase\n\nThe rest.\nhttps://example.invalid/posts/p-888888888888/',
  )
  assert.equal(weekday.facets.length, 1)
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
        return `at://did:example/app.bsky.feed.post/${post.rkey}`
      },
    },
    store,
    notify: async () => {},
  })

  assert.deepEqual(await job.poll(), { baseline: true, announced: 0 })
  feedItems = [item('p-222222222222', { content_text: 'Authored weekday body' }), ...feedItems]
  assert.deepEqual(await job.poll(), { baseline: false, announced: 1 })
  assert.deepEqual(await job.poll(), { baseline: false, announced: 0 })
  assert.equal(published.length, 1)
  assert.equal(published[0].id, 'p-222222222222')
  assert.match(published[0].rkey, /^[234567][234567abcdefghijklmnopqrstuvwxyz]{12}$/)
  assert.equal(published[0].text, 'Authored weekday body\nhttps://example.invalid/posts/p-222222222222/')
})

test('a forced announcement replaces a stale Bluesky post when authored text changes', async () => {
  const oldUri = 'at://did:example/app.bsky.feed.post/3jzfcijpj2z2a'
  const storeValues = new Map([['feed_initialized', 'true']])
  const sent = new Map([['bluesky:p-111111111111', oldUri]])
  const seen = new Set(['p-111111111111'])
  const removed = []
  const published = []
  const job = new AnnouncementJob({
    feed: {
      readItems: async () => [
        item('p-111111111111', {
          content_text: 'A [linked phrase](https://example.invalid/source).',
        }),
      ],
    },
    bluesky: {
      remove: async (uri) => { removed.push(uri) },
      publish: async (post) => {
        published.push(post)
        return `at://did:example/app.bsky.feed.post/${post.rkey}`
      },
    },
    store: {
      get: (key) => storeValues.get(key),
      set: (key, value) => storeValues.set(key, value),
      delete: (key) => storeValues.delete(key),
      hasSeenPost: (id) => seen.has(id),
      markSeenPost: (id) => seen.add(id),
      getAnnouncement: (id, platform) => sent.get(`${platform}:${id}`),
      recordAnnouncement: (id, platform, uri) => sent.set(`${platform}:${id}`, uri),
    },
    notify: async () => {},
  })

  assert.deepEqual(await job.announceOne('p-111111111111'), { status: 'replaced' })
  assert.deepEqual(removed, [oldUri])
  assert.equal(published.length, 1)
  assert.notEqual(published[0].rkey, '3jzfcijpj2z2a')
  assert.equal(
    sent.get('bluesky:p-111111111111'),
    `at://did:example/app.bsky.feed.post/${published[0].rkey}`,
  )

  assert.deepEqual(await job.announceOne('p-111111111111'), { status: 'already_announced' })
  assert.equal(removed.length, 1)
  assert.equal(published.length, 1)
})

test('a forced announcement posts one baselined item and never duplicates it', async () => {
  const storeValues = new Map([['feed_initialized', 'true']])
  const seen = new Set(['p-111111111111', 'p-222222222222'])
  const sent = new Map()
  const published = []
  const job = new AnnouncementJob({
    feed: {
      readItems: async () => [
        item('p-222222222222', { content_text: 'Second authored body' }),
        item('p-111111111111', { content_text: 'First authored body' }),
      ],
    },
    bluesky: {
      publish: async (post) => {
        published.push(post)
        return `at://did:example/app.bsky.feed.post/${post.rkey}`
      },
    },
    store: {
      get: (key) => storeValues.get(key),
      set: (key, value) => storeValues.set(key, value),
      delete: (key) => storeValues.delete(key),
      hasSeenPost: (id) => seen.has(id),
      markSeenPost: (id) => seen.add(id),
      getAnnouncement: (id, platform) => sent.get(`${platform}:${id}`),
      recordAnnouncement: (id, platform, uri) => sent.set(`${platform}:${id}`, uri),
    },
    notify: async () => {},
  })

  assert.deepEqual(await job.announceOne('p-111111111111'), { status: 'published' })
  assert.deepEqual(await job.announceOne('p-111111111111'), { status: 'already_announced' })
  assert.deepEqual(await job.announceOne('p-999999999999'), { status: 'not_found' })
  assert.deepEqual(await job.announceOne('bad-id'), { status: 'invalid_id' })
  assert.equal(published.length, 1)
  assert.equal(published[0].id, 'p-111111111111')
  assert.match(published[0].rkey, /^[234567][234567abcdefghijklmnopqrstuvwxyz]{12}$/)
  assert.equal(storeValues.get('bluesky_last_success') !== undefined, true)
})
