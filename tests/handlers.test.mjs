import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { MessageFlags } from 'discord.js'
import { loadConfig } from '../src/config.ts'
import { handleInteraction } from '../src/discord/handlers.ts'
import { BlueskyError } from '../src/services/bluesky.ts'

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

test('/queue show suppresses embeds and previews the first 12 entries', async () => {
  const ids = Array.from({ length: 14 }, (_, index) => `p-${index.toString(16).padStart(12, '0')}`)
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
  assert.equal(queueCalls.length, 12)
  assert.equal(replies[1].options.flags, MessageFlags.SuppressEmbeds)
  assert.match(replies[1].options.content, /Title p-00000000000b/)
  assert.doesNotMatch(replies[1].options.content, /Title p-00000000000c/)
  assert.match(replies[1].options.content, /2 more item\(s\) not shown above/)
  assert.doesNotMatch(JSON.stringify(replies[1].options.components), /Up|Down/)
})

test('/announce replies ephemerally and forces only the requested published ID', async () => {
  const ids = []
  const replies = []
  const interaction = {
    commandName: 'announce',
    channelId: config.discord.secretaryChannelId,
    user: { id: '32345678901234567' },
    options: { getString: (name) => name === 'id' ? 'p-123456789abc' : null },
    isChatInputCommand: () => true,
    deferReply: async (options) => replies.push({ type: 'defer', options }),
    editReply: async (options) => replies.push({ type: 'edit', options }),
  }

  await handleInteraction(interaction, {
    config,
    announcements: {
      announceOne: async (id) => {
        ids.push(id)
        return { status: 'published' }
      },
    },
  })

  assert.deepEqual(ids, ['p-123456789abc'])
  assert.equal(replies[0].options.flags, MessageFlags.Ephemeral)
  assert.equal(replies[1].options, 'Announced `p-123456789abc` on Bluesky.')
})

test('/announce reports when the earlier Bluesky post was replaced', async () => {
  const replies = []
  const interaction = {
    commandName: 'announce',
    channelId: config.discord.secretaryChannelId,
    user: { id: '32345678901234567' },
    options: { getString: (name) => name === 'id' ? 'p-123456789abc' : null },
    isChatInputCommand: () => true,
    deferReply: async (options) => replies.push({ type: 'defer', options }),
    editReply: async (options) => replies.push({ type: 'edit', options }),
  }

  await handleInteraction(interaction, {
    config,
    announcements: {
      announceOne: async () => ({ status: 'replaced' }),
    },
  })

  assert.equal(replies[1].options, 'Replaced the earlier Bluesky announcement for `p-123456789abc`.')
})

test('/announce reports a Bluesky HTTP failure without exposing credentials', async () => {
  const replies = []
  const interaction = {
    commandName: 'announce',
    channelId: config.discord.secretaryChannelId,
    user: { id: '32345678901234567' },
    options: { getString: () => 'p-123456789abc' },
    isChatInputCommand: () => true,
    deferReply: async (options) => replies.push({ type: 'defer', options }),
    editReply: async (options) => replies.push({ type: 'edit', options }),
  }
  const originalError = console.error
  console.error = () => {}
  try {
    await handleInteraction(interaction, {
      config,
      announcements: {
        announceOne: async () => {
          throw new BlueskyError(401, 'InvalidHandle', 'Record/text: invalid value')
        },
      },
    })
  } finally {
    console.error = originalError
  }

  assert.equal(replies[0].options.flags, MessageFlags.Ephemeral)
  assert.equal(
    replies[1].options,
    'Bluesky rejected the announcement (HTTP 401, InvalidHandle, Record/text: invalid value). Check the private Bluesky settings before retrying.',
  )
  assert.equal(JSON.stringify(replies).includes('password'), false)
})

test('selecting a queue item sends the complete post in ephemeral Discord messages', async () => {
  const id = 'p-123456789abc'
  const body = 'The full authored post. '.repeat(120)
  const queueNames = ['first', 'second']
  const version = createHash('sha256').update(queueNames.join('\0')).digest('hex').slice(0, 8)
  const replies = []
  const queues = {
    list: async () => [{ name: 'first', ids: [id], emergency: false }],
    listNames: () => queueNames,
    preview: async () => ({ id, status: 'ready', title: 'Authored headline', body }),
  }
  const interaction = {
    customId: `qsel:32345678901234567:first:${version}`,
    values: [id],
    channelId: config.discord.secretaryChannelId,
    user: { id: '32345678901234567' },
    isChatInputCommand: () => false,
    isModalSubmit: () => false,
    isButton: () => false,
    isStringSelectMenu: () => true,
    deferUpdate: async () => {},
    editReply: async (options) => replies.push(options),
    followUp: async (options) => replies.push(options),
  }

  await handleInteraction(interaction, { config, queues })

  assert.equal(replies.length, 3)
  assert.match(replies[0].content, /Selected: `p-123456789abc`/)
  const fullParts = replies.slice(1).map((reply) => {
    assert.equal(reply.flags, MessageFlags.Ephemeral | MessageFlags.SuppressEmbeds)
    assert.ok(reply.content.length < 2000)
    return reply.content.replace(/^\*\*Full post(?: \(\d+\/\d+\))?\*\*\n/, '')
  })
  assert.equal(fullParts.join(''), `# Authored headline\n\n${body.trim()}`)
})

test('the compose review row offers Save privately, Go back to edit, and Cancel', async () => {
  const replies = []
  const interaction = {
    customId: 'compose:first:32345678901234567:p-123456789abc:0',
    channelId: config.discord.secretaryChannelId,
    user: { id: '32345678901234567' },
    fields: { getTextInputValue: (name) => name === 'body' ? 'Authored body' : '' },
    isModalSubmit: () => true,
    isChatInputCommand: () => false,
    isButton: () => false,
    isStringSelectMenu: () => false,
    reply: async (options) => replies.push(options),
  }

  await handleInteraction(interaction, { config, store: { saveDraft: () => {} } })

  const row = replies[0].components[0].toJSON()
  assert.deepEqual(row.components.map((button) => button.label), [
    'Save privately',
    'Go back to edit',
    'Cancel',
  ])
})

test('the compose edit button reopens the same draft in a prefilled modal', async () => {
  const id = 'p-123456789abc'
  const modals = []
  const store = {
    getDraft: () => ({
      id,
      title: null,
      body: 'Authored body',
      queue: 'first',
      description: 'Authored description',
      tags_json: '["one"]',
      evergreen: 0,
      status: 'compose',
    }),
  }
  const interaction = {
    customId: `compose:edit:32345678901234567:${id}`,
    channelId: config.discord.secretaryChannelId,
    user: { id: '32345678901234567' },
    isButton: () => true,
    isModalSubmit: () => false,
    isChatInputCommand: () => false,
    isStringSelectMenu: () => false,
    showModal: async (modal) => modals.push(modal),
    reply: async () => { throw new Error('unexpected reply') },
  }

  await handleInteraction(interaction, { config, store })

  assert.equal(modals.length, 1)
  const json = modals[0].toJSON()
  assert.equal(json.custom_id, `compose:edit:first:32345678901234567:${id}:0`)
  assert.deepEqual(
    json.components.flatMap((row) => row.components).map((field) => field.value),
    ['Authored body', 'one'],
  )
})

test('submitting an edited form keeps the authored description and the same ID', async () => {
  const id = 'p-123456789abc'
  const saved = []
  const replies = []
  const fields = {
    body: 'Revised body',
    tags: 'two',
  }
  const store = {
    getDraft: () => ({
      id,
      title: null,
      body: 'Original body',
      queue: 'first',
      description: 'Authored description',
      tags_json: '["one"]',
      evergreen: 0,
      status: 'compose',
    }),
    saveDraft: (draft) => saved.push(draft),
  }
  const interaction = {
    customId: `compose:edit:first:32345678901234567:${id}:0`,
    channelId: config.discord.secretaryChannelId,
    user: { id: '32345678901234567' },
    fields: { getTextInputValue: (name) => fields[name] ?? '' },
    isModalSubmit: () => true,
    isChatInputCommand: () => false,
    isButton: () => false,
    isStringSelectMenu: () => false,
    reply: async (options) => replies.push(options),
  }

  await handleInteraction(interaction, { config, store })

  assert.equal(saved.length, 1)
  assert.equal(saved[0].id, id)
  assert.equal(saved[0].description, 'Authored description')
  assert.equal(saved[0].body, 'Revised body')
  assert.deepEqual(saved[0].tags, ['two'])
  assert.equal(replies[0].flags, MessageFlags.Ephemeral)
  assert.match(replies[0].content, /Go back to edit/)
})
