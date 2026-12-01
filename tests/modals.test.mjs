import test from 'node:test'
import assert from 'node:assert/strict'
import { buildComposeModal, buildPrefilledComposeModal } from '../src/discord/modals.ts'

function buildConfig(titleRequired) {
  return {
    queues: {
      titleRequired: new Set(titleRequired ? ['essays'] : []),
    },
  }
}

function input(queue = 'posts', evergreen = false) {
  return {
    config: buildConfig(queue === 'essays'),
    interaction: { user: { id: '12345678901234567' } },
    queue,
    evergreen,
  }
}

test('/post compose modal has no description field and retains tags and body', () => {
  const { config, interaction, queue, evergreen } = input('posts', true)
  const modal = buildComposeModal(config, interaction, queue, evergreen)
  const fields = modal.toJSON().components.flatMap((row) => row.components)

  assert.deepEqual(fields.map((field) => field.custom_id), ['body', 'tags'])
  assert.match(modal.toJSON().custom_id, /:1$/)
})

test('title-required compose modal keeps title and no description field', () => {
  const { config, interaction } = input('essays')
  const modal = buildComposeModal(config, interaction, 'essays', false)
  const fields = modal.toJSON().components.flatMap((row) => row.components)

  assert.deepEqual(fields.map((field) => field.custom_id), ['title', 'body', 'tags'])
  assert.equal(fields.some((field) => field.custom_id === 'description'), false)
})

test('going back to edit reopens the same draft with its current values prefilled', () => {
  const { config } = input('essays')
  const modal = buildPrefilledComposeModal(config, {
    id: 'p-123456789abc',
    userId: '12345678901234567',
    queue: 'essays',
    evergreen: true,
    title: 'An authored title',
    body: 'An authored body',
    tags: ['one', 'two'],
    edit: true,
  })
  const json = modal.toJSON()
  const fields = json.components.flatMap((row) => row.components)

  assert.equal(json.custom_id, 'compose:edit:essays:12345678901234567:p-123456789abc:1')
  assert.deepEqual(fields.map((field) => field.value), ['An authored title', 'An authored body', 'one, two'])
})

test('prefilled values fit the modal field limits', () => {
  const { config } = input()
  const modal = buildPrefilledComposeModal(config, {
    id: 'p-123456789abc',
    userId: '12345678901234567',
    queue: 'posts',
    evergreen: false,
    body: 'x'.repeat(4500),
    tags: ['y'.repeat(350)],
    edit: true,
  })
  const fields = modal.toJSON().components.flatMap((row) => row.components)

  assert.equal([...fields[0].value].length, 4000)
  assert.equal([...fields[1].value].length, 300)
})
