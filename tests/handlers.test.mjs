import test from 'node:test'
import assert from 'node:assert/strict'
import { MessageFlags } from 'discord.js'
import { loadConfig } from '../src/config.ts'
import { handleInteraction } from '../src/discord/handlers.ts'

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

test('/queue show suppresses embeds and previews the first 10 entries', async () => {
  const ids = Array.from({ length: 12 }, (_, index) => `p-${index.toString(16).padStart(12, '0')}`)
  const queueCalls = []
  const queues = {
    list: async () => [{ name: 'first', ids, emergency: false }],
    listNames: () => ['first', 'second'],
    preview: async (id) => {
      queueCalls.push(id)
      return { id, status: 'ready', title: `Title ${id}`, body: `Body ${id}` }
    },
  }
  const replies = []
  const interaction = {
    commandName: 'queue',
    channelId: config.discord.secretaryChannelId,
    user: { id: '32345678901234567' },
    options: {
      getSubcommand: () => 'show',
      getString: () => 'first',
    },
    isChatInputCommand: () => true,
    deferReply: async (options) => replies.push({ type: 'defer', options }),
    editReply: async (options) => replies.push({ type: 'edit', options }),
  }

  await handleInteraction(interaction, { config, queues })

  assert.equal(replies[0].options.flags, MessageFlags.Ephemeral | MessageFlags.SuppressEmbeds)
  assert.equal(queueCalls.length, 10)
  assert.equal(replies[1].options.flags, MessageFlags.SuppressEmbeds)
  assert.match(replies[1].options.content, /Title p-000000000009/)
  assert.doesNotMatch(replies[1].options.content, /Title p-00000000000a/)
  assert.doesNotMatch(JSON.stringify(replies[1].options.components), /Up|Down/)
})
