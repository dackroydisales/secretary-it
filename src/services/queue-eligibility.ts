export type DraftQueueMetadata = {
  status?: unknown
  queue?: unknown
  evergreen?: unknown
}

export function baseQueueFor(
  name: string,
  baseNames: readonly string[],
  emergencySuffix: string,
): { base: string; emergency: boolean } | null {
  if (baseNames.includes(name)) return { base: name, emergency: false }
  const base = baseNames.find((candidate) => `${candidate}${emergencySuffix}` === name)
  return base ? { base, emergency: true } : null
}

export function isEligibleForQueue(
  name: string,
  baseNames: readonly string[],
  emergencySuffix: string,
  draft: DraftQueueMetadata,
): boolean {
  const queue = baseQueueFor(name, baseNames, emergencySuffix)
  return Boolean(
    queue
    && draft.status === 'ready'
    && draft.queue === queue.base
    && (!queue.emergency || draft.evergreen === true),
  )
}
