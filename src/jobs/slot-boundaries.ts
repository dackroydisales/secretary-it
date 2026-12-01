import type { Schedule } from '../services/schedule.ts'

export type SlotBoundary = {
  id: string
  queue: string
  instant: Date
}

const formatterCache = new Map<string, Intl.DateTimeFormat>()

function zonedParts(instant: Date, timeZone: string) {
  if (!formatterCache.has(timeZone)) {
    formatterCache.set(timeZone, new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    }))
  }
  const parts = Object.fromEntries(
    formatterCache.get(timeZone)!
      .formatToParts(instant)
      .filter((part) => part.type !== 'literal')
      .map(({ type, value }) => [type, Number(value)]),
  )
  return {
    year: parts.year,
    month: parts.month,
    day: parts.day,
    hour: parts.hour,
    minute: parts.minute,
    second: parts.second,
  }
}

export function zonedDateKey(instant: Date, timeZone: string): string {
  const { year, month, day } = zonedParts(instant, timeZone)
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
}

export function dateKeyParts(dateKey: string): { year: number; month: number; day: number } | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey)
  if (!match) return null
  return { year: Number(match[1]), month: Number(match[2]), day: Number(match[3]) }
}

export function addDays(dateKey: string, amount: number): string {
  const parts = dateKeyParts(dateKey)
  if (!parts) throw new TypeError(`Invalid local date: ${dateKey}`)
  return new Date(Date.UTC(parts.year, parts.month - 1, parts.day + amount))
    .toISOString().slice(0, 10)
}

function localTimeCandidates(dateKey: string, time: string, timeZone: string): number[] {
  const date = dateKeyParts(dateKey)
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(time)
  if (!date || !match) return []
  const hour = Number(match[1])
  const minute = Number(match[2])
  const targetAsUtc = Date.UTC(date.year, date.month - 1, date.day, hour, minute, 0)
  const offsets = new Set<number>()

  // Sample across a 72-hour span so both sides of a DST transition are covered.
  for (let deltaHours = -36; deltaHours <= 36; deltaHours += 3) {
    const sample = targetAsUtc + deltaHours * 3_600_000
    const local = zonedParts(new Date(sample), timeZone)
    const renderedAsUtc = Date.UTC(
      local.year,
      local.month - 1,
      local.day,
      local.hour,
      local.minute,
      local.second,
    )
    offsets.add(renderedAsUtc - sample)
  }

  const candidates: number[] = []
  for (const offset of offsets) {
    const candidate = targetAsUtc - offset
    const local = zonedParts(new Date(candidate), timeZone)
    if (
      local.year === date.year
      && local.month === date.month
      && local.day === date.day
      && local.hour === hour
      && local.minute === minute
      && local.second === 0
    ) {
      candidates.push(candidate)
    }
  }
  return [...new Set(candidates)].sort((a, b) => a - b)
}

export function boundariesForLocalDate(
  dateKey: string,
  schedule: Schedule,
  weekdayQueue: string,
  saturdayQueue: string,
): SlotBoundary[] {
  const date = dateKeyParts(dateKey)
  if (!date) return []
  const weekday = new Date(Date.UTC(date.year, date.month - 1, date.day)).getUTCDay()
  const queue = weekday >= 1 && weekday <= 5
    ? weekdayQueue
    : weekday === 6 ? saturdayQueue : undefined
  if (!queue) return []
  const times = schedule.slots[queue]
  if (!times) return []

  const boundaries: SlotBoundary[] = []
  for (const time of times) {
    const candidates = localTimeCandidates(dateKey, time, schedule.timezone)
    if (candidates.length !== 1) continue
    boundaries.push({
      id: `${dateKey}T${time}`,
      queue,
      instant: new Date(candidates[0]),
    })
  }
  return boundaries.sort((a, b) => a.instant.getTime() - b.instant.getTime())
}
