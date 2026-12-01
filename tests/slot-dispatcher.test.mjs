import test from 'node:test'
import assert from 'node:assert/strict'
import { SlotDispatcher } from '../src/jobs/slot-dispatcher.ts'
import { addDays, boundariesForLocalDate, zonedDateKey } from '../src/jobs/slot-boundaries.ts'

function schedule(overrides = {}) {
  return {
    timezone: 'America/New_York',
    epoch: '2026-11-30',
    lateness_min: 55,
    cron_minutes: [7, 22, 37, 45],
    paused: false,
    slots: { weekday: ['06:00', '18:00'], saturday: ['12:00'] },
    title_required_queues: ['saturday'],
    title_forbidden_queues: ['weekday'],
    ...overrides,
  }
}

function harness({ current = schedule(), fail = false } = {}) {
  const mode = { fail }
  const values = new Map()
  const calls = []
  const store = {
    get: (key) => values.get(key),
    set: (key, value) => values.set(key, value),
  }
  const github = {
    dispatchWorkflow: async (input) => {
      calls.push(input)
      if (mode.fail) throw new Error('dispatch rejected')
    },
  }
  const service = new SlotDispatcher({
    config: {
      repositories: {
        control: { owner: 'owner', name: 'blog-control' },
        controlBranch: 'main',
        publishWorkflow: 'publish-slot.yml',
      },
    },
    github,
    schedule: { get: async () => current },
    store,
  })
  return { service, calls, values, mode }
}

test('slot boundaries use the configured local timezone and skip weekends and invalid local times', () => {
  const monday = boundariesForLocalDate('2026-12-01', schedule(), 'weekday', 'saturday')
  assert.deepEqual(monday.map((b) => b.id), ['2026-12-01T06:00', '2026-12-01T18:00'])
  assert.equal(monday[0].instant.toISOString(), '2026-12-01T11:00:00.000Z')
  assert.equal(monday[1].instant.toISOString(), '2026-12-01T23:00:00.000Z')

  assert.deepEqual(
    boundariesForLocalDate('2026-12-05', schedule(), 'weekday', 'saturday').map((b) => b.id),
    ['2026-12-05T12:00'],
  )
  assert.deepEqual(boundariesForLocalDate('2026-12-06', schedule(), 'weekday', 'saturday'), [])
  assert.deepEqual(
    boundariesForLocalDate('2026-03-08', schedule({ slots: { weekday: ['02:30'] } }), 'weekday', 'saturday'),
    [],
  )
})

test('date keys follow the schedule timezone across midnight and year boundaries', () => {
  assert.equal(zonedDateKey(new Date('2026-12-01T04:59:00Z'), 'America/New_York'), '2026-11-30')
  assert.equal(zonedDateKey(new Date('2026-12-01T05:00:00Z'), 'America/New_York'), '2026-12-01')
  assert.equal(addDays('2026-12-31', 1), '2027-01-01')
})

test('the dispatcher fires one tick at the boundary and does not repeat it', async () => {
  const { service, calls } = harness()
  const result = await service.check(new Date('2026-12-01T11:00:30Z'))
  assert.deepEqual(result.dispatched, ['2026-12-01T06:00'])
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].inputs, { action: 'tick' })
  assert.equal(calls[0].workflow, 'publish-slot.yml')

  await service.check(new Date('2026-12-01T11:02:00Z'))
  assert.equal(calls.length, 1)
})

test('the dispatcher ignores slots outside the lateness window and paused schedules', async () => {
  const late = harness()
  await late.service.check(new Date('2026-12-01T11:56:14Z'))
  assert.equal(late.calls.length, 0)

  const paused = harness({ current: schedule({ paused: true }) })
  await paused.service.check(new Date('2026-12-01T11:00:30Z'))
  assert.equal(paused.calls.length, 0)

  const future = harness()
  await future.service.check(new Date('2026-12-01T10:59:59Z'))
  assert.equal(future.calls.length, 0)
})

test('a failed dispatch is retried until it succeeds, then stops', async () => {
  const { service, calls, values, mode } = harness({ fail: true })
  const first = await service.check(new Date('2026-12-01T11:00:30Z'))
  assert.deepEqual(first.dispatched, [])
  assert.equal(calls.length, 1)
  const stored = JSON.parse(values.get('slot_dispatches'))
  assert.equal(stored['2026-12-01T06:00'].status, 'failed')
  assert.equal(stored['2026-12-01T06:00'].attempts, 1)

  mode.fail = false
  const retried = await service.check(new Date('2026-12-01T11:01:30Z'))
  assert.deepEqual(retried.retried, ['2026-12-01T06:00'])
  assert.equal(calls.length, 2)
  const recovered = JSON.parse(values.get('slot_dispatches'))
  assert.equal(recovered['2026-12-01T06:00'].status, 'ok')

  await service.check(new Date('2026-12-01T11:02:30Z'))
  assert.equal(calls.length, 2)
})
