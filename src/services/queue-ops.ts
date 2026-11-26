export class QueueOperationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'QueueOperationError'
  }
}

export function moveItem(
  current: readonly string[],
  id: string,
  direction: -1 | 1,
): string[] {
  const next = [...current]
  const index = next.indexOf(id)
  if (index < 0) throw new QueueOperationError('That ID is not in this queue.')
  const destination = index + direction
  if (destination < 0 || destination >= next.length) {
    throw new QueueOperationError('That item is already at the end of the queue.')
  }
  ;[next[index], next[destination]] = [next[destination], next[index]]
  return next
}

export function swapItems(
  current: readonly string[],
  firstId: string,
  secondId: string,
): string[] {
  const next = [...current]
  const first = next.indexOf(firstId)
  const second = next.indexOf(secondId)
  if (first < 0 || second < 0) {
    throw new QueueOperationError('Both IDs must be in this queue.')
  }
  ;[next[first], next[second]] = [next[second], next[first]]
  return next
}

export function removeItem(current: readonly string[], id: string): string[] {
  const index = current.indexOf(id)
  if (index < 0) throw new QueueOperationError('That ID is not in this queue.')
  return [...current.slice(0, index), ...current.slice(index + 1)]
}

export function addItem(current: readonly string[], id: string): string[] {
  if (current.includes(id)) throw new QueueOperationError('That ID is already in this queue.')
  return [...current, id]
}
