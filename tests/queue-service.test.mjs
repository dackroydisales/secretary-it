import test from 'node:test'
import assert from 'node:assert/strict'
import { parse, stringify } from 'yaml'
import { loadConfig } from '../src/config.ts'
import { QueueService } from '../src/services/queues.ts'

const config = loadConfig({
  DISCORD_TOKEN: 'token',
  DISCORD_CLIENT_ID: '12345678901234567',
  DISCORD_GUILD_ID: '22345678901234567',
  ALLOWED_USER_IDS: '32345678901234567',
  SECRETARY_CHANNEL_ID: '42345678901234567',
  BLOG_CHANNEL_ID: '52345678901234567',
  BLOG_REPO: 'owner/control',
  DRAFTS_REPO: 'owner/drafts',
  BLOG_PAT: 'bot-token',
  PUBLISH_WORKFLOW: 'publish.yml',
  BLOG_FEED_URL: 'https://example.invalid/feed.json',
  BLOG_PUBLIC_URL: 'https://example.invalid/',
  BLOG_AUTHOR_NAME: 'Test',
  BLOG_AUTHOR_EMAIL: 'test@example.invalid',
  QUEUE_DIR: 'queue',
  DRAFTS_DIR: 'drafts',
  PUBLISHED_DIR: 'posts',
  SCHEDULE_PATH: 'queue/schedule.yml',
  QUARANTINE_PATH: 'queue/invalid.yml',
  DB_PATH: '/tmp/state.sqlite',
  QUEUE_NAMES: 'first,second',
  QUEUE_EMERGENCY_SUFFIX: '-reserve',
  TITLE_REQUIRED_QUEUES: 'second',
  TITLE_FORBIDDEN_QUEUES: 'first',
  LOW_BUFFER_THRESHOLDS: 'first:8,second:1',
})

function frontmatter(data, body = 'Authored body.\n') {
  return `---\n${stringify(data).trimEnd()}\n---\n\n${body}`
}

function fixtureGithub({ draft, queues, published = new Set() }) {
  return {
    async readFile(repository, filePath) {
      if (repository.name === 'control' && filePath.startsWith('queue/')) {
        if (queues.has(filePath)) {
          return { path: filePath, sha: `sha:${filePath}`, content: stringify(queues.get(filePath)) }
        }
        return null
      }
      if (repository.name === 'control' && filePath.startsWith('posts/')) {
        return published.has(filePath) ? { path: filePath, sha: 'published-sha', content: 'published' } : null
      }
      if (repository.name === 'drafts' && filePath.startsWith('drafts/')) {
        return draft.value
          ? { path: filePath, sha: draft.sha, content: draft.value }
          : null
      }
      return null
    },
    async writeFile(input) {
      if (input.repository.name === 'drafts') {
        draft.value = input.content
        draft.sha = 'new-draft-sha'
      } else if (input.repository.name === 'control') {
        queues.set(input.filePath, parse(input.content))
      } else {
        assert.fail(`Unexpected write to ${input.repository.name}`)
      }
    },
  }
}

const emptyQueues = () => new Map([
  ['queue/first.yml', []],
  ['queue/second.yml', []],
  ['queue/first-reserve.yml', []],
  ['queue/second-reserve.yml', []],
])

test('re-queueing a returned draft promotes it safely onto its reserve shelf', async () => {
  const id = 'p-123456789abc'
  const draft = {
    value: frontmatter({
      status: 'draft',
      queue: 'second',
      title: 'Author title',
      evergreen: true,
      tags: [],
    }),
    sha: 'draft-sha',
  }
  const queues = emptyQueues()
  const service = new QueueService(config, fixtureGithub({ draft, queues }))

  await service.add('second-reserve', id)

  assert.equal(queues.get('queue/second-reserve.yml')[0], id)
  assert.deepEqual(queues.get('queue/second.yml'), [])
  assert.match(draft.value, /status: ready/)
  assert.match(draft.value, /evergreen: true/)
  const preview = await service.preview(id)
  assert.equal(preview.title, 'Author title')
  assert.equal(preview.body.trim(), 'Authored body.')
})

test('moving a ready evergreen draft transfers it rather than duplicating queue membership', async () => {
  const id = 'p-abcdef012345'
  const draft = {
    value: frontmatter({
      status: 'ready',
      queue: 'first',
      evergreen: true,
      tags: [],
    }),
    sha: 'draft-sha',
  }
  const queues = emptyQueues()
  queues.set('queue/first.yml', [id])
  const service = new QueueService(config, fixtureGithub({ draft, queues }))

  await service.add('first-reserve', id)

  assert.deepEqual(queues.get('queue/first.yml'), [])
  assert.deepEqual(queues.get('queue/first-reserve.yml'), [id])
})

test('a non-evergreen draft cannot enter an emergency shelf', async () => {
  const id = 'p-abcdef012345'
  const draft = {
    value: frontmatter({
      status: 'ready',
      queue: 'first',
      evergreen: false,
      tags: [],
    }),
    sha: 'draft-sha',
  }
  const queues = emptyQueues()
  const service = new QueueService(config, fixtureGithub({ draft, queues }))

  await assert.rejects(service.add('first-reserve', id), /evergreen/)
  assert.deepEqual(queues.get('queue/first-reserve.yml'), [])
})
