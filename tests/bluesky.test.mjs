import test from 'node:test'
import assert from 'node:assert/strict'
import { BlueskyError, BlueskyService } from '../src/services/bluesky.ts'

test('Bluesky posts use stable IDs and an existing record is treated idempotently', async () => {
  const oldFetch = globalThis.fetch
  const records = new Map()
  let sessions = 0
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(input)
    if (url.pathname.endsWith('/com.atproto.server.createSession')) {
      sessions += 1
      return Response.json({ did: 'did:example:author', accessJwt: 'fixture-jwt' })
    }
    if (url.pathname.endsWith('/com.atproto.repo.createRecord')) {
      const body = JSON.parse(String(init.body))
      const key = body.record.$type + ':' + body.rkey
      if (records.has(key)) return Response.json({ error: 'RecordAlreadyExists' }, { status: 409 })
      records.set(key, body.record)
      return Response.json({ uri: `at://did:example:author/${body.record.$type}/${body.rkey}` })
    }
    if (url.pathname.endsWith('/com.atproto.repo.getRecord')) {
      const key = `${url.searchParams.get('collection')}:${url.searchParams.get('rkey')}`
      const value = records.get(key)
      if (!value) return Response.json({ error: 'NotFound' }, { status: 404 })
      return Response.json({
        uri: `at://did:example:author/${url.searchParams.get('collection')}/${url.searchParams.get('rkey')}`,
        value,
      })
    }
    assert.fail(`Unexpected XRPC request ${url.pathname}`)
  }

  try {
    const bluesky = new BlueskyService({
      handle: 'author.example',
      appPassword: 'fixture-password',
    })
    const record = {
      id: 'p-123456789abc',
      text: 'Authored description\nhttps://example.invalid/posts/p-123456789abc/',
      facets: [{
        index: { byteStart: 21, byteEnd: 69 },
        features: [{
          $type: 'app.bsky.richtext.facet#link',
          uri: 'https://example.invalid/posts/p-123456789abc/',
        }],
      }],
    }
    const first = await bluesky.publish(record)
    const retry = await bluesky.publish(record)
    assert.equal(first, retry)
    assert.equal(sessions, 1)
    assert.equal(records.size, 1)
  } finally {
    globalThis.fetch = oldFetch
  }
})

test('Bluesky error codes are preserved without response prose', async () => {
  const oldFetch = globalThis.fetch
  globalThis.fetch = async (input) => {
    const url = new URL(input)
    if (url.pathname.endsWith('/com.atproto.server.createSession')) {
      return Response.json({ did: 'did:example:author', accessJwt: 'fixture-jwt' })
    }
    if (url.pathname.endsWith('/com.atproto.repo.createRecord')) {
      return Response.json({ error: 'InvalidRkey', message: 'private response prose' }, { status: 400 })
    }
    if (url.pathname.endsWith('/com.atproto.repo.getRecord')) {
      return Response.json({
        uri: 'at://did:example:author/app.bsky.feed.post/p-123456789abc',
        value: { text: 'different fixture text' },
      })
    }
    assert.fail(`Unexpected XRPC request ${url.pathname}`)
  }

  try {
    const bluesky = new BlueskyService({
      handle: 'author.example',
      appPassword: 'fixture-password',
    })
    await assert.rejects(
      bluesky.publish({
        id: 'p-123456789abc',
        text: 'fixture\nhttps://example.invalid/posts/p-123456789abc/',
        facets: [],
      }),
      (error) => {
        assert.ok(error instanceof BlueskyError)
        assert.equal(error.status, 400)
        assert.equal(error.code, 'InvalidRkey')
        assert.doesNotMatch(error.message, /private response prose/)
        return true
      },
    )
  } finally {
    globalThis.fetch = oldFetch
  }
})
