import { mkdir, readFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

export type AuditEntry = {
  actor: string
  action: string
  detail: string
  at?: string
}

export class StateStore {
  readonly #database: DatabaseSync

  private constructor(database: DatabaseSync) {
    this.#database = database
  }

  static async open(databasePath: string): Promise<StateStore> {
    await mkdir(dirname(databasePath), { recursive: true })
    const database = new DatabaseSync(databasePath)
    database.exec('PRAGMA journal_mode = DELETE')
    database.exec('PRAGMA synchronous = FULL')
    database.exec('PRAGMA foreign_keys = ON')
    database.exec('PRAGMA busy_timeout = 2500')

    const schemaUrl = new URL('./schema.sql', import.meta.url)
    const schema = await readFile(fileURLToPath(schemaUrl), 'utf8')
    database.exec(schema)
    const draftColumns = database.prepare('PRAGMA table_info(drafts)').all() as Array<{ name: string }>
    if (!draftColumns.some((column) => column.name === 'tags_json')) {
      database.exec("ALTER TABLE drafts ADD COLUMN tags_json TEXT NOT NULL DEFAULT '[]'")
    }
    if (!draftColumns.some((column) => column.name === 'evergreen')) {
      database.exec('ALTER TABLE drafts ADD COLUMN evergreen INTEGER NOT NULL DEFAULT 0')
    }
    return new StateStore(database)
  }

  get(key: string): string | undefined {
    const row = this.#database
      .prepare('SELECT value FROM kv WHERE key = ?')
      .get(key) as { value?: string } | undefined
    return row?.value
  }

  set(key: string, value: string): void {
    this.#database.prepare(`
      INSERT INTO kv (key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(key, value)
  }

  delete(key: string): void {
    this.#database.prepare('DELETE FROM kv WHERE key = ?').run(key)
  }

  hasSeenPost(slug: string): boolean {
    return Boolean(this.#database
      .prepare('SELECT 1 AS seen FROM seen_posts WHERE slug = ?')
      .get(slug))
  }

  markSeenPost(slug: string, firstSeenAt = new Date().toISOString()): void {
    this.#database.prepare(`
      INSERT INTO seen_posts (slug, first_seen_at) VALUES (?, ?)
      ON CONFLICT(slug) DO NOTHING
    `).run(slug, firstSeenAt)
  }

  getAnnouncement(slug: string, platform: string): string | undefined {
    const row = this.#database
      .prepare('SELECT uri FROM announced WHERE slug = ? AND platform = ?')
      .get(slug, platform) as { uri?: string } | undefined
    return row?.uri
  }

  recordAnnouncement(
    slug: string,
    platform: string,
    uri: string,
    at = new Date().toISOString(),
  ): void {
    this.#database.prepare(`
      INSERT INTO announced (slug, platform, uri, at) VALUES (?, ?, ?, ?)
      ON CONFLICT(slug, platform) DO UPDATE SET uri = excluded.uri, at = excluded.at
    `).run(slug, platform, uri, at)
  }

  audit(entry: AuditEntry): void {
    this.#database.prepare(`
      INSERT INTO audit (actor, action, detail, at) VALUES (?, ?, ?, ?)
    `).run(entry.actor, entry.action, entry.detail, entry.at ?? new Date().toISOString())
  }

  saveDraft(draft: {
    id: string
    title?: string
    body: string
    queue?: string
    description?: string
    tags?: string[]
    evergreen?: boolean
    createdAt?: string
    status: 'compose' | 'retry'
  }): void {
    this.#database.prepare(`
      INSERT INTO drafts (
        id, title, body, queue, description, tags_json, evergreen, created_at, status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        title = excluded.title,
        body = excluded.body,
        queue = excluded.queue,
        description = excluded.description,
        tags_json = excluded.tags_json,
        evergreen = excluded.evergreen,
        status = excluded.status
    `).run(
      draft.id,
      draft.title ?? null,
      draft.body,
      draft.queue ?? null,
      draft.description ?? null,
      JSON.stringify(draft.tags ?? []),
      draft.evergreen ? 1 : 0,
      draft.createdAt ?? new Date().toISOString(),
      draft.status,
    )
  }

  getDraft(id: string): {
    id: string
    title: string | null
    body: string
    queue: string | null
    description: string | null
    tags_json: string
    evergreen: number
    created_at: string
    status: string
  } | undefined {
    return this.#database
      .prepare('SELECT id, title, body, queue, description, tags_json, evergreen, created_at, status FROM drafts WHERE id = ?')
      .get(id) as ReturnType<StateStore['getDraft']>
  }

  deleteDraft(id: string): void {
    this.#database.prepare('DELETE FROM drafts WHERE id = ?').run(id)
  }

  close(): void {
    this.#database.close()
  }
}
