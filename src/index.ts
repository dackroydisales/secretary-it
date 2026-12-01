import { setTimeout as delay } from 'node:timers/promises'
import { Client, GatewayIntentBits } from 'discord.js'
import { ConfigError, loadConfig } from './config.ts'
import { guardInteraction } from './discord/guard.ts'
import { handleInteraction } from './discord/handlers.ts'
import { registerCommands } from './discord/register.ts'
import { StateStore } from './db/store.ts'
import { LowBufferMonitor } from './jobs/low-buffer.ts'
import { AnnouncementJob } from './jobs/announce.ts'
import { SlotDispatcher } from './jobs/slot-dispatcher.ts'
import { BlueskyError, BlueskyService } from './services/bluesky.ts'
import { FeedService } from './services/feed.ts'
import { GitHubError, GitHubService } from './services/github.ts'
import { PostService } from './services/posts.ts'
import { QueueService } from './services/queues.ts'
import { ScheduleService } from './services/schedule.ts'

let store: StateStore | undefined
let client: Client | undefined
let fatalHandling = false

function crashCount(): number {
  const value = Number(store?.get('crash_count') ?? '0')
  return Number.isSafeInteger(value) && value >= 0 ? value : 0
}

async function fatal(error: unknown, source: string): Promise<never> {
  if (fatalHandling) process.exit(1)
  fatalHandling = true

  try {
    store?.set('crash_count', String(crashCount() + 1))
  } catch {
    // Startup may fail before the persistent store is available.
  }

  if (error instanceof ConfigError) {
    console.error(`Fatal ${source}: ${error.message}`)
  } else if (error instanceof GitHubError) {
    console.error(`Fatal ${source}: GitHub API returned HTTP ${error.status}. Check BLOG_PAT permissions and private repository settings.`)
  } else {
    console.error(`Fatal ${source} (${error instanceof Error ? error.name : 'unknown error'}).`)
  }
  try {
    client?.destroy()
    store?.close()
  } catch {
    // Preserve the original fatal exit.
  }
  process.exit(1)
}

async function start(): Promise<void> {
  // Register the fatal handlers before anything that can fail. A rejection
  // during startup must take the same path as one during steady state.
  process.on('unhandledRejection', (reason) => {
    void fatal(reason, 'promise rejection')
  })
  process.on('uncaughtException', (error) => {
    void fatal(error, 'exception')
  })

  const config = loadConfig()
  store = await StateStore.open(config.paths.databasePath)

  const backoff = Math.min(2 ** crashCount(), 300)
  if (backoff > 0) {
    console.log(`Applying restart backoff (${backoff}s).`)
    await delay(backoff * 1000)
  }

  client = new Client({ intents: [GatewayIntentBits.Guilds] })
  const committer = {
    name: config.site.authorName,
    email: config.site.authorEmail,
  }
  const github = new GitHubService(config.repositories.token, committer)
  const queues = new QueueService(config, github)
  const schedule = new ScheduleService(config, github, store)
  const posts = new PostService(config, github, queues, store)
  await Promise.all([
    schedule.get(),
    posts.verifyConfiguration(),
  ])
  if (process.env.REGISTER_COMMANDS_ON_START === 'true') {
    // A registration failure must not stop the bot. The commands are already
    // registered from a previous start, and a Discord hiccup at boot is not a
    // reason to take the service down.
    try {
      await registerCommands(config)
    } catch (error) {
      const name = error instanceof Error ? error.name : 'unknown error'
      console.error(`Command registration failed (${name}); continuing with the previously registered commands.`)
    }
  }
  const notifyPrivateChannel = async (message: string) => {
    const channel = await client!.channels.fetch(config.discord.secretaryChannelId)
    if (!channel?.isTextBased() || !('send' in channel)) {
      throw new Error('Configured notification channel is unavailable.')
    }
    await channel.send({ content: message, allowedMentions: { parse: [] } })
  }

  const lowBuffer = new LowBufferMonitor({
    config,
    queues,
    store,
    notify: notifyPrivateChannel,
  })
  const announcements = config.bluesky
    ? new AnnouncementJob({
      feed: new FeedService(config),
      bluesky: new BlueskyService(config.bluesky),
      store,
      notify: notifyPrivateChannel,
    })
    : undefined

  client.on('interactionCreate', async (interaction) => {
    await guardInteraction(interaction, () =>
      handleInteraction(interaction, {
        config,
        queues,
        posts,
        schedule,
        github,
        store: store!,
        announcements,
      }),
    )
  })
  client.on('error', (error) => {
    console.error(`Discord client error (${error.name}).`)
  })

  await client.login(config.discord.token)
  store.set('started_at', String(Date.now()))
  console.log('Discord client connected.')

  const resetTimer = setTimeout(() => {
    try {
      store?.set('crash_count', '0')
    } catch {
      console.error('Could not reset persisted crash counter.')
    }
  }, 10 * 60 * 1000)
  resetTimer.unref()

  let checkingBuffer = false
  const checkBuffer = async () => {
    if (checkingBuffer) return
    checkingBuffer = true
    try {
      await lowBuffer.check()
    } catch (error) {
      console.error(`Low-buffer monitor failed (${error instanceof Error ? error.name : 'unknown error'}).`)
    } finally {
      checkingBuffer = false
    }
  }
  void checkBuffer()
  const bufferTimer = setInterval(() => void checkBuffer(), 15 * 60 * 1000)
  bufferTimer.unref()

  const dispatcher = new SlotDispatcher({ config, github, schedule, store })
  let checkingSlots = false
  const checkSlots = async () => {
    if (checkingSlots) return
    checkingSlots = true
    try {
      await dispatcher.check()
    } catch (error) {
      console.error(`Slot dispatcher failed (${error instanceof Error ? error.name : 'unknown error'}).`)
    } finally {
      checkingSlots = false
    }
  }
  void checkSlots()
  const slotTimer = setInterval(() => void checkSlots(), 30 * 1000)
  slotTimer.unref()

  if (announcements) {
    let pollingFeed = false
    const pollFeed = async () => {
      if (pollingFeed) return
      pollingFeed = true
      try {
        const result = await announcements.poll()
        if (result.announced > 0) {
          console.log(`Announced ${result.announced} new feed item(s).`)
        }
      } catch (error) {
        const suffix = error instanceof BlueskyError
          ? [error.code, error.detail].filter(Boolean).join(', ')
          : ''
        const annotated = suffix ? `, ${suffix}` : ''
        const detail = error instanceof BlueskyError
          ? `BlueskyError HTTP ${error.status}${annotated}`
          : error instanceof Error ? error.name : 'unknown error'
        const debug = error instanceof BlueskyError && error.debugMessage
          ? `; message: ${error.debugMessage}`
          : ''
        console.error(`Announcement poll failed (${detail}${debug}).`)
      } finally {
        pollingFeed = false
      }
    }
    void pollFeed()
    const feedTimer = setInterval(() => void pollFeed(), 5 * 60 * 1000)
    feedTimer.unref()
  }

  process.on('SIGTERM', () => {
    client?.destroy()
    store?.close()
    process.exit(0)
  })
  process.on('SIGINT', () => {
    client?.destroy()
    store?.close()
    process.exit(0)
  })
}

start().catch((error: unknown) => {
  void fatal(error, 'startup')
})
