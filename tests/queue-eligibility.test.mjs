import test from 'node:test'
import assert from 'node:assert/strict'
import { isEligibleForQueue } from '../src/services/queue-eligibility.ts'

const baseNames = ['first', 'second']
const suffix = '-reserve'

test('regular queues require ready status and their matching configured hint', () => {
  assert.equal(isEligibleForQueue('first', baseNames, suffix, {
    status: 'ready',
    queue: 'first',
  }), true)
  assert.equal(isEligibleForQueue('first', baseNames, suffix, {
    status: 'draft',
    queue: 'first',
  }), false)
  assert.equal(isEligibleForQueue('first', baseNames, suffix, {
    status: 'ready',
    queue: 'second',
  }), false)
})

test('emergency shelves only accept evergreen drafts assigned to their base queue', () => {
  assert.equal(isEligibleForQueue('second-reserve', baseNames, suffix, {
    status: 'ready',
    queue: 'second',
    evergreen: true,
  }), true)
  assert.equal(isEligibleForQueue('second-reserve', baseNames, suffix, {
    status: 'ready',
    queue: 'second',
    evergreen: false,
  }), false)
  assert.equal(isEligibleForQueue('second-reserve', baseNames, suffix, {
    status: 'ready',
    queue: 'first',
    evergreen: true,
  }), false)
})
