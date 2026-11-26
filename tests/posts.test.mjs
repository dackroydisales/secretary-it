import test from 'node:test'
import assert from 'node:assert/strict'
import { loadConfig } from '../src/config.ts'
import {
  DraftValidationError,
  makeReadyDraft,
  parseTagList,
  parseAndSanitizeAttachment,
  serializeDraft,
} from '../src/services/posts.ts'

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
  BLOG_AUTHOR_NAME: 'Test Author',
  BLOG_AUTHOR_EMAIL: 'test@example.invalid',
  QUEUE_DIR: '/data/queue',
  DRAFTS_DIR: '/data/drafts',
  PUBLISHED_DIR: '/data/published',
  SCHEDULE_PATH: '/data/schedule.yml',
  QUARANTINE_PATH: '/data/quarantine.yml',
  DB_PATH: '/data/state/bot.sqlite',
  QUEUE_NAMES: 'short,essay',
  QUEUE_EMERGENCY_SUFFIX: '-backup',
  LOW_BUFFER_THRESHOLDS: 'short:8,essay:1',
  TITLE_REQUIRED_QUEUES: 'essay',
  TITLE_FORBIDDEN_QUEUES: 'short',
}

const config = loadConfig(env)

test('ready drafts preserve authored body and never invent weekday titles', () => {
  const draft = makeReadyDraft({
    queue: 'short',
    body: 'Line one\nLine two\n',
  }, config)
  const serialized = serializeDraft(draft.data, draft.body)

  assert.equal(draft.data.title, undefined)
  assert.equal(draft.body, 'Line one\nLine two\n')
  assert.match(serialized, /status: ready/)
  assert.doesNotMatch(serialized, /title:/)
  assert.match(serialized, /Line one\nLine two\n$/)
})

test('title-required queues require an author-written title and preserve explicit description', () => {
  assert.throws(() => makeReadyDraft({
    queue: 'essay',
    body: 'Essay body.',
  }, config), DraftValidationError)

  const draft = makeReadyDraft({
    queue: 'essay',
    title: 'Authored title',
    description: 'Authored description',
    body: 'Essay body.',
  }, config)
  assert.equal(draft.data.title, 'Authored title')
  assert.equal(draft.data.description, 'Authored description')
})

test('attachment sanitization forces ready and deletes pubDate without generating metadata', () => {
  const draft = parseAndSanitizeAttachment(`---
title: Written by author
status: draft
queue: old-value
pubDate: 2020-01-01
tags: [notes]
evergreen: true
---

Keep this body.
`, 'essay', config)
  const serialized = serializeDraft(draft.data, draft.body)

  assert.equal(draft.data.status, 'ready')
  assert.equal(draft.data.queue, 'essay')
  assert.equal(draft.data.title, 'Written by author')
  assert.equal(draft.data.evergreen, true)
  assert.doesNotMatch(serialized, /pubDate:/)
  assert.match(serialized, /Keep this body\./)
})

test('attachment sanitizer rejects published status and title misuse', () => {
  assert.throws(
    () => parseAndSanitizeAttachment('---\nstatus: published\n---\nBody', 'essay', config),
    /Published status/,
  )
  assert.throws(
    () => parseAndSanitizeAttachment('---\ntitle: not allowed\n---\nBody', 'short', config),
    DraftValidationError,
  )
})

test('tags are explicit, unique, and never inferred from body text', () => {
  const draft = makeReadyDraft({
    queue: 'short',
    body: 'A story about #music.',
    tags: parseTagList('music, daily note'),
  }, config)

  assert.deepEqual(draft.data.tags, ['music', 'daily note'])
  assert.deepEqual(parseTagList(''), [])
  assert.throws(() => parseTagList('music,music'), /unique/)
})
