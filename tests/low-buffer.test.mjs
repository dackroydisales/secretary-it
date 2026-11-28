import test from 'node:test'
import assert from 'node:assert/strict'
import { LowBufferMonitor, findLowBuffers } from '../src/jobs/low-buffer.ts'

const config = {
  queues: {
    names: ['first', 'second'],
    emergencySuffix: '-reserve',
    lowBufferThresholds: { first: 8, second: 1 },
    lowBufferCooldownMinutes: 1440,
  },
}

const stockedReserve = [
  { name: 'first', emergency: false, ids: Array.from({ length: 8 }, (_, i) => `p-${String(i).padStart(12, '0')}`) },
  { name: 'first-reserve', emergency: true, ids: ['p-999999999999', 'p-888888888888'] },
  { name: 'second', emergency: false, ids: ['p-777777777777', 'p-666666666666'] },
  { name: 'second-reserve', emergency: true, ids: ['p-555555555555'] },
]

test('low regular-buffer notices are not suppressed by stocked emergency queues', () => {
  const warnings = findLowBuffers(stockedReserve, config)
  assert.deepEqual(warnings.map((warning) => [
    warning.queue,
    warning.regularCount,
    warning.emergencyCount,
    warning.threshold,
  ]), [['first', 8, 2, 8]])
})

test('a zero threshold warns only when the regular queue is empty', () => {
  const zeroConfig = {
    ...config,
    queues: { ...config.queues, lowBufferThresholds: { first: 0, second: 0 } },
  }
  const emptySecond = stockedReserve.map((entry) => (
    entry.name === 'second' ? { ...entry, ids: [] } : entry
  ))

  assert.deepEqual(findLowBuffers(stockedReserve, zeroConfig), [])
  assert.deepEqual(findLowBuffers(emptySecond, zeroConfig).map((warning) => [
    warning.queue,
    warning.regularCount,
    warning.threshold,
  ]), [['second', 0, 0]])
})

test('sends one notice per cooldown and resets once the regular queue recovers', async () => {
  const values = new Map()
  const sent = []
  let entries = stockedReserve
  const monitor = new LowBufferMonitor({
    config,
    queues: { list: async () => entries },
    store: {
      get: (key) => values.get(key),
      set: (key, value) => values.set(key, value),
      delete: (key) => values.delete(key),
    },
    notify: async (message) => sent.push(message),
  })

  await monitor.check(new Date('2026-11-26T12:00:00Z'))
  await monitor.check(new Date('2026-11-26T13:00:00Z'))
  assert.equal(sent.length, 1)
  assert.match(sent[0], /reserve shelf has 2 items/)

  entries = stockedReserve.map((entry) => entry.name === 'first'
    ? { ...entry, ids: Array.from({ length: 9 }, () => 'p-123456789abc') }
    : entry)
  await monitor.check(new Date('2026-11-26T13:15:00Z'))
  assert.equal(values.has('low-buffer-notified:first'), false)

  entries = stockedReserve
  await monitor.check(new Date('2026-11-26T13:30:00Z'))
  assert.equal(sent.length, 2)

  await monitor.check(new Date('2026-11-26T14:00:00Z'))
  assert.equal(sent.length, 2)
})
