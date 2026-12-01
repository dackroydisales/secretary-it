import type { Config } from '../config.ts'
import type { StateStore } from '../db/store.ts'
import type { GitHubService } from '../services/github.ts'
import type { Schedule, ScheduleService } from '../services/schedule.ts'
import { addDays, boundariesForLocalDate, zonedDateKey } from './slot-boundaries.ts'

const STATE_KEY = 'slot_dispatches'
const MAX_ATTEMPTS = 4
const RETAIN_MS = 7 * 24 * 60 * 60 * 1000

type DispatchRecord = {
  status: 'ok' | 'failed'
  attempts: number
  at: string
}

export type DispatcherResult = {
  dispatched: string[]
  retried: string[]
}

/**
 * GitHub's `schedule` trigger is best-effort and can arrive after the slot's
 * lateness window has closed. The always-on bot dispatches a tick at each
 * boundary so the private workflow starts while the slot is still open.
 */
export class SlotDispatcher {
  readonly #config: Config
  readonly #github: GitHubService
  readonly #schedule: ScheduleService
  readonly #store: StateStore

  constructor(input: {
    config: Config
    github: GitHubService
    schedule: ScheduleService
    store: StateStore
  }) {
    this.#config = input.config
    this.#github = input.github
    this.#schedule = input.schedule
    this.#store = input.store
  }

  #read(now: Date): Record<string, DispatchRecord> {
    const raw = this.#store.get(STATE_KEY)
    if (!raw) return {}
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      return {}
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}

    const records: Record<string, DispatchRecord> = {}
    const cutoff = now.getTime() - RETAIN_MS
    for (const [slot, value] of Object.entries(parsed)) {
      if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(slot)) continue
      if (!value || typeof value !== 'object' || Array.isArray(value)) continue
      const candidate = value as Record<string, unknown>
      if (candidate.status !== 'ok' && candidate.status !== 'failed') continue
      if (!Number.isInteger(candidate.attempts) || Number(candidate.attempts) < 1) continue
      if (typeof candidate.at !== 'string' || !Number.isFinite(Date.parse(candidate.at))) continue
      if (Date.parse(candidate.at) < cutoff) continue
      records[slot] = {
        status: candidate.status,
        attempts: Number(candidate.attempts),
        at: candidate.at,
      }
    }
    return records
  }

  #write(records: Record<string, DispatchRecord>): void {
    this.#store.set(STATE_KEY, JSON.stringify(records))
  }

  async check(nowValue: Date = new Date()): Promise<DispatcherResult> {
    const now = new Date(nowValue)
    const result: DispatcherResult = { dispatched: [], retried: [] }
    if (!Number.isFinite(now.getTime())) return result

    const schedule: Schedule = await this.#schedule.get({ now })
    if (schedule.paused) return result

    const weekdayQueue = schedule.title_forbidden_queues[0]
    const saturdayQueue = schedule.title_required_queues[0]
    if (!weekdayQueue || !saturdayQueue) return result

    const records = this.#read(now)
    const today = zonedDateKey(now, schedule.timezone)
    let changed = false

    for (const dateKey of [addDays(today, -1), today, addDays(today, 1)]) {
      for (const boundary of boundariesForLocalDate(dateKey, schedule, weekdayQueue, saturdayQueue)) {
        const age = now.getTime() - boundary.instant.getTime()
        if (age < 0 || age > schedule.lateness_min * 60_000) continue
        const prior = records[boundary.id]
        if (prior?.status === 'ok') continue
        if (prior?.status === 'failed' && prior.attempts >= MAX_ATTEMPTS) continue

        const attempts = (prior?.attempts ?? 0) + 1
        try {
          await this.#github.dispatchWorkflow({
            repository: this.#config.repositories.control,
            workflow: this.#config.repositories.publishWorkflow,
            branch: this.#config.repositories.controlBranch,
            inputs: { action: 'tick' },
          })
          records[boundary.id] = { status: 'ok', attempts, at: now.toISOString() }
          result[prior ? 'retried' : 'dispatched'].push(boundary.id)
          console.log(`Dispatched slot tick ${boundary.id}.`)
        } catch (error) {
          records[boundary.id] = { status: 'failed', attempts, at: now.toISOString() }
          console.error(
            `Slot dispatch failed for ${boundary.id} (attempt ${attempts}, ${error instanceof Error ? error.name : 'unknown error'}).`,
          )
        }
        changed = true
      }
    }

    if (changed) this.#write(records)
    return result
  }
}
