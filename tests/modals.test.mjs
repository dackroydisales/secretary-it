import test from 'node:test'
import assert from 'node:assert/strict'
import { buildComposeModal } from '../src/discord/modals.ts'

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
