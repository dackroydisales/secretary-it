import { randomBytes } from 'node:crypto'

export const POST_ID_PATTERN = /^p-[a-f0-9]{12}$/

export const PostIdSchema = {
  safeParse(value: unknown): { success: true; data: string } | { success: false } {
    return typeof value === 'string' && POST_ID_PATTERN.test(value)
      ? { success: true, data: value }
      : { success: false }
  },
}

export function createPostId(): string {
  return `p-${randomBytes(6).toString('hex')}`
}
