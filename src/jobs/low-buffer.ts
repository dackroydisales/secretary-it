import type { Config } from '../config.ts'
import type { StateStore } from '../db/store.ts'
import type { QueueService } from '../services/queues.ts'

export type BufferNotice = {
  queue: string
  regularCount: number
  emergencyCount: number
  threshold: number
}

export function findLowBuffers(
  entries: Array<{ name: string; emergency: boolean; ids: string[] }>,
  config: Config,
): BufferNotice[] {
  const byName = new Map(entries.map((entry) => [entry.name, entry]))
  return config.queues.names.flatMap((name) => {
    const regular = byName.get(name)
    const emergency = byName.get(`${name}${config.queues.emergencySuffix}`)
    if (!regular) return []
    const threshold = config.queues.lowBufferThresholds[name]
    if (regular.ids.length > threshold) return []
    return [{
      queue: name,
      regularCount: regular.ids.length,
      emergencyCount: emergency?.ids.length ?? 0,
      threshold,
    }]
  })
}

export class LowBufferMonitor {
  readonly #config: Config
  readonly #queues: QueueService
  readonly #store: StateStore
  readonly #notify: (message: string) => Promise<void>

  constructor(input: {
    config: Config
    queues: QueueService
    store: StateStore
    notify: (message: string) => Promise<void>
  }) {
    this.#config = input.config
    this.#queues = input.queues
    this.#store = input.store
    this.#notify = input.notify
  }

  async check(now = new Date()): Promise<BufferNotice[]> {
    const entries = await this.#queues.list()
    const lows = findLowBuffers(entries, this.#config)
    const lowByQueue = new Map(lows.map((notice) => [notice.queue, notice]))
    const cooldown = this.#config.queues.lowBufferCooldownMinutes * 60_000

    for (const queue of this.#config.queues.names) {
      const key = `low-buffer-notified:${queue}`
      const notice = lowByQueue.get(queue)
      if (!notice) {
        this.#store.delete(key)
        continue
      }

      const lastSent = Date.parse(this.#store.get(key) ?? '')
      if (Number.isFinite(lastSent) && now.getTime() - lastSent < cooldown) continue

      const emergencySuffix = notice.emergencyCount === 1 ? 'item' : 'items'
      await this.#notify(
        `Low buffer for \`${notice.queue}\`: ${notice.regularCount} regular item(s) (threshold ${notice.threshold}); reserve shelf has ${notice.emergencyCount} ${emergencySuffix}.`,
      )
      this.#store.set(key, now.toISOString())
    }
    return lows
  }
}
