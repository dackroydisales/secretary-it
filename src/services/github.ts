export type GitHubRepository = {
  owner: string
  name: string
}

export type GitHubFile = {
  path: string
  sha: string
  content: string
}

export class GitHubError extends Error {
  readonly status: number
  readonly retryAfter?: number

  constructor(status: number, message: string, retryAfter?: number) {
    super(message)
    this.name = 'GitHubError'
    this.status = status
    this.retryAfter = retryAfter
  }
}

const API_ROOT = 'https://api.github.com'

function encodePath(value: string): string {
  return value.split('/').map(encodeURIComponent).join('/')
}

export class GitHubService {
  readonly #token: string
  readonly #committer: { name: string; email: string }

  constructor(token: string, committer: { name: string; email: string }) {
    this.#token = token
    this.#committer = committer
  }

  async #request<T>(
    url: URL | string,
    options: RequestInit = {},
    allowNotFound = false,
  ): Promise<T | null> {
    const response = await fetch(url, {
      ...options,
      signal: options.signal ?? AbortSignal.timeout(15_000),
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${this.#token}`,
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'secretary-it',
        ...options.headers,
      },
    })

    if (allowNotFound && response.status === 404) return null
    if (!response.ok) {
      throw new GitHubError(
        response.status,
        `GitHub API request failed with ${response.status}.`,
        Number(response.headers.get('retry-after')) || undefined,
      )
    }
    if (response.status === 204) return null
    return await response.json() as T
  }

  async readFile(
    repository: GitHubRepository,
    filePath: string,
    branch: string,
  ): Promise<GitHubFile | null> {
    const url = new URL(
      `${API_ROOT}/repos/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.name)}/contents/${encodePath(filePath)}`,
    )
    url.searchParams.set('ref', branch)
    const result = await this.#request<{
      type: string
      path: string
      sha: string
      content: string
      encoding: string
    }>(url, {}, true)

    if (!result) return null
    if (result.type !== 'file' || result.encoding !== 'base64') {
      throw new Error(`Expected a base64-encoded file at ${filePath}.`)
    }
    return {
      path: result.path,
      sha: result.sha,
      content: Buffer.from(result.content.replace(/\s/g, ''), 'base64').toString('utf8'),
    }
  }

  async writeFile(input: {
    repository: GitHubRepository
    filePath: string
    branch: string
    content: string
    message: string
    sha?: string
  }): Promise<void> {
    const url = `${API_ROOT}/repos/${encodeURIComponent(input.repository.owner)}/${encodeURIComponent(input.repository.name)}/contents/${encodePath(input.filePath)}`
    await this.#request(url, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: input.message,
        content: Buffer.from(input.content, 'utf8').toString('base64'),
        branch: input.branch,
        committer: this.#committer,
        author: this.#committer,
        ...(input.sha ? { sha: input.sha } : {}),
      }),
    })
  }

  async dispatchWorkflow(input: {
    repository: GitHubRepository
    workflow: string
    branch: string
    inputs: Record<string, string | boolean>
  }): Promise<void> {
    const url = `${API_ROOT}/repos/${encodeURIComponent(input.repository.owner)}/${encodeURIComponent(input.repository.name)}/actions/workflows/${encodeURIComponent(input.workflow)}/dispatches`
    await this.#request(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ref: input.branch, inputs: input.inputs }),
    })
  }
}
