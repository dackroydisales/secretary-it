import test from 'node:test'
import assert from 'node:assert/strict'
import { loadConfig } from '../src/config.ts'
import { buildCommands } from '../src/discord/commands.ts'

const config = loadConfig({
  DISCORD_TOKEN: 'fixture-token',
  DISCORD_CLIENT_ID: '12345678901234567',
  DISCORD_GUILD_ID: '22345678901234567',
  ALLOWED_USER_IDS: '32345678901234567',
  SECRETARY_CHANNEL_ID: '42345678901234567',
  BLOG_CHANNEL_ID: '52345678901234567',
  BLOG_REPO: 'owner/control',
  DRAFTS_REPO: 'owner/drafts',
  BLOG_PAT: 'fixture-bot-token',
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
  DB_PATH: '/data/state/bot.sqlite',
  QUEUE_NAMES: 'first,second',
  QUEUE_EMERGENCY_SUFFIX: '-reserve',
  TITLE_REQUIRED_QUEUES: 'second',
  TITLE_FORBIDDEN_QUEUES: 'first',
  LOW_BUFFER_THRESHOLDS: 'first:8,second:1',
})

test('help posts the guide publicly and queue add is grouped under queue', () => {
  const commands = buildCommands(config).map((command) => command.toJSON())
  const help = commands.find((command) => command.name === 'help')
  const queue = commands.find((command) => command.name === 'queue')

  const announce = commands.find((command) => command.name === 'announce')

  assert.deepEqual(help.options, [])
  assert.deepEqual(announce.options.map((option) => option.name), ['id'])
  assert.deepEqual(queue.options.map((option) => option.name), ['show', 'add', 'swap'])
  assert.deepEqual(queue.options[1].options.map((option) => option.name), ['name', 'id'])
  assert.deepEqual(queue.options[2].options.map((option) => option.name), ['name', 'first', 'second'])
  assert.ok(commands.some((command) => command.name === 'retract'))
  assert.equal(commands.some((command) => command.name === 'queue-add'), false)
})
