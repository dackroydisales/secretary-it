import { parse } from 'yaml'
import type { Config } from '../config.ts'
import type { StateStore } from '../db/store.ts'
import type { GitHubService } from './github.ts'

export type Schedule = {
  timezone: string
  epoch: string
  lateness_min: number
  cron_minutes: number[]
  paused: boolean
  slots: Record<string, string[]>
  title_required_queues: string[]
  title_forbidden_queues: string[]
}

const CACHE_KEY = 'schedule_cache'
const FETCHED_KEY = 'schedule_fetched_at'
const MAX_CACHE_AGE_MS = 6 * 60 * 60 * 1000

function validateSchedule(value: unknown, config: Config): Schedule {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Remote schedule is not a mapping.')
  }
  const schedule = value as Record<string, unknown>
  if (typeof schedule.timezone !== 'string') throw new Error('Remote schedule has no timezone.')
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: schedule.timezone })
  } catch {
    throw new Error('Remote schedule timezone is invalid.')
  }
  if (typeof schedule.epoch !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(schedule.epoch)) {
    throw new Error('Remote schedule epoch is invalid.')
  }
  const epoch = new Date(`${schedule.epoch}T00:00:00Z`)
  if (
    !Number.isFinite(epoch.getTime())
    || epoch.toISOString().slice(0, 10) !== schedule.epoch
  ) {
    throw new Error('Remote schedule epoch is invalid.')
  }
  if (!Number.isInteger(schedule.lateness_min) || Number(schedule.lateness_min) < 1) {
    throw new Error('Remote schedule lateness is invalid.')
  }
  if (
    !Array.isArray(schedule.cron_minutes)
    || schedule.cron_minutes.length === 0
    || schedule.cron_minutes.some((minute) => !Number.isInteger(minute) || minute < 0 || minute > 59)
    || new Set(schedule.cron_minutes).size !== schedule.cron_minutes.length
    || !schedule.cron_minutes.some((minute) => minute <= Number(schedule.lateness_min))
  ) {
    throw new Error('Remote schedule cron minutes are invalid.')
  }
  if (typeof schedule.paused !== 'boolean') throw new Error('Remote schedule pause state is invalid.')
  if (!schedule.slots || typeof schedule.slots !== 'object' || Array.isArray(schedule.slots)) {
    throw new Error('Remote schedule slots are invalid.')
  }
  const scheduledQueues = Object.keys(schedule.slots)
  if (
    scheduledQueues.length !== config.queues.names.length
    || scheduledQueues.some((name) => !config.queues.names.includes(name))
  ) {
    throw new Error('Remote queue names do not match bot configuration.')
  }

  const slots: Record<string, string[]> = {}
  for (const name of config.queues.names) {
    const times = (schedule.slots as Record<string, unknown>)[name]
    if (
      !Array.isArray(times)
      || times.length === 0
      || times.some((time) => typeof time !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time))
    ) {
      throw new Error(`Remote schedule times are invalid for configured queue ${name}.`)
    }
    slots[name] = times as string[]
  }
  const required = schedule.title_required_queues
  const forbidden = schedule.title_forbidden_queues
  if (
    !Array.isArray(required)
    || !Array.isArray(forbidden)
    || [...required, ...forbidden].some((name) => typeof name !== 'string' || !config.queues.names.includes(name))
    || config.queues.names.some((name) => required.includes(name) === forbidden.includes(name))
    || required.length + forbidden.length !== config.queues.names.length
    || config.queues.titleRequired.size !== required.length
    || config.queues.titleForbidden.size !== forbidden.length
    || required.some((name) => !config.queues.titleRequired.has(name))
    || forbidden.some((name) => !config.queues.titleForbidden.has(name))
  ) {
    throw new Error('Remote queue title policies do not match bot configuration.')
  }

  return {
    timezone: schedule.timezone,
    epoch: schedule.epoch,
    lateness_min: Number(schedule.lateness_min),
    cron_minutes: schedule.cron_minutes as number[],
    paused: schedule.paused,
    slots,
    title_required_queues: required as string[],
    title_forbidden_queues: forbidden as string[],
  }
}

export class ScheduleService {
  readonly #config: Config
  readonly #github: GitHubService
  readonly #store: StateStore

  constructor(config: Config, github: GitHubService, store: StateStore) {
    this.#config = config
    this.#github = github
    this.#store = store
  }

  async get(input: { force?: boolean; now?: Date } = {}): Promise<Schedule> {
    const now = input.now ?? new Date()
    const cachedValue = this.#store.get(CACHE_KEY)
    const fetchedAt = Number(this.#store.get(FETCHED_KEY) ?? 0)
    const cacheFresh = Number.isFinite(fetchedAt)
      && now.getTime() - fetchedAt < MAX_CACHE_AGE_MS

    if (!input.force && cacheFresh && cachedValue) {
      try {
        return validateSchedule(JSON.parse(cachedValue), this.#config)
      } catch {
        this.#store.delete(CACHE_KEY)
        this.#store.delete(FETCHED_KEY)
      }
    }

    try {
      const file = await this.#github.readFile(
        this.#config.repositories.control,
        this.#config.paths.schedulePath,
        this.#config.repositories.controlBranch,
      )
      if (!file) throw new Error('Remote schedule file is missing.')
      const schedule = validateSchedule(parse(file.content), this.#config)
      this.#store.set(CACHE_KEY, JSON.stringify(schedule))
      this.#store.set(FETCHED_KEY, String(now.getTime()))
      return schedule
    } catch (error) {
      if (cachedValue) {
        try {
          return validateSchedule(JSON.parse(cachedValue), this.#config)
        } catch {
          // Report the source failure below instead of using invalid cached data.
        }
      }
      throw error
    }
  }
}
