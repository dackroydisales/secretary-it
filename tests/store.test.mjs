import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { StateStore } from '../src/db/store.ts'

test('SQLite store persists key/value state and local compose drafts', async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'secretary-it-'))
  const databasePath = path.join(directory, 'state', 'bot.sqlite')
  context.after(async () => rm(directory, { recursive: true, force: true }))

  const store = await StateStore.open(databasePath)
  store.set('crash_count', '2')
  store.audit({ actor: '32345678901234567', action: 'test', detail: 'fixture' })
  store.saveDraft({
    id: 'p-123456789abc',
    body: 'Private test compose',
    queue: 'first',
    tags: ['fixture'],
    evergreen: true,
    status: 'retry',
  })
  assert.equal(store.get('crash_count'), '2')
  assert.equal(store.getDraft('p-123456789abc')?.body, 'Private test compose')
  assert.equal(store.getDraft('p-123456789abc')?.tags_json, '["fixture"]')
  assert.equal(store.getDraft('p-123456789abc')?.evergreen, 1)
  store.recordAnnouncement('p-123456789abc', 'bluesky', 'at://example/old')
  store.recordAnnouncement('p-123456789abc', 'bluesky', 'at://example/new')
  assert.equal(store.getAnnouncement('p-123456789abc', 'bluesky'), 'at://example/new')
  store.close()

  const reopened = await StateStore.open(databasePath)
  assert.equal(reopened.get('crash_count'), '2')
  assert.equal(reopened.getAnnouncement('p-123456789abc', 'bluesky'), 'at://example/new')
  assert.equal(reopened.getDraft('p-123456789abc')?.status, 'retry')
  reopened.deleteDraft('p-123456789abc')
  assert.equal(reopened.getDraft('p-123456789abc'), undefined)
  reopened.close()
})
