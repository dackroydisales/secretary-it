import { posix as path } from 'node:path'
import { parse, stringify } from 'yaml'
import { z } from 'zod'
import type { Config } from '../config.ts'
import type { StateStore } from '../db/store.ts'
import { createPostId, PostIdSchema } from '../post-id.ts'
import { GitHubService } from './github.ts'
import { QueueService } from './queues.ts'

const DraftFrontmatterSchema = z.object({
  title: z.string().trim().min(1).max(160).optional(),
  description: z.string().trim().min(1).max(300).optional(),
  status: z.enum(['draft', 'ready']),
  queue: z.string().optional(),
  tags: z.array(z.string().trim().min(1).max(40)).max(10).default([]),
  evergreen: z.boolean().default(false),
  pubDate: z.never().optional(),
}).strict()

export type ReadyDraft = z.infer<typeof DraftFrontmatterSchema>

export class DraftValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'DraftValidationError'
  }
}

export class DraftQueueError extends Error {
  readonly id: string

  constructor(id: string) {
    super(`Draft ${id} was saved privately, but queueing failed. It is safe to retry.`)
    this.name = 'DraftQueueError'
    this.id = id
  }
}

function checkQueuePolicy(data: ReadyDraft, config: Config): void {
  if (!data.queue || !config.queues.names.includes(data.queue)) {
    throw new DraftValidationError('Choose one of the configured primary queues.')
  }

  if (config.queues.titleRequired.has(data.queue) && !data.title) {
    throw new DraftValidationError('This queue requires an author-written title.')
  }
  if (config.queues.titleForbidden.has(data.queue) && data.title !== undefined) {
    throw new DraftValidationError('This queue does not accept a title.')
  }
}

export function makeReadyDraft(input: {
  queue: string
  title?: string
  description?: string
  body: string
  tags?: string[]
  evergreen?: boolean
}, config: Config): { data: ReadyDraft; body: string } {
  if (!input.body.trim()) throw new DraftValidationError('Post body cannot be empty.')

  const parsed = DraftFrontmatterSchema.safeParse({
    ...(input.title === undefined ? {} : { title: input.title }),
    ...(input.description === undefined ? {} : { description: input.description }),
    status: 'ready',
    queue: input.queue,
    tags: input.tags ?? [],
    evergreen: input.evergreen ?? false,
  })
  if (!parsed.success) throw new DraftValidationError('Draft metadata is invalid.')
  checkQueuePolicy(parsed.data, config)
  return { data: parsed.data, body: input.body.replace(/\r\n?/g, '\n') }
}

export function parseTagList(source: string): string[] {
  if (!source.trim()) return []
  const tags = source.split(',').map((tag) => tag.trim())
  if (
    tags.length > 10
    || tags.some((tag) => !tag || tag.length > 40)
    || new Set(tags.map((tag) => tag.toLocaleLowerCase())).size !== tags.length
  ) {
    throw new DraftValidationError('Enter up to 10 unique comma-separated tags, each 1–40 characters.')
  }
  return tags
}

export function parseAndSanitizeAttachment(
  source: string,
  selectedQueue: string,
  config: Config,
): { data: ReadyDraft; body: string } {
  const match = /^---\s*\n([\s\S]*?)\n---(?:\s*\n|$)/.exec(source)
  let authored: Record<string, unknown> = {}
  let body = source

  if (match) {
    try {
      const parsed = parse(match[1])
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new DraftValidationError('Attachment frontmatter must be a mapping.')
      }
      authored = parsed as Record<string, unknown>
      body = source.slice(match[0].length)
    } catch (error) {
      if (error instanceof DraftValidationError) throw error
      throw new DraftValidationError('Attachment frontmatter could not be parsed.')
    }
  }

  if (authored.status === 'published') {
    throw new DraftValidationError('Published status cannot be submitted as a draft.')
  }

  const cleaned: Record<string, unknown> = {
    title: authored.title,
    description: authored.description,
    status: 'ready',
    queue: selectedQueue,
    tags: authored.tags ?? [],
    evergreen: authored.evergreen ?? false,
  }
  for (const key of Object.keys(cleaned)) {
    if (cleaned[key] === undefined) delete cleaned[key]
  }

  const parsed = DraftFrontmatterSchema.safeParse(cleaned)
  if (!parsed.success) throw new DraftValidationError('Attachment metadata is invalid.')
  if (!body.trim()) throw new DraftValidationError('Attachment body cannot be empty.')
  checkQueuePolicy(parsed.data, config)
  return { data: parsed.data, body: body.replace(/\r\n?/g, '\n') }
}

export function serializeDraft(draft: ReadyDraft, body: string): string {
  const frontmatter = stringify(draft, { lineWidth: 0 }).trimEnd()
  const normalizedBody = body.replace(/\r\n?/g, '\n')
  return `---\n${frontmatter}\n---\n\n${normalizedBody}${normalizedBody.endsWith('\n') ? '' : '\n'}`
}

export class PostService {
  readonly #config: Config
  readonly #github: GitHubService
  readonly #queues: QueueService
  readonly #store: StateStore

  constructor(config: Config, github: GitHubService, queues: QueueService, store: StateStore) {
    this.#config = config
    this.#github = github
    this.#queues = queues
    this.#store = store
  }

  async verifyConfiguration(): Promise<void> {
    const [queues, quarantine] = await Promise.all([
      this.#queues.list(),
      this.#github.readFile(
        this.#config.repositories.control,
        this.#config.paths.quarantinePath,
        this.#config.repositories.controlBranch,
      ),
    ])
    if (queues.length !== this.#config.queues.names.length * 2) {
      throw new Error('Configured queue paths do not match the private control repository.')
    }
    if (!quarantine) {
      throw new Error('Configured quarantine path is missing from the private control repository.')
    }
    let entries: unknown
    try {
      entries = parse(quarantine.content)
    } catch {
      throw new Error('Configured quarantine file is not valid YAML.')
    }
    if (!Array.isArray(entries) || entries.some((id) => typeof id !== 'string')) {
      throw new Error('Configured quarantine file must contain a list of IDs.')
    }
  }

  async create(input: {
    queue: string
    title?: string
    description?: string
    body: string
    tags?: string[]
    evergreen?: boolean
  }, preferredId?: string): Promise<{ id: string; queued: boolean }> {
    const draft = makeReadyDraft(input, this.#config)
    const repositories = this.#config.repositories
    const queueEntries = await this.#queues.list()
    const firstCandidate = preferredId ?? createPostId()
    if (!PostIdSchema.safeParse(firstCandidate).success) {
      throw new DraftValidationError('Draft ID is invalid.')
    }

    let id = ''
    let createRemoteFile = false

    for (let attempt = 0; attempt < 8; attempt += 1) {
      const candidate = attempt === 0
        ? firstCandidate
        : createPostId()

      const draftPath = path.join(this.#config.paths.draftsDir, `${candidate}.md`)
      const publishedPath = path.join(this.#config.paths.publishedDir, `${candidate}.md`)
      const [existingDraft, existingPublished, quarantineFile] = await Promise.all([
        this.#github.readFile(repositories.drafts, draftPath, repositories.draftsBranch),
        this.#github.readFile(repositories.control, publishedPath, repositories.controlBranch),
        this.#github.readFile(
          repositories.control,
          this.#config.paths.quarantinePath,
          repositories.controlBranch,
        ),
      ])

      let quarantined: unknown = []
      if (!quarantineFile) {
        throw new Error('Quarantine path is missing; refusing to allocate a post ID.')
      }
      try {
        quarantined = parse(quarantineFile.content)
      } catch {
        throw new Error('Quarantine data is invalid; refusing to allocate a post ID.')
      }
      if (!Array.isArray(quarantined)) {
        throw new Error('Quarantine data is invalid; refusing to allocate a post ID.')
      }
      const alreadyQueued = queueEntries.some((queue) => queue.ids.includes(candidate))
      const sameDraft = existingDraft?.content === serializeDraft(draft.data, draft.body)
      const unused = !existingDraft && !alreadyQueued
      if (
        !existingPublished
        && !quarantined.includes(candidate)
        && (unused || sameDraft)
      ) {
        id = candidate
        createRemoteFile = unused
        break
      }
      if (attempt === 0 && preferredId) {
        throw new DraftValidationError('This draft ID is already in use; reopen the compose form.')
      }
    }

    if (!id) throw new Error('Could not allocate a unique post ID; retry once.')

    const draftPath = path.join(this.#config.paths.draftsDir, `${id}.md`)
    const markdown = serializeDraft(draft.data, draft.body)
    if (createRemoteFile) {
      await this.#github.writeFile({
        repository: repositories.drafts,
        filePath: draftPath,
        branch: repositories.draftsBranch,
        content: markdown,
        message: `draft: add ${id}`,
      })
    }

    try {
      const latestQueues = await this.#queues.list()
      const alreadyQueued = latestQueues.find((queue) => queue.ids.includes(id))
      if (alreadyQueued && alreadyQueued.name !== input.queue) {
        throw new Error('This ID is already queued elsewhere; reconcile the queue before retrying.')
      }
      if (!alreadyQueued) {
        await this.#queues.add(input.queue, id)
      }
      this.#store.deleteDraft(id)
      return { id, queued: true }
    } catch {
      const finalQueues = await this.#queues.list().catch(() => [])
      const alreadyQueued = finalQueues.find((queue) => queue.ids.includes(id))
      if (alreadyQueued?.name === input.queue) {
        this.#store.deleteDraft(id)
        return { id, queued: true }
      }
      this.#store.saveDraft({
        id,
        title: draft.data.title,
        body: draft.body,
        queue: input.queue,
        description: draft.data.description,
        tags: draft.data.tags,
        evergreen: draft.data.evergreen,
        status: 'retry',
      })
      throw new DraftQueueError(id)
    }
  }
}
