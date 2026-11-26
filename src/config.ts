export type Repository = {
  owner: string
  name: string
}

export type Config = {
  discord: {
    token: string
    clientId: string
    guildId: string
    allowedUserIds: Set<string>
    secretaryChannelId: string
    contentChannelId: string
  }
  repositories: {
    control: Repository
    controlBranch: string
    drafts: Repository
    draftsBranch: string
    contentToken: string
    actionsToken: string
    publishWorkflow: string
    contentTokenExpiresAt?: Date
    actionsTokenExpiresAt?: Date
  }
  site: {
    feedUrl: URL
    publicUrl: URL
    authorName: string
    authorEmail: string
  }
  paths: {
    queueDir: string
    draftsDir: string
    publishedDir: string
    schedulePath: string
    quarantinePath: string
    databasePath: string
  }
  queues: {
    names: string[]
    emergencySuffix: string
    titleRequired: Set<string>
    titleForbidden: Set<string>
    lowBufferThresholds: Record<string, number>
    lowBufferCooldownMinutes: number
  }
  bluesky?: {
    handle: string
    appPassword: string
  }
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ConfigError'
  }
}

function required(env: NodeJS.ProcessEnv, key: string): string {
  const value = env[key]?.trim()
  if (!value) throw new ConfigError(`Missing required environment variable: ${key}`)
  return value
}

function discordId(env: NodeJS.ProcessEnv, key: string): string {
  const value = required(env, key)
  if (!/^\d{17,20}$/.test(value)) {
    throw new ConfigError(`${key} must be a Discord snowflake ID.`)
  }
  return value
}

function repository(env: NodeJS.ProcessEnv, key: string): Repository {
  const value = required(env, key)
  const match = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(value)
  if (!match) throw new ConfigError(`${key} must use owner/repository format.`)
  return { owner: match[1], name: match[2] }
}

function httpsUrl(env: NodeJS.ProcessEnv, key: string): URL {
  let value: URL
  try {
    value = new URL(required(env, key))
  } catch {
    throw new ConfigError(`${key} must be a valid HTTPS URL.`)
  }
  if (value.protocol !== 'https:') throw new ConfigError(`${key} must be a valid HTTPS URL.`)
  return value
}

function queueNames(env: NodeJS.ProcessEnv): string[] {
  const values = required(env, 'QUEUE_NAMES')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean)

  if (values.length === 0) throw new ConfigError('QUEUE_NAMES must not be empty.')
  if (values.length > 12) {
    throw new ConfigError('QUEUE_NAMES must contain at most 12 entries for Discord choice limits.')
  }
  if (new Set(values).size !== values.length) {
    throw new ConfigError('QUEUE_NAMES must not contain duplicates.')
  }
  if (values.some((value) => !/^[a-z][a-z0-9_-]{0,31}$/.test(value))) {
    throw new ConfigError('QUEUE_NAMES entries must be lowercase command-safe names.')
  }
  return values
}

function queueNameSet(env: NodeJS.ProcessEnv, key: string): Set<string> {
  const values = required(env, key)
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean)
  if (new Set(values).size !== values.length) {
    throw new ConfigError(`${key} must not contain duplicates.`)
  }
  return new Set(values)
}

function bufferThresholds(env: NodeJS.ProcessEnv, names: string[]): Record<string, number> {
  const entries = required(env, 'LOW_BUFFER_THRESHOLDS')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
  const result: Record<string, number> = {}

  for (const entry of entries) {
    const match = /^([a-z][a-z0-9_-]{0,31}):(\d{1,3})$/.exec(entry)
    if (!match || !names.includes(match[1]) || Object.hasOwn(result, match[1])) {
      throw new ConfigError('LOW_BUFFER_THRESHOLDS must map each base queue to one integer threshold.')
    }
    result[match[1]] = Number(match[2])
  }
  if (names.some((name) => !Object.hasOwn(result, name))) {
    throw new ConfigError('LOW_BUFFER_THRESHOLDS must define every base queue.')
  }
  return result
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const blueskyHandle = env.BLUESKY_HANDLE?.trim()
  const blueskyAppPassword = env.BLUESKY_APP_PASSWORD?.trim()
  if (Boolean(blueskyHandle) !== Boolean(blueskyAppPassword)) {
    throw new ConfigError('BLUESKY_HANDLE and BLUESKY_APP_PASSWORD must be configured together.')
  }

  const userIds = required(env, 'ALLOWED_USER_IDS')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean)
  if (userIds.length === 0 || userIds.some((value) => !/^\d{17,20}$/.test(value))) {
    throw new ConfigError('ALLOWED_USER_IDS must be a comma-separated list of Discord snowflake IDs.')
  }

  const parseExpiry = (key: string): Date | undefined => {
    const value = env[key]?.trim()
    if (!value) return undefined
    const date = new Date(value)
    if (!Number.isFinite(date.getTime())) {
      throw new ConfigError(`${key} must be a valid date.`)
    }
    return date
  }
  const contentTokenExpiresAt = parseExpiry('BLOG_CONTENT_PAT_EXPIRES')
  const actionsTokenExpiresAt = parseExpiry('BLOG_ACTIONS_PAT_EXPIRES')

  const emergencySuffix = required(env, 'QUEUE_EMERGENCY_SUFFIX')
  if (!/^[a-z0-9_-]{1,24}$/.test(emergencySuffix)) {
    throw new ConfigError('QUEUE_EMERGENCY_SUFFIX must be a short lowercase suffix.')
  }
  const names = queueNames(env)
  const titleRequired = queueNameSet(env, 'TITLE_REQUIRED_QUEUES')
  const titleForbidden = queueNameSet(env, 'TITLE_FORBIDDEN_QUEUES')
  if (
    names.some((name) => !titleRequired.has(name) && !titleForbidden.has(name))
    || [...titleRequired, ...titleForbidden].some((name) => !names.includes(name))
    || [...titleRequired].some((name) => titleForbidden.has(name))
  ) {
    throw new ConfigError('Every configured queue must have exactly one title policy.')
  }
  const emergencyNames = new Set(names.map((name) => `${name}${emergencySuffix}`))
  if (names.some((name) => emergencyNames.has(name))) {
    throw new ConfigError('QUEUE_NAMES collide with generated emergency queue names.')
  }
  if (names.some((name) => name.endsWith(emergencySuffix))) {
    throw new ConfigError('Base queue names must not end with the emergency suffix.')
  }
  const lowBufferCooldownMinutes = Number(env.LOW_BUFFER_ALERT_COOLDOWN_MINUTES || '1440')
  if (!Number.isInteger(lowBufferCooldownMinutes) || lowBufferCooldownMinutes < 60 || lowBufferCooldownMinutes > 10080) {
    throw new ConfigError('LOW_BUFFER_ALERT_COOLDOWN_MINUTES must be from 60 to 10080.')
  }
  const publishWorkflow = required(env, 'PUBLISH_WORKFLOW')
  if (!/^[A-Za-z0-9_.-]+\.ya?ml$/.test(publishWorkflow)) {
    throw new ConfigError('PUBLISH_WORKFLOW must be a workflow filename.')
  }

  return {
    discord: {
      token: required(env, 'DISCORD_TOKEN'),
      clientId: discordId(env, 'DISCORD_CLIENT_ID'),
      guildId: discordId(env, 'DISCORD_GUILD_ID'),
      allowedUserIds: new Set(userIds),
      secretaryChannelId: discordId(env, 'SECRETARY_CHANNEL_ID'),
      contentChannelId: discordId(env, 'BLOG_CHANNEL_ID'),
    },
    repositories: {
      control: repository(env, 'BLOG_REPO'),
      controlBranch: env.BLOG_BRANCH?.trim() || 'main',
      drafts: repository(env, 'DRAFTS_REPO'),
      draftsBranch: env.DRAFTS_BRANCH?.trim() || 'main',
      contentToken: required(env, 'BLOG_CONTENT_PAT'),
      actionsToken: required(env, 'BLOG_ACTIONS_PAT'),
      publishWorkflow,
      ...(contentTokenExpiresAt ? { contentTokenExpiresAt } : {}),
      ...(actionsTokenExpiresAt ? { actionsTokenExpiresAt } : {}),
    },
    site: {
      feedUrl: httpsUrl(env, 'BLOG_FEED_URL'),
      publicUrl: httpsUrl(env, 'BLOG_PUBLIC_URL'),
      authorName: required(env, 'BLOG_AUTHOR_NAME'),
      authorEmail: required(env, 'BLOG_AUTHOR_EMAIL'),
    },
    paths: {
      queueDir: required(env, 'QUEUE_DIR'),
      draftsDir: required(env, 'DRAFTS_DIR'),
      publishedDir: required(env, 'PUBLISHED_DIR'),
      schedulePath: required(env, 'SCHEDULE_PATH'),
      quarantinePath: required(env, 'QUARANTINE_PATH'),
      databasePath: required(env, 'DB_PATH'),
    },
    queues: {
      names,
      emergencySuffix,
      titleRequired,
      titleForbidden,
      lowBufferThresholds: bufferThresholds(env, names),
      lowBufferCooldownMinutes,
    },
    ...(blueskyHandle && blueskyAppPassword
      ? { bluesky: { handle: blueskyHandle, appPassword: blueskyAppPassword } }
      : {}),
  }
}

export function isAuthorized(config: Config, userId: string): boolean {
  return config.discord.allowedUserIds.has(userId)
}
