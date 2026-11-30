import test from 'node:test'
import assert from 'node:assert/strict'
import { BlueskyError, blueskyPostRkey, BlueskyService } from '../src/services/bluesky.ts'

test('Bluesky posts use stable IDs and an existing record is treated idempotently', async () => {
  const oldFetch = globalThis.fetch
  const records = new Map()
  const repoHosts = new Set()
  let sessions = 0
  let sessionHost
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(input)
    if (url.pathname.endsWith('/com.atproto.server.createSession')) {
      sessions += 1
      sessionHost = url.host
      return Response.json({
        did: 'did:example:author',
        accessJwt: 'fixture-jwt',
        didDoc: {
          service: [{
            id: '#atproto_pds',
            type: 'AtprotoData',
            serviceEndpoint: 'https://pds.example',
          }],
        },
      })
    }
    if (url.pathname.endsWith('/com.atproto.repo.createRecord')) {
      repoHosts.add(url.host)
      const body = JSON.parse(String(init.body))
      const key = body.record.$type + ':' + body.rkey
      if (records.has(key)) return Response.json({ error: 'RecordAlreadyExists' }, { status: 409 })
      records.set(key, body.record)
      return Response.json({ uri: `at://did:example:author/${body.record.$type}/${body.rkey}` })
    }
    if (url.pathname.endsWith('/com.atproto.repo.getRecord')) {
      repoHosts.add(url.host)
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
      rkey: '3jzfcijpj2z2a',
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
    assert.equal(sessionHost, 'bsky.social')
    assert.deepEqual([...repoHosts], ['pds.example'])
    assert.equal(records.size, 1)
  } finally {
    globalThis.fetch = oldFetch
  }
})

test('Bluesky removes a stale announcement by its record key and ignores an absent record', async () => {
  const oldFetch = globalThis.fetch
  const requests = []
  let attempts = 0
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(input)
    if (url.pathname.endsWith('/com.atproto.server.createSession')) {
      return Response.json({
        did: 'did:example:author',
        accessJwt: 'fixture-jwt',
        didDoc: {
          service: [{
            id: '#atproto_pds',
            type: 'AtprotoData',
            serviceEndpoint: 'https://pds.example',
          }],
        },
      })
    }
    if (url.pathname.endsWith('/com.atproto.repo.deleteRecord')) {
      attempts += 1
      requests.push({ host: url.host, body: JSON.parse(String(init.body)) })
      if (attempts === 1) return Response.json({ error: 'RecordNotFound' }, { status: 400 })
      return Response.json({})
    }
    assert.fail(`Unexpected XRPC request ${url.pathname}`)
  }

  try {
    const bluesky = new BlueskyService({
      handle: 'author.example',
      appPassword: 'fixture-password',
    })
    const uri = 'at://did:example:author/app.bsky.feed.post/3jzfcijpj2z2a'
    assert.equal(blueskyPostRkey(uri), '3jzfcijpj2z2a')
    assert.equal(blueskyPostRkey('at://did:example:author/app.bsky.feed.post/bad'), null)
    await bluesky.remove(uri)
    await bluesky.remove(uri)
    assert.deepEqual(requests, [
      {
        host: 'pds.example',
        body: {
          repo: 'did:example:author',
          collection: 'app.bsky.feed.post',
          rkey: '3jzfcijpj2z2a',
        },
      },
      {
        host: 'pds.example',
        body: {
          repo: 'did:example:author',
          collection: 'app.bsky.feed.post',
          rkey: '3jzfcijpj2z2a',
        },
      },
    ])
    await assert.rejects(bluesky.remove('not-an-at-uri'), /Bluesky announcement URI is invalid/)
  } finally {
    globalThis.fetch = oldFetch
  }
})

test('Bluesky sanitizes record validation details without response prose', async () => {
  const oldFetch = globalThis.fetch
  globalThis.fetch = async (input) => {
    const url = new URL(input)
    if (url.pathname.endsWith('/com.atproto.server.createSession')) {
      return Response.json({ did: 'did:example:author', accessJwt: 'fixture-jwt' })
    }
    if (url.pathname.endsWith('/com.atproto.repo.createRecord')) {
      return Response.json({
        error: 'InvalidRequest',
        message: 'Validation failed: Record/facets/0/index/byteStart must be an integer at https://example.invalid and "private response prose"',
      }, { status: 400 })
    }
    if (url.pathname.endsWith('/com.atproto.repo.getRecord')) {
      return Response.json({ error: 'RecordNotFound' }, { status: 400 })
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
        rkey: '3jzfcijpj2z2a',
        text: 'fixture\nhttps://example.invalid/posts/p-123456789abc/',
        facets: [],
      }),
      (error) => {
        assert.ok(error instanceof BlueskyError)
        assert.equal(error.status, 400)
        assert.equal(error.code, 'InvalidRequest')
        assert.equal(error.detail, 'Record/facets/0/index/byteStart: must be an integer')
        assert.equal(error.debugMessage, 'Validation failed: Record/facets/0/index/byteStart must be an integer at <url> and <value>')
        assert.doesNotMatch(error.message, /private response prose/)
        assert.doesNotMatch(error.message, /example\.invalid/)
        return true
      },
    )
  } finally {
    globalThis.fetch = oldFetch
  }
})
