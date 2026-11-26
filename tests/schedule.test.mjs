import test from 'node:test'
import assert from 'node:assert/strict'
import { loadConfig } from '../src/config.ts'
import { ScheduleService } from '../src/services/schedule.ts'

const env = {
  DISCORD_TOKEN: 'token',
  DISCORD_CLIENT_ID: '12345678901234567',
  DISCORD_GUILD_ID: '22345678901234567',
  ALLOWED_USER_IDS: '32345678901234567',
  SECRETARY_CHANNEL_ID: '42345678901234567',
  BLOG_CHANNEL_ID: '52345678901234567',
  BLOG_REPO: 'owner/control',
  DRAFTS_REPO: 'owner/drafts',
  BLOG_CONTENT_PAT: 'content-token',
  BLOG_ACTIONS_PAT: 'actions-token',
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
}

const remoteSchedule = {
  timezone: 'America/New_York',
  epoch: '2026-12-01',
  lateness_min: 55,
  cron_minutes: [7, 22, 37, 45],
  paused: true,
  slots: { first: ['06:00', '18:00'], second: ['12:00'] },
  title_required_queues: ['second'],
  title_forbidden_queues: ['first'],
}

function makeStore() {
  const values = new Map()
  return {
    values,
    get: (key) => values.get(key),
    set: (key, value) => values.set(key, value),
    delete: (key) => values.delete(key),
  }
}

test('schedule cache validates title policy and uses the six-hour cache', async () => {
  const store = makeStore()
  let reads = 0
  const service = new ScheduleService(loadConfig(env), {
    readFile: async () => {
      reads += 1
      return { content: JSON.stringify(remoteSchedule) }
    },
  }, store)

  const first = await service.get({ now: new Date('2026-11-26T12:00:00Z') })
  const cached = await service.get({ now: new Date('2026-11-26T13:00:00Z') })
  assert.equal(first.paused, true)
  assert.deepEqual(first.title_required_queues, ['second'])
  assert.deepEqual(cached.slots, first.slots)
  assert.equal(reads, 1)
})

test('schedule title policy mismatch fails closed', async () => {
  const mismatched = {
    ...remoteSchedule,
    title_required_queues: ['first'],
    title_forbidden_queues: ['second'],
  }
  const service = new ScheduleService(loadConfig(env), {
    readFile: async () => ({ content: JSON.stringify(mismatched) }),
  }, makeStore())

  await assert.rejects(service.get(), /title policies do not match/)
})
