import test from 'node:test'
import assert from 'node:assert/strict'
import {
  addItem,
  moveItem,
  QueueOperationError,
  removeItem,
  swapItems,
} from '../src/services/queue-ops.ts'

const initial = ['p-111111111111', 'p-222222222222', 'p-333333333333']

test('moves and swaps preserve order and IDs', () => {
  assert.deepEqual(moveItem(initial, initial[1], -1), [
    initial[1], initial[0], initial[2],
  ])
  assert.deepEqual(swapItems(initial, initial[0], initial[2]), [
    initial[2], initial[1], initial[0],
  ])
})

test('add/remove are idempotency-safe and refuse invalid operations', () => {
  assert.deepEqual(addItem(initial, 'p-444444444444'), [
    ...initial, 'p-444444444444',
  ])
  assert.deepEqual(removeItem(initial, initial[1]), [initial[0], initial[2]])
  assert.throws(() => addItem(initial, initial[0]), QueueOperationError)
  assert.throws(() => moveItem(initial, initial[0], -1), QueueOperationError)
  assert.throws(() => removeItem(initial, 'p-999999999999'), QueueOperationError)
})
