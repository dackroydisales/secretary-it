import test from 'node:test'
import assert from 'node:assert/strict'
import { guardInteraction } from '../src/discord/guard.ts'

test('interaction handler errors are contained and reported ephemerally', async () => {
  let replied
  const interaction = {
    isRepliable: () => true,
    deferred: false,
    replied: false,
    reply: async (response) => { replied = response },
  }
  await guardInteraction(interaction, async () => {
    throw new Error('fixture')
  })
  assert.match(replied.content, /could not be completed/)
  assert.equal(replied.flags, 64)
})

test('failure while reporting an interaction does not escape the guard', async () => {
  const interaction = {
    isRepliable: () => true,
    deferred: true,
    replied: false,
    followUp: async () => { throw new Error('Discord is unavailable') },
  }
  await assert.doesNotReject(guardInteraction(interaction, async () => {
    throw new Error('handler failed')
  }))
})
