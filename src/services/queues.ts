import { parse, stringify } from 'yaml'
import { PostIdSchema } from '../post-id.ts'
import type { Config } from '../config.ts'
import { GitHubError, GitHubService } from './github.ts'
import type { GitHubFile } from './github.ts'
import { addItem, moveItem, removeItem, swapItems } from './queue-ops.ts'
import { baseQueueFor, isEligibleForQueue } from './queue-eligibility.ts'

export type QueueEntry = {
  name: string
  emergency: boolean
  ids: string[]
}

export type QueuePreview = {
  id: string
  status: 'ready' | 'draft' | 'published' | 'invalid' | 'missing'
  title?: string
  body: string
}

export class QueueService {
  readonly #config: Config
  readonly #github: GitHubService

  constructor(config: Config, github: GitHubService) {
    this.#config = config
    this.#github = github
  }

  listNames(): string[] {
    return [
      ...this.#config.queues.names,
      ...this.#config.queues.names.map((name) => `${name}${this.#config.queues.emergencySuffix}`),
    ]
  }

  async list(): Promise<QueueEntry[]> {
    return Promise.all(this.listNames().map(async (name) => ({
      name,
      emergency: name.endsWith(this.#config.queues.emergencySuffix),
      ids: await this.#read(name),
    })))
  }

  async preview(id: string): Promise<QueuePreview> {
    const postId = this.#validateId(id)
    const draftPath = `${this.#config.paths.draftsDir.replace(/\/+$/, '')}/${postId}.md`
    const draft = await this.#github.readFile(
      this.#config.repositories.drafts,
      draftPath,
      this.#config.repositories.draftsBranch,
    )
    if (draft) return this.#parsePreview(postId, draft.content)

    const publishedPath = `${this.#config.paths.publishedDir.replace(/\/+$/, '')}/${postId}.md`
    const published = await this.#github.readFile(
      this.#config.repositories.control,
      publishedPath,
      this.#config.repositories.controlBranch,
    )
    if (published) return this.#parsePreview(postId, published.content)
    return { id: postId, status: 'missing', body: '' }
  }

  async add(name: string, id: string): Promise<void> {
    const postId = this.#validateId(id)
    this.#assertQueueName(name)
    const publishedPath = `${this.#config.paths.publishedDir.replace(/\/+$/, '')}/${postId}.md`
    const published = await this.#github.readFile(
      this.#config.repositories.control,
      publishedPath,
      this.#config.repositories.controlBranch,
    )
    if (published) throw new Error('Published posts cannot be added to a queue.')

    const queuePolicy = baseQueueFor(
      name,
      this.#config.queues.names,
      this.#config.queues.emergencySuffix,
    )
    if (!queuePolicy) throw new Error('Queue name is not configured.')
    const draftPath = `${this.#config.paths.draftsDir.replace(/\/+$/, '')}/${postId}.md`
    const draftFile = await this.#github.readFile(
      this.#config.repositories.drafts,
      draftPath,
      this.#config.repositories.draftsBranch,
    )
    if (!draftFile) throw new Error('Only an existing private draft can be queued.')

    const marker = /^---\s*\n([\s\S]*?)\n---(?:\s*\n|$)/.exec(draftFile.content)
    if (!marker) throw new Error('Draft frontmatter is invalid.')
    let metadata: unknown
    try {
      metadata = parse(marker[1])
    } catch {
      throw new Error('Draft frontmatter is invalid.')
    }
    if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
      throw new Error('Draft frontmatter is invalid.')
    }
    const draftData = metadata as Record<string, unknown>
    if (!['draft', 'ready'].includes(String(draftData.status)) || draftData.pubDate !== undefined) {
      throw new Error('Only unpublished drafts without pubDate can be queued.')
    }
    const eligibilityData = { ...draftData, status: 'ready' }
    if (!isEligibleForQueue(
      name,
      this.#config.queues.names,
      this.#config.queues.emergencySuffix,
      eligibilityData,
    )) {
      throw new Error(queuePolicy.emergency
        ? 'Only ready evergreen drafts with the matching queue hint may be added to an emergency queue.'
        : 'Only ready drafts with the matching queue hint may be added to a queue.')
    }

    const queues = await this.list()
    await this.#mutate(name, (ids) => ids.includes(postId) ? ids : addItem(ids, postId))

    if (draftData.status === 'draft') {
      const nextFrontmatter: Record<string, unknown> = { ...draftData, status: 'ready' }
      delete nextFrontmatter.pubDate
      await this.#github.writeFile({
        repository: this.#config.repositories.drafts,
        filePath: draftPath,
        branch: this.#config.repositories.draftsBranch,
        content: `---\n${stringify(nextFrontmatter, { lineWidth: 0 }).trimEnd()}\n---\n\n${draftFile.content.slice(marker[0].length)}`,
        message: `draft: ready ${postId}`,
        sha: draftFile.sha,
      })
    }

    for (const queue of queues) {
      if (queue.name === name || !queue.ids.includes(postId)) continue
      await this.#mutate(queue.name, (ids) =>
        ids.includes(postId) ? removeItem(ids, postId) : ids,
      )
    }
  }

  async move(name: string, id: string, direction: -1 | 1): Promise<void> {
    await this.#mutate(name, (ids) => moveItem(ids, this.#validateId(id), direction))
  }

  async swap(name: string, firstId: string, secondId: string): Promise<void> {
    await this.#mutate(name, (ids) =>
      swapItems(ids, this.#validateId(firstId), this.#validateId(secondId)),
    )
  }

  async remove(name: string, id: string): Promise<void> {
    const postId = this.#validateId(id)
    this.#assertQueueName(name)
    const repositories = this.#config.repositories
    const draftPath = `${this.#config.paths.draftsDir.replace(/\/+$/, '')}/${postId}.md`
    const draftFile = await this.#github.readFile(
      repositories.drafts,
      draftPath,
      repositories.draftsBranch,
    )

    if (draftFile) {
      const marker = /^---\s*\n([\s\S]*?)\n---(?:\s*\n|$)/.exec(draftFile.content)
      if (!marker) throw new Error('Draft frontmatter is invalid.')
      let metadata: unknown
      try {
        metadata = parse(marker[1])
      } catch {
        throw new Error('Draft frontmatter is invalid.')
      }
      if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
        throw new Error('Draft frontmatter is invalid.')
      }

      const draftData = metadata as Record<string, unknown>
      if (draftData.status === 'published') {
        throw new Error('Published posts cannot be removed from a queue.')
      }
      if (!['ready', 'draft'].includes(String(draftData.status))) {
        throw new Error('Draft status is invalid.')
      }
      if (draftData.status === 'ready') {
        draftData.status = 'draft'
        delete draftData.pubDate
        await this.#github.writeFile({
          repository: repositories.drafts,
          filePath: draftPath,
          branch: repositories.draftsBranch,
          content: `---\n${stringify(draftData, { lineWidth: 0 }).trimEnd()}\n---\n\n${draftFile.content.slice(marker[0].length)}`,
          message: `draft: return ${postId} to draft`,
          sha: draftFile.sha,
        })
      }
    }

    await this.#mutate(name, (ids) =>
      ids.includes(postId) ? removeItem(ids, postId) : ids,
    )
  }

  async #mutate(name: string, operation: (ids: string[]) => string[]): Promise<void> {
    this.#assertQueueName(name)
    const repository = this.#config.repositories.control
    const branch = this.#config.repositories.controlBranch
    const filePath = `${this.#config.paths.queueDir.replace(/\/+$/, '')}/${name}.yml`

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const file = await this.#github.readFile(repository, filePath, branch)
      if (!file) throw new Error(`Queue configuration is missing: ${name}.`)
      const before = this.#parseQueue(file)
      const after = operation(before)
      if (after.every((id, index) => id === before[index]) && after.length === before.length) return

      try {
        await this.#github.writeFile({
          repository,
          filePath,
          branch,
          content: stringify(after),
          message: `queue: update ${name}`,
          sha: file.sha,
        })
        return
      } catch (error) {
        if (
          !(error instanceof GitHubError)
          || ![409, 422].includes(error.status)
          || attempt === 2
        ) {
          throw error
        }
      }
    }
  }

  async #read(name: string): Promise<string[]> {
    this.#assertQueueName(name)
    const filePath = `${this.#config.paths.queueDir.replace(/\/+$/, '')}/${name}.yml`
    const file = await this.#github.readFile(
      this.#config.repositories.control,
      filePath,
      this.#config.repositories.controlBranch,
    )
    if (!file) throw new Error(`Queue configuration is missing: ${name}.`)
    return this.#parseQueue(file)
  }

  #parseQueue(file: GitHubFile): string[] {
    let value: unknown
    try {
      value = parse(file.content)
    } catch {
      throw new Error(`Queue configuration is invalid: ${file.path}.`)
    }
    if (
      !Array.isArray(value)
      || value.some((id) => typeof id !== 'string' || !PostIdSchema.safeParse(id).success)
      || new Set(value).size !== value.length
    ) {
      throw new Error(`Queue configuration is invalid: ${file.path}.`)
    }
    return value as string[]
  }

  #parsePreview(id: string, markdown: string): QueuePreview {
    const frontmatter = /^---\s*\n([\s\S]*?)\n---(?:\s*\n|$)/.exec(markdown)
    if (!frontmatter) return { id, status: 'invalid', body: '' }

    let value: unknown
    try {
      value = parse(frontmatter[1])
    } catch {
      return { id, status: 'invalid', body: '' }
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return { id, status: 'invalid', body: '' }
    }

    const data = value as Record<string, unknown>
    const status = ['ready', 'draft', 'published'].includes(String(data.status))
      ? data.status as QueuePreview['status']
      : 'invalid'
    return {
      id,
      status,
      ...(typeof data.title === 'string' ? { title: data.title } : {}),
      body: markdown.slice(frontmatter[0].length),
    }
  }

  #validateId(id: string): string {
    if (!PostIdSchema.safeParse(id).success) throw new Error('Post ID is invalid.')
    return id
  }

  #assertQueueName(name: string): void {
    if (!this.listNames().includes(name)) throw new Error('Queue name is not configured.')
  }
}
