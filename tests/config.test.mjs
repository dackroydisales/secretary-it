import test from 'node:test'
import assert from 'node:assert/strict'
import { ConfigError, isAuthorized, loadConfig } from '../src/config.ts'

const validEnvironment = () => ({
  DISCORD_TOKEN: 'test-discord-token',
  DISCORD_CLIENT_ID: '12345678901234567',
  DISCORD_GUILD_ID: '22345678901234567',
  ALLOWED_USER_IDS: '32345678901234567',
  SECRETARY_CHANNEL_ID: '42345678901234567',
  BLOG_CHANNEL_ID: '52345678901234567',
  BLOG_REPO: 'owner/control',
  DRAFTS_REPO: 'owner/drafts',
  BLOG_CONTENT_PAT: 'test-content-token',
  BLOG_ACTIONS_PAT: 'test-actions-token',
  PUBLISH_WORKFLOW: 'publish.yml',
  BLOG_FEED_URL: 'https://example.invalid/feed.json',
  BLOG_PUBLIC_URL: 'https://example.invalid/',
  BLOG_AUTHOR_NAME: 'Test Author',
  BLOG_AUTHOR_EMAIL: 'test@example.invalid',
  QUEUE_DIR: '/data/queue',
  DRAFTS_DIR: '/data/drafts',
  PUBLISHED_DIR: '/data/published',
  SCHEDULE_PATH: '/data/schedule.yml',
  QUARANTINE_PATH: '/data/quarantine.yml',
  DB_PATH: '/data/state/bot.sqlite',
  QUEUE_NAMES: 'first,second',
  QUEUE_EMERGENCY_SUFFIX: '-backup',
  TITLE_REQUIRED_QUEUES: 'second',
  TITLE_FORBIDDEN_QUEUES: 'first',
  LOW_BUFFER_THRESHOLDS: 'first:8,second:1',
})

test('loads required settings without embedding organization-specific values', () => {
  const config = loadConfig(validEnvironment())
  assert.deepEqual(config.queues.names, ['first', 'second'])
  assert.equal(config.repositories.control.owner, 'owner')
  assert.equal(config.paths.databasePath, '/data/state/bot.sqlite')
  assert.equal(isAuthorized(config, '32345678901234567'), true)
  assert.equal(isAuthorized(config, '92345678901234567'), false)
})

test('fails closed on a missing credential and never includes its value in errors', () => {
  const env = validEnvironment()
  delete env.DISCORD_TOKEN
  assert.throws(() => loadConfig(env), (error) => {
    assert.ok(error instanceof ConfigError)
    assert.match(error.message, /DISCORD_TOKEN/)
    assert.doesNotMatch(error.message, /test-discord-token/)
    return true
  })
})

test('fails closed when either scoped GitHub token is missing', () => {
  const env = validEnvironment()
  delete env.BLOG_ACTIONS_PAT
  assert.throws(() => loadConfig(env), /BLOG_ACTIONS_PAT/)
})

test('requires every base queue to have exactly one configured title policy', () => {
  const env = validEnvironment()
  env.TITLE_FORBIDDEN_QUEUES = 'first,second'
  assert.throws(() => loadConfig(env), /exactly one title policy/)
})

test('validates a low-buffer threshold for each configured base queue', () => {
  const config = loadConfig(validEnvironment())
  assert.deepEqual(config.queues.lowBufferThresholds, { first: 8, second: 1 })

  const env = validEnvironment()
  env.LOW_BUFFER_THRESHOLDS = 'first:8'
  assert.throws(() => loadConfig(env), /every base queue/)
})

test('requires Bluesky credentials as a pair', () => {
  const env = validEnvironment()
  env.BLUESKY_HANDLE = 'example.invalid'
  assert.throws(() => loadConfig(env), /configured together/)
})
