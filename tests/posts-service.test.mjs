import test from 'node:test'
import assert from 'node:assert/strict'
import { loadConfig } from '../src/config.ts'
import { GitHubService } from '../src/services/github.ts'
import { PostService } from '../src/services/posts.ts'
import { QueueService } from '../src/services/queues.ts'

const env = {
  DISCORD_TOKEN: 'test-token',
  DISCORD_CLIENT_ID: '12345678901234567',
  DISCORD_GUILD_ID: '22345678901234567',
  ALLOWED_USER_IDS: '32345678901234567',
  SECRETARY_CHANNEL_ID: '42345678901234567',
  BLOG_CHANNEL_ID: '52345678901234567',
  BLOG_REPO: 'owner/control',
  DRAFTS_REPO: 'owner/drafts',
  BLOG_CONTENT_PAT: 'fixture-content-token',
  BLOG_ACTIONS_PAT: 'fixture-actions-token',
  PUBLISH_WORKFLOW: 'publish.yml',
  BLOG_FEED_URL: 'https://example.invalid/feed.json',
  BLOG_PUBLIC_URL: 'https://example.invalid/',
  BLOG_AUTHOR_NAME: 'Test Author',
  BLOG_AUTHOR_EMAIL: 'test@example.invalid',
  QUEUE_DIR: 'queue',
  DRAFTS_DIR: 'drafts',
  PUBLISHED_DIR: 'posts',
  SCHEDULE_PATH: 'queue/schedule.yml',
  QUARANTINE_PATH: 'queue/invalid.yml',
  DB_PATH: '/tmp/state.sqlite',
  QUEUE_NAMES: 'first,second',
  QUEUE_EMERGENCY_SUFFIX: '-backup',
  LOW_BUFFER_THRESHOLDS: 'first:8,second:1',
  TITLE_REQUIRED_QUEUES: 'second',
  TITLE_FORBIDDEN_QUEUES: 'first',
}

function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

test('post creation writes privately first, queues idempotently, and never writes the output repo', async () => {
  const config = loadConfig(env)
  const oldFetch = globalThis.fetch
  const queues = new Map([
    ['queue/first.yml', []],
    ['queue/first-backup.yml', []],
    ['queue/second.yml', []],
    ['queue/second-backup.yml', []],
  ])
  const privateDrafts = new Map()
  const touchedRepositories = new Set()
  let draftWrites = 0
  let queueWrites = 0

  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(input)
    const [, , owner, repository, , ...pathParts] = url.pathname.split('/')
    const repoKey = `${owner}/${repository}`
    touchedRepositories.add(repoKey)
    const filePath = pathParts.join('/')

    if (init.method === 'PUT') {
      const body = JSON.parse(String(init.body))
      const content = Buffer.from(body.content, 'base64').toString('utf8')
      if (repoKey === 'owner/drafts') {
        privateDrafts.set(filePath, { content, sha: 'draft-sha' })
        draftWrites += 1
      } else if (repoKey === 'owner/control' && filePath.startsWith('queue/')) {
        queues.set(filePath, (await import('yaml')).parse(content))
        queueWrites += 1
      } else {
        assert.fail(`Unexpected write to ${repoKey}/${filePath}`)
      }
      return jsonResponse({ content: { path: filePath } }, 201)
    }

    if (repoKey === 'owner/drafts') {
      const file = privateDrafts.get(filePath)
      if (!file) return jsonResponse({ message: 'Not Found' }, 404)
      return jsonResponse({
        type: 'file',
        path: filePath,
        sha: file.sha,
        encoding: 'base64',
        content: Buffer.from(file.content).toString('base64'),
      })
    }

    if (repoKey === 'owner/control') {
      if (filePath.startsWith('queue/') && queues.has(filePath)) {
        return jsonResponse({
          type: 'file',
          path: filePath,
          sha: 'queue-sha',
          encoding: 'base64',
          content: Buffer.from((await import('yaml')).stringify(queues.get(filePath))).toString('base64'),
        })
      }
      if (filePath === 'queue/invalid.yml') {
        return jsonResponse({
          type: 'file',
          path: filePath,
          sha: 'invalid-sha',
          encoding: 'base64',
          content: Buffer.from('[]').toString('base64'),
        })
      }
      return jsonResponse({ message: 'Not Found' }, 404)
    }

    assert.fail(`Unexpected request to ${repoKey}/${filePath}`)
  }

  try {
    const github = new GitHubService('fixture-content-token', {
      name: 'Test Author',
      email: 'test@example.invalid',
    })
    const queueService = new QueueService(config, github)
    const localDrafts = new Map()
    const store = {
      deleteDraft: (id) => localDrafts.delete(id),
      saveDraft: (draft) => localDrafts.set(draft.id, draft),
    }
    const posts = new PostService(config, github, queueService, store)
    await posts.verifyConfiguration()
    const input = {
      queue: 'first',
      body: 'Authored body\nwith a phone line break',
    }
    const id = 'p-123456789abc'

    const first = await posts.create(input, id)
    const retry = await posts.create(input, id)

    assert.deepEqual(first, { id, queued: true })
    assert.deepEqual(retry, { id, queued: true })
    assert.equal(draftWrites, 1)
    assert.equal(queueWrites, 1)
    assert.deepEqual(queues.get('queue/first.yml'), [id])
    assert.match(privateDrafts.get(`drafts/${id}.md`).content, /status: ready/)
    assert.match(privateDrafts.get(`drafts/${id}.md`).content, /Authored body\nwith a phone line break/)
    assert.doesNotMatch(privateDrafts.get(`drafts/${id}.md`).content, /title:|pubDate:/)
    assert.deepEqual([...touchedRepositories].sort(), ['owner/control', 'owner/drafts'])
    assert.equal(localDrafts.size, 0)
  } finally {
    globalThis.fetch = oldFetch
  }
})
