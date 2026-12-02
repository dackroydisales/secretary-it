import { createHash } from 'node:crypto'
import {
  ActionRowBuilder,
  AttachmentBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
  StringSelectMenuBuilder,
} from 'discord.js'
import type {
  ButtonInteraction,
  ChatInputCommandInteraction,
  Interaction,
  ModalSubmitInteraction,
  StringSelectMenuInteraction,
} from 'discord.js'
import type { Config } from '../config.ts'
import { isAuthorized } from '../config.ts'
import type { StateStore } from '../db/store.ts'
import type { AnnouncementJob } from '../jobs/announce.ts'
import { createPostId, PostIdSchema } from '../post-id.ts'
import type { QueueService } from '../services/queues.ts'
import type { QueuePreview } from '../services/queues.ts'
import type { PostService } from '../services/posts.ts'
import type { ScheduleService } from '../services/schedule.ts'
import type { GitHubService } from '../services/github.ts'
import { BlueskyError } from '../services/bluesky.ts'
import {
  DraftQueueError,
  DraftValidationError,
  makeReadyDraft,
  parseTagList,
  parseAndSanitizeAttachment,
  serializeDraft,
} from '../services/posts.ts'
import { normalizeDiscordMarkdown } from '../markdown.ts'
import { buildComposeModal, buildPrefilledComposeModal } from './modals.ts'

function channelAllowed(config: Config, interaction: { channelId: string | null }): boolean {
  return interaction.channelId === config.discord.secretaryChannelId
    || interaction.channelId === config.discord.contentChannelId
}

const QUEUE_PREVIEW_COUNT = 12
const QUEUE_PREVIEW_CHARS = 60
const DISCORD_POST_CHUNK_GRAPHEMES = 1800

function bodyPreview(body: string, limit = QUEUE_PREVIEW_CHARS): string {
  const compact = body.trim().replace(/\s+/g, ' ')
  if (!compact) return '(empty body)'
  return compact.length > limit ? `${compact.slice(0, limit)}…` : compact
}

function queueSummary(
  name: string,
  ids: string[],
  previews: Array<{ id: string; status: string; title?: string; body: string }> = [],
): string {
  const previewById = new Map(previews.map((preview) => [preview.id, preview]))
  const shown = ids.slice(0, QUEUE_PREVIEW_COUNT)
  const lines = shown.map((id, index) => {
    const preview = previewById.get(id)
    const title = preview?.title ? ` — ${bodyPreview(preview.title)}` : ''
    const body = preview?.status === 'ready' || preview?.status === 'published'
      ? `\n   Preview: ${bodyPreview(preview.body)}`
      : `\n   Source unavailable (${preview?.status ?? 'not loaded'}).`
    return `${index + 1}. \`${id}\`${title}${body}`
  })
  if (ids.length > shown.length) {
    lines.push(`Select an ID to read the full post; ${ids.length - shown.length} more item(s) not shown above.`)
  }
  return [`**${name}** — ${ids.length} item(s)`, ...lines].join('\n')
}

function postMessageChunks(value: string): string[] {
  const graphemes = [...new Intl.Segmenter('en', { granularity: 'grapheme' }).segment(value)]
    .map((part) => part.segment)
  const chunks: string[] = []
  for (let index = 0; index < graphemes.length; index += DISCORD_POST_CHUNK_GRAPHEMES) {
    chunks.push(graphemes.slice(index, index + DISCORD_POST_CHUNK_GRAPHEMES).join(''))
  }
  return chunks.length > 0 ? chunks : ['(empty post)']
}

async function queuePreviewList(
  queues: QueueService,
  ids: string[],
  selectedId?: string,
): Promise<QueuePreview[]> {
  const previewIds = ids.slice(0, QUEUE_PREVIEW_COUNT)
  if (selectedId && !previewIds.includes(selectedId)) previewIds.push(selectedId)
  return Promise.all(previewIds.map(async (id) => {
    try {
      return await queues.preview(id)
    } catch {
      return { id, status: 'invalid', body: '' }
    }
  }))
}

function queueConfigVersion(names: string[]): string {
  return createHash('sha256').update(names.join('\0')).digest('hex').slice(0, 8)
}

function helpText(config: Config): string {
  const titlePolicies = [
    ...[...config.queues.titleForbidden].map((queue) => `• \`${queue}\`: no title`),
    ...[...config.queues.titleRequired].map((queue) => `• \`${queue}\`: author-written title required`),
  ]
  return [
    '**Commands**',
    '`/post queue:<name>` opens a compose form. Review the Markdown preview, then choose Save privately or Go back to edit.',
    '`/essay queue:<name> file:<.md>` accepts a Markdown file. It sets status to ready, removes pubDate, and rejects published status.',
    '`/queue show name:<name>` shows the first 12 queued IDs with authored title/body previews; select an ID to read the full post. `/status` shows pause state and regular/reserve counts.',
    '`/queue add name:<name> id:<id>` queues or moves an existing draft. Emergency queues accept only evergreen drafts with a matching queue hint.',
    '`/queue swap name:<name> first:<id> second:<id>` swaps two entries inside one queue.',
    '`/retract id:<id> requeue:<true|false>` requests a private workflow retraction after confirmation.',
    '`/announce id:<id>` retries a Bluesky announcement for one already-published post; it does not back-post the feed.',
    'Use `/post evergreen:true` or `evergreen: true` in an essay attachment to mark a draft for an emergency shelf.',
    'Low-buffer warnings use configured thresholds for regular queues; reserve stock is reported separately and never suppresses the warning.',
    'When configured, Bluesky receives one post per new feed item: untitled weekday items use as much authored body text as fits plus a link; titled Saturday items use the headline plus a link.',
    '',
    '**Markdown formatting**',
    '`**bold**`, `*italic*`, `` `inline code` ``, triple-backtick code fences, `> quote`, `- list`, and `[label](https://example.com)` work.',
    'Single newlines are preserved as line breaks.',
    '`__underline__` becomes `<u>underline</u>`. `||spoiler||` loses its markers and becomes visible text.',
    '`-# small text` loses the prefix. `>>> quote` becomes a multiline blockquote.',
    'These Discord-only conversions apply to `/post`; `/essay` attachments are treated as Markdown and are not rewritten.',
    '',
    '**Titles, descriptions, and tags**',
    ...titlePolicies,
    'Tags on `/post` are optional and comma-separated (up to 10). `/essay` attachments can include an author-written description and tags.',
    'The bot never writes or generates post prose, titles, or descriptions.',
  ].join('\n')
}

function queueComponents(input: {
  config: Config
  interactionUser: string
  queueNames: string[]
  queueName: string
  ids: string[]
  selectedId?: string
}) {
  const { config, interactionUser, queueNames, queueName, ids, selectedId } = input
  const queueIndex = queueNames.indexOf(queueName)
  const configVersion = queueConfigVersion(queueNames)
  if (queueIndex < 0 || ids.length === 0) return []

  const selector = new StringSelectMenuBuilder()
    .setCustomId(`qsel:${interactionUser}:${queueName}:${configVersion}`)
    .setPlaceholder('Select an ID for queue actions')
    .setMinValues(1)
    .setMaxValues(1)
    .addOptions(ids.slice(0, 25).map((id, index) => ({
      label: id,
      value: id,
      description: `Position ${index + 1}`,
      default: id === selectedId,
    })))

  return [
    new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(selector),
  ]
}

function queueActionButtons(input: {
  config: Config
  interactionUser: string
  queueNames: string[]
  queueName: string
  id: string
}) {
  const { config, interactionUser, queueNames, queueName, id } = input
  const queueIndex = queueNames.indexOf(queueName)
  const configVersion = queueConfigVersion(queueNames)
  const editUrl = new URL(
    `https://github.com/${encodeURIComponent(config.repositories.drafts.owner)}/${encodeURIComponent(config.repositories.drafts.name)}/edit/${config.repositories.draftsBranch.split('/').map(encodeURIComponent).join('/')}/${config.paths.draftsDir.replace(/^\/+|\/+$/g, '').split('/').map(encodeURIComponent).join('/')}/${encodeURIComponent(id)}.md`,
  )

  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setURL(editUrl.toString())
      .setLabel('Edit in GitHub')
      .setStyle(ButtonStyle.Link),
    new ButtonBuilder()
      .setCustomId(`qact:remove:${interactionUser}:${queueIndex}:${configVersion}:${id}`)
      .setLabel('Remove')
      .setStyle(ButtonStyle.Danger),
  )
}

function elapsedSinceBoot(value: string | undefined): string {
  if (!value) return 'starting'
  const start = Number(value)
  if (!Number.isFinite(start)) return 'unknown'
  const seconds = Math.max(0, Math.floor((Date.now() - start) / 1000))
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`
}

type HandlerDependencies = {
  config: Config
  queues: QueueService
  posts: PostService
  schedule: ScheduleService
  github: GitHubService
  store: StateStore
  announcements?: AnnouncementJob
}

function draftTags(tagsJson: string): string[] {
  try {
    const tags: unknown = JSON.parse(tagsJson)
    return Array.isArray(tags) && tags.every((tag) => typeof tag === 'string') ? tags : []
  } catch {
    return []
  }
}

function canEditDraft(draft: {
  title?: string | null
  body: string
  tags_json?: string
  tags?: string[]
}): boolean {
  const tags = draft.tags_json ? draftTags(draft.tags_json) : draft.tags ?? []
  return [...draft.body].length <= 4000
    && [...(draft.title ?? '')].length <= 160
    && [...tags.join(', ')].length <= 300
}

function addComposeButtons(ownerId: string, id: string, editable = true) {
  const buttons = [
    new ButtonBuilder()
      .setCustomId(`compose:save:${ownerId}:${id}`)
      .setLabel('Save privately')
      .setStyle(ButtonStyle.Primary),
  ]
  if (editable) {
    buttons.push(new ButtonBuilder()
      .setCustomId(`compose:edit:${ownerId}:${id}`)
      .setLabel('Go back to edit')
      .setStyle(ButtonStyle.Secondary))
  }
  buttons.push(new ButtonBuilder()
    .setCustomId(`compose:cancel:${ownerId}:${id}`)
    .setLabel('Cancel')
    .setStyle(ButtonStyle.Secondary))
  return new ActionRowBuilder<ButtonBuilder>().addComponents(...buttons)
}

async function handleCommand(
  interaction: ChatInputCommandInteraction,
  dependencies: HandlerDependencies,
): Promise<void> {
  const { config, queues, store, schedule, announcements } = dependencies

  if (!isAuthorized(config, interaction.user.id)) {
    await interaction.reply({
      content: 'You are not authorized to use this bot.',
      flags: MessageFlags.Ephemeral,
    })
    return
  }

  if (!channelAllowed(config, interaction)) {
    await interaction.reply({
      content: 'Use this command in a configured bot channel.',
      flags: MessageFlags.Ephemeral,
    })
    return
  }

  if (interaction.commandName === 'post') {
    const queue = interaction.options.getString('queue', true)
    if (!config.queues.names.includes(queue)) {
      await interaction.reply({
        content: 'That queue is not configured for composing.',
        flags: MessageFlags.Ephemeral,
      })
      return
    }
    await interaction.showModal(buildComposeModal(
      config,
      interaction,
      queue,
      interaction.options.getBoolean('evergreen') ?? false,
    ))
    return
  }

  if (interaction.commandName === 'essay') {
    const queue = interaction.options.getString('queue', true)
    const attachment = interaction.options.getAttachment('file', true)
    if (!config.queues.names.includes(queue)) {
      await interaction.reply({
        content: 'That queue is not configured for composing.',
        flags: MessageFlags.Ephemeral,
      })
      return
    }

    await interaction.deferReply({ flags: MessageFlags.Ephemeral })
    try {
      if (!attachment.name.toLowerCase().endsWith('.md') || attachment.size > 1_000_000) {
        await interaction.editReply('Attach a Markdown file smaller than 1 MB.')
        return
      }
      const url = new URL(attachment.url)
      if (
        url.protocol !== 'https:'
        || !['cdn.discordapp.com', 'media.discordapp.net'].includes(url.hostname)
      ) {
        await interaction.editReply('That attachment URL is not accepted.')
        return
      }
      const response = await fetch(url, { signal: AbortSignal.timeout(15_000) })
      if (!response.ok) {
        await interaction.editReply('The attachment could not be downloaded.')
        return
      }
      const bytes = new Uint8Array(await response.arrayBuffer())
      if (bytes.byteLength > 1_000_000) {
        await interaction.editReply('Attach a Markdown file smaller than 1 MB.')
        return
      }

      let source: string
      try {
        source = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
      } catch {
        await interaction.editReply('The attachment must be valid UTF-8 Markdown.')
        return
      }

      const draft = parseAndSanitizeAttachment(source, queue, config)
      const id = createPostId()
      store.saveDraft({
        id,
        title: draft.data.title,
        body: draft.body,
        queue,
        description: draft.data.description,
        tags: draft.data.tags,
        evergreen: draft.data.evergreen,
        status: 'compose',
      })
      const preview = serializeDraft(draft.data, draft.body)
      await interaction.editReply({
        content: 'Review the sanitized Markdown attachment. `status` is set to ready and `pubDate` is omitted. Nothing has been sent to GitHub yet. Choose **Save privately** to continue, **Go back to edit** to revise the form, or cancel.',
        files: [new AttachmentBuilder(Buffer.from(preview, 'utf8'), { name: `${id}.md` })],
        components: [addComposeButtons(interaction.user.id, id, canEditDraft(draft))],
      })
    } catch (error) {
      const message = error instanceof DraftValidationError
        ? error.message
        : 'The attachment could not be prepared. It was not sent to GitHub.'
      await interaction.editReply(message)
    }
    return
  }

  if (interaction.commandName === 'help') {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral })
    const channel = interaction.channel
    if (!channel?.isTextBased() || !('send' in channel)) {
      await interaction.editReply('This server channel cannot display the usage guide.')
      return
    }
    await channel.send({
      content: helpText(config),
      allowedMentions: { parse: [] },
    })
    await interaction.editReply('Posted the usage guide publicly in this channel.')
    return
  }

  if (interaction.commandName === 'announce') {
    const id = interaction.options.getString('id', true)
    if (!PostIdSchema.safeParse(id).success) {
      await interaction.reply({ content: 'That ID is invalid.', flags: MessageFlags.Ephemeral })
      return
    }
    if (!announcements) {
      await interaction.reply({
        content: 'Bluesky is not configured.',
        flags: MessageFlags.Ephemeral,
      })
      return
    }
    await interaction.deferReply({ flags: MessageFlags.Ephemeral })
    try {
      const result = await announcements.announceOne(id)
      let message: string
      switch (result.status) {
        case 'published':
          message = `Announced \`${id}\` on Bluesky.`
          break
        case 'replaced':
          message = `Replaced the earlier Bluesky announcement for \`${id}\`.`
          break
        case 'already_announced':
          message = `\`${id}\` was already announced on Bluesky.`
          break
        case 'not_found':
          message = 'That ID was not found in the public feed window.'
          break
        case 'invalid_id':
          message = 'That ID is invalid.'
          break
        case 'too_long':
          message = `Could not announce \`${id}\`: authored announcement text is too long.`
          break
        default:
          message = 'The Bluesky announcement could not be completed. Check the private logs before retrying.'
      }
      await interaction.editReply(message)
    } catch (error) {
      const suffix = error instanceof BlueskyError
        ? [error.code, error.detail].filter(Boolean).join(', ')
        : ''
      const annotated = suffix ? `, ${suffix}` : ''
      const detail = error instanceof BlueskyError
        ? `BlueskyError HTTP ${error.status}${annotated}`
        : error instanceof Error ? error.name : 'unknown'
      const debug = error instanceof BlueskyError && error.debugMessage
        ? `; message: ${error.debugMessage}`
        : ''
      console.error(`Announcement command failed (${detail}${debug}).`)
      await interaction.editReply(error instanceof BlueskyError
        ? `Bluesky rejected the announcement (HTTP ${error.status}${annotated}). Check the private Bluesky settings before retrying.`
        : 'The Bluesky announcement could not be completed. Check the private logs before retrying.')
    }
    return
  }

  if (interaction.commandName === 'retract') {
    const id = interaction.options.getString('id', true)
    const requeue = interaction.options.getBoolean('requeue') ?? false
    if (!PostIdSchema.safeParse(id).success) {
      await interaction.reply({ content: 'That ID is invalid.', flags: MessageFlags.Ephemeral })
      return
    }
    const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(`retract:confirm:${interaction.user.id}:${id}:${requeue ? '1' : '0'}`)
        .setLabel('Confirm retract')
        .setStyle(ButtonStyle.Danger),
      new ButtonBuilder()
        .setCustomId(`retract:cancel:${interaction.user.id}:${id}:${requeue ? '1' : '0'}`)
        .setLabel('Cancel')
        .setStyle(ButtonStyle.Secondary),
    )
    await interaction.reply({
      content: `Request private retraction of \`${id}\`? The workflow restores a private draft before removing the public page${requeue ? ' and queues the draft at the regular head' : ''}.`,
      components: [row],
      flags: MessageFlags.Ephemeral,
    })
    return
  }

  if (interaction.commandName === 'queue' && interaction.options.getSubcommand() === 'swap') {
    const name = interaction.options.getString('name', true)
    const first = interaction.options.getString('first', true)
    const second = interaction.options.getString('second', true)
    await interaction.deferReply({ flags: MessageFlags.Ephemeral })
    try {
      await queues.swap(name, first, second)
      store.audit({
        actor: interaction.user.id,
        action: 'queue_swap',
        detail: `${name}:${first}:${second}`,
      })
      const entry = (await queues.list()).find((candidate) => candidate.name === name)
      await interaction.editReply(entry
        ? `Swapped \`${first}\` and \`${second}\` in \`${name}\`.\n\n${queueSummary(entry.name, entry.ids)}`
        : `Swapped \`${first}\` and \`${second}\` in \`${name}\`.`)
    } catch (error) {
      const message = error instanceof Error && error.name === 'QueueOperationError'
        ? error.message
        : 'Could not swap those entries. Check that both IDs are in that queue.'
      await interaction.editReply(message)
    }
    return
  }

  if (interaction.commandName === 'queue' && interaction.options.getSubcommand() === 'add') {
    const name = interaction.options.getString('name', true)
    const id = interaction.options.getString('id', true)
    await interaction.deferReply({ flags: MessageFlags.Ephemeral })
    try {
      await queues.add(name, id)
      store.audit({ actor: interaction.user.id, action: 'queue_add', detail: `${name}:${id}` })
      await interaction.editReply(`Added \`${id}\` to \`${name}\`.`)
    } catch (error) {
      const message = error instanceof Error && error.name === 'QueueOperationError'
        ? error.message
        : 'Could not add that draft. Check that it is ready, correctly assigned, and eligible for this queue.'
      await interaction.editReply(message)
    }
    return
  }

  if (interaction.commandName !== 'status' && interaction.commandName !== 'queue') {
    await interaction.reply({
      content: 'That command is not available yet.',
      flags: MessageFlags.Ephemeral,
    })
    return
  }

  await interaction.deferReply({
    flags: interaction.commandName === 'queue'
      ? MessageFlags.Ephemeral | MessageFlags.SuppressEmbeds
      : MessageFlags.Ephemeral,
  })
  try {
    if (interaction.commandName === 'queue') {
      if (interaction.options.getSubcommand() !== 'show') {
        await interaction.editReply('Use `/queue show` to view a queue.')
        return
      }
      const name = interaction.options.getString('name', true)
      const entries = await queues.list()
      const entry = entries.find((candidate) => candidate.name === name)
      if (!entry) {
        await interaction.editReply('That queue is not configured.')
        return
      }
      const previews = await queuePreviewList(queues, entry.ids)
      await interaction.editReply({
        content: queueSummary(entry.name, entry.ids, previews),
        components: queueComponents({
          config,
          interactionUser: interaction.user.id,
          queueNames: queues.listNames(),
          queueName: entry.name,
          ids: entry.ids,
        }),
        flags: MessageFlags.SuppressEmbeds,
        allowedMentions: { parse: [] },
      })
      return
    }

    const [entries, scheduleState] = await Promise.all([
      queues.list(),
      schedule.get(),
    ])
    const queueLines = entries.map((entry) => entry.emergency
      ? `${entry.name}: ${entry.ids.length} reserve`
      : `${entry.name}: ${entry.ids.length} regular (low warning at ${config.queues.lowBufferThresholds[entry.name]})`)
    const tokenStatus = (expiresAt: Date | undefined) => expiresAt
      ? (expiresAt.getTime() <= Date.now()
        ? `expired ${expiresAt.toISOString().slice(0, 10)}`
        : `expires ${expiresAt.toISOString().slice(0, 10)}`)
      : 'not configured'
    await interaction.editReply([
      `Service: online`,
      `Uptime: ${elapsedSinceBoot(store.get('started_at'))}`,
      `Publishing schedule: ${scheduleState.paused ? 'paused' : 'active'}`,
      `Repository token: ${tokenStatus(config.repositories.tokenExpiresAt)}`,
      `Commit identity: ${config.site.authorName} (${config.site.authorEmail.includes('users.noreply.github.com') ? 'noreply address' : 'WARNING: not a noreply address'})`,
      `Bluesky: ${config.bluesky ? (store.get('bluesky_last_success') ?? 'configured; awaiting first announcement') : 'disabled'}`,
      ...queueLines,
    ].join('\n'))
  } catch (error) {
    const kind = error instanceof Error ? error.name : 'unknown'
    console.error(`Command failed (${interaction.commandName}; ${kind}).`)
    await interaction.editReply('Could not read service state. Please try again.')
  }
}

async function handleQueueSelect(
  interaction: StringSelectMenuInteraction,
  dependencies: HandlerDependencies,
): Promise<void> {
  const { config, queues } = dependencies
  const match = /^qsel:(\d{17,20}):([a-z][a-z0-9_-]{0,55}):([a-f0-9]{8})$/.exec(interaction.customId)
  if (!match || match[1] !== interaction.user.id || !isAuthorized(config, interaction.user.id)) {
    await interaction.reply({
      content: 'This queue action is not available to this account.',
      flags: MessageFlags.Ephemeral,
    })
    return
  }
  if (!channelAllowed(config, interaction)) {
    await interaction.reply({
      content: 'Use this action in a configured bot channel.',
      flags: MessageFlags.Ephemeral,
    })
    return
  }

  const queueNames = queues.listNames()
  if (match[3] !== queueConfigVersion(queueNames)) {
    await interaction.reply({
      content: 'Queue configuration changed. Run `/queue` again.',
      flags: MessageFlags.Ephemeral,
    })
    return
  }
  const queueName = queueNames.includes(match[2]) ? match[2] : undefined
  if (!queueName) {
    await interaction.reply({
      content: 'That queue is no longer configured.',
      flags: MessageFlags.Ephemeral,
    })
    return
  }
  const id = interaction.values[0]
  await interaction.deferUpdate()
  try {
    const entry = (await queues.list()).find((candidate) => candidate.name === queueName)
    if (!entry || !entry.ids.includes(id)) {
      await interaction.editReply({
        content: 'That queue entry changed. Run `/queue` again.',
        components: [],
        flags: MessageFlags.SuppressEmbeds,
      })
      return
    }
    const previews = await queuePreviewList(queues, entry.ids, id)
    const selectedPreview = previews.find((preview) => preview.id === id)
    const selectedDetail = entry.ids.indexOf(id) >= QUEUE_PREVIEW_COUNT
      ? selectedPreview?.status === 'ready' || selectedPreview?.status === 'published'
        ? `\n\nSelected preview${selectedPreview.title ? ` — ${selectedPreview.title}` : ''}: ${bodyPreview(selectedPreview.body)}`
        : '\n\nSelected source is unavailable.'
      : ''
    await interaction.editReply({
      content: `${queueSummary(entry.name, entry.ids, previews)}\n\nSelected: \`${id}\`${selectedDetail}`,
      components: [
        queueComponents({
          config,
          interactionUser: interaction.user.id,
          queueNames,
        queueName,
        ids: entry.ids,
        selectedId: id,
      })[0],
        queueActionButtons({
          config,
          interactionUser: interaction.user.id,
          queueNames,
          queueName,
          id,
        }),
      ],
      flags: MessageFlags.SuppressEmbeds,
      allowedMentions: { parse: [] },
    })
    if (selectedPreview?.status === 'ready' || selectedPreview?.status === 'published') {
      const fullPost = [
        ...(selectedPreview.title ? [`# ${selectedPreview.title}`] : []),
        selectedPreview.body.trim() || '(empty body)',
      ].join('\n\n')
      const chunks = postMessageChunks(fullPost)
      for (const [index, chunk] of chunks.entries()) {
        const part = chunks.length > 1 ? ` (${index + 1}/${chunks.length})` : ''
        await interaction.followUp({
          content: `**Full post${part}**\n${chunk}`,
          flags: MessageFlags.Ephemeral | MessageFlags.SuppressEmbeds,
          allowedMentions: { parse: [] },
        })
      }
    }
  } catch {
    await interaction.editReply({
      content: 'Could not read that queue. Please try again.',
      components: [],
      flags: MessageFlags.SuppressEmbeds,
    })
  }
}

async function handleQueueButton(
  interaction: ButtonInteraction,
  dependencies: HandlerDependencies,
): Promise<void> {
  const { config, queues } = dependencies
  const match = /^qact:remove:(\d{17,20}):(\d{1,2}):([a-f0-9]{8}):(p-[a-f0-9]{12})$/
    .exec(interaction.customId)
  if (!match || match[1] !== interaction.user.id || !isAuthorized(config, interaction.user.id)) {
    await interaction.reply({
      content: 'This queue action is not available to this account.',
      flags: MessageFlags.Ephemeral,
    })
    return
  }
  if (!channelAllowed(config, interaction)) {
    await interaction.reply({
      content: 'Use this action in a configured bot channel.',
      flags: MessageFlags.Ephemeral,
    })
    return
  }

  const queueNames = queues.listNames()
  if (match[3] !== queueConfigVersion(queueNames)) {
    await interaction.reply({
      content: 'Queue configuration changed. Run `/queue` again.',
      flags: MessageFlags.Ephemeral,
    })
    return
  }
  const queueName = queueNames[Number(match[2])]
  const id = match[4]
  if (!queueName) {
    await interaction.reply({
      content: 'That queue is no longer configured.',
      flags: MessageFlags.Ephemeral,
    })
    return
  }

  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`qconfirm:remove:${interaction.user.id}:${match[2]}:${match[3]}:${id}`)
      .setLabel('Confirm removal')
      .setStyle(ButtonStyle.Danger),
    new ButtonBuilder()
      .setCustomId(`qconfirm:cancel:${interaction.user.id}:${match[2]}:${match[3]}:${id}`)
      .setLabel('Cancel')
      .setStyle(ButtonStyle.Secondary),
  )
  await interaction.reply({
    content: `Return \`${id}\` to draft status and remove it from the queue?`,
    components: [row],
    flags: MessageFlags.Ephemeral,
  })
}

async function handleQueueConfirmation(
  interaction: ButtonInteraction,
  dependencies: HandlerDependencies,
): Promise<void> {
  const { config, queues, store } = dependencies
  const match = /^qconfirm:(remove|cancel):(\d{17,20}):(\d{1,2}):([a-f0-9]{8}):(p-[a-f0-9]{12})$/
    .exec(interaction.customId)
  if (!match || match[2] !== interaction.user.id || !isAuthorized(config, interaction.user.id)) {
    await interaction.reply({
      content: 'This queue action is not available to this account.',
      flags: MessageFlags.Ephemeral,
    })
    return
  }
  if (!channelAllowed(config, interaction)) {
    await interaction.reply({
      content: 'Use this action in a configured bot channel.',
      flags: MessageFlags.Ephemeral,
    })
    return
  }

  await interaction.deferUpdate()
  const action = match[1]
  const queueNames = queues.listNames()
  if (match[4] !== queueConfigVersion(queueNames)) {
    await interaction.editReply({
      content: 'Queue configuration changed. Run `/queue` again.',
      components: [],
    })
    return
  }
  const queueName = queueNames[Number(match[3])]
  const id = match[5]
  if (action === 'cancel') {
    await interaction.editReply({ content: 'Removal canceled.', components: [] })
    return
  }
  if (!queueName) {
    await interaction.editReply({ content: 'That queue is no longer configured.', components: [] })
    return
  }

  try {
    await queues.remove(queueName, id)
    store.audit({ actor: interaction.user.id, action: 'queue_remove', detail: `${queueName}:${id}` })
    await interaction.editReply({
      content: `Returned \`${id}\` to draft status and removed it from the queue.`,
      components: [],
    })
  } catch {
    await interaction.editReply({
      content: 'Removal did not complete. The entry may remain in its queue; retry after checking `/queue`.',
      components: [],
    })
  }
}

async function handleComposeSubmit(
  interaction: ModalSubmitInteraction,
  dependencies: HandlerDependencies,
): Promise<void> {
  const { config, store } = dependencies
  const original = /^compose:([a-z][a-z0-9_-]{0,31}):(\d{17,20}):(p-[a-f0-9]{12}):([01])$/
    .exec(interaction.customId)
  const edit = /^compose:edit:([a-z][a-z0-9_-]{0,31}):(\d{17,20}):(p-[a-f0-9]{12}):([01])$/
    .exec(interaction.customId)
  const match = original ?? edit
  if (!match || match[2] !== interaction.user.id || !isAuthorized(config, interaction.user.id)) {
    await interaction.reply({
      content: 'This compose form is not available to this account.',
      flags: MessageFlags.Ephemeral,
    })
    return
  }
  if (!channelAllowed(config, interaction)) {
    await interaction.reply({
      content: 'Use this form in a configured bot channel.',
      flags: MessageFlags.Ephemeral,
    })
    return
  }

  const queue = match[1]
  if (!config.queues.names.includes(queue)) {
    await interaction.reply({
      content: 'That queue is no longer configured.',
      flags: MessageFlags.Ephemeral,
    })
    return
  }

  let description: string | undefined
  if (edit) {
    const saved = store.getDraft(match[3])
    if (!saved || saved.queue !== queue || !['compose', 'retry'].includes(saved.status)) {
      await interaction.reply({
        content: 'The local compose record is no longer available. Reopen /post to start again.',
        flags: MessageFlags.Ephemeral,
      })
      return
    }
    description = saved.description ?? undefined
  }

  let draft
  try {
    const normalized = normalizeDiscordMarkdown(interaction.fields.getTextInputValue('body'))
    draft = makeReadyDraft({
      queue,
      ...(config.queues.titleRequired.has(queue)
        ? { title: interaction.fields.getTextInputValue('title') }
        : {}),
      ...(description ? { description } : {}),
      tags: parseTagList(interaction.fields.getTextInputValue('tags')),
      evergreen: match[4] === '1',
      body: normalized.markdown,
    }, config)
    store.saveDraft({
      id: match[3],
      title: draft.data.title,
      body: draft.body,
      queue,
      description: draft.data.description,
      tags: draft.data.tags,
      evergreen: draft.data.evergreen,
      status: 'compose',
    })

    const preview = serializeDraft(draft.data, draft.body)
    const notices = normalized.notices.length
      ? `\n\n**Formatting notes**\n${normalized.notices.map((notice) => `• ${notice}`).join('\n')}`
      : ''
    await interaction.reply({
      content: `Review the canonical Markdown attachment. Nothing has been sent to GitHub yet. Choose **Save privately** to continue, **Go back to edit** to revise the form, or cancel.${notices}`,
      files: [new AttachmentBuilder(Buffer.from(preview, 'utf8'), { name: `${match[3]}.md` })],
      components: [addComposeButtons(interaction.user.id, match[3], canEditDraft({
        title: draft.data.title,
        body: draft.body,
        tags_json: JSON.stringify(draft.data.tags),
      }))],
      flags: MessageFlags.Ephemeral,
    })
  } catch (error) {
    const message = error instanceof DraftValidationError
      ? error.message
      : 'The compose form could not be prepared. Your text was not sent to GitHub.'
    await interaction.reply({ content: message, flags: MessageFlags.Ephemeral })
  }
}

async function handleComposeButton(
  interaction: ButtonInteraction,
  dependencies: HandlerDependencies,
): Promise<void> {
  const { config, posts, store } = dependencies
  const match = /^compose:(save|cancel|edit):(\d{17,20}):(p-[a-f0-9]{12})$/
    .exec(interaction.customId)
  if (!match || match[2] !== interaction.user.id || !isAuthorized(config, interaction.user.id)) {
    await interaction.reply({
      content: 'This compose action is not available to this account.',
      flags: MessageFlags.Ephemeral,
    })
    return
  }
  if (
    interaction.channelId !== config.discord.secretaryChannelId
    && interaction.channelId !== config.discord.contentChannelId
  ) {
    await interaction.reply({
      content: 'This action must be used in a configured bot channel.',
      flags: MessageFlags.Ephemeral,
    })
    return
  }

  const [, action, , id] = match
  if (action === 'edit') {
    const saved = store.getDraft(id)
    if (!saved || !saved.queue || !['compose', 'retry'].includes(saved.status)) {
      await interaction.reply({
        content: 'The local compose record is no longer available. Reopen /post to start again.',
        flags: MessageFlags.Ephemeral,
      })
      return
    }
    await interaction.showModal(buildPrefilledComposeModal(config, {
      id,
      userId: interaction.user.id,
      queue: saved.queue,
      evergreen: Boolean(saved.evergreen),
      ...(saved.title ? { title: saved.title } : {}),
      body: saved.body,
      tags: draftTags(saved.tags_json),
      edit: true,
    }))
    return
  }

  if (action === 'cancel') {
    await interaction.deferUpdate()
    store.deleteDraft(id)
    await interaction.editReply({
      content: 'Compose canceled; the local recovery copy was removed.',
      components: [],
      attachments: [],
    })
    return
  }

  const saved = store.getDraft(id)
  if (!saved || !saved.queue || !['compose', 'retry'].includes(saved.status)) {
    await interaction.reply({
      content: 'The local compose record is no longer available. Reopen the form to retry.',
      flags: MessageFlags.Ephemeral,
    })
    return
  }

  await interaction.deferUpdate()
  try {
    const result = await posts.create({
      queue: saved.queue,
      title: saved.title ?? undefined,
      description: saved.description ?? undefined,
      body: saved.body,
      tags: JSON.parse(saved.tags_json) as string[],
      evergreen: Boolean(saved.evergreen),
    }, id)
    store.deleteDraft(id)
    await interaction.editReply({
      content: `Saved privately and queued as \`${result.id}\`.`,
      components: [],
    })
  } catch (error) {
    if (error instanceof DraftQueueError) {
      await interaction.editReply({
        content: `The draft is saved privately as \`${error.id}\`, but queueing needs a retry. Your local recovery copy is retained; press **Save privately** again.`,
        components: [addComposeButtons(interaction.user.id, id, canEditDraft(saved))],
      })
      return
    }

    const kind = error instanceof Error ? error.name : 'unknown'
    console.error(`Private draft save failed (${kind}).`)
    await interaction.editReply({
      content: 'Private save failed. Your local recovery copy is retained; press **Save privately** to retry.',
      components: [addComposeButtons(interaction.user.id, id, canEditDraft(saved))],
    })
  }
}

async function handleRetractButton(
  interaction: ButtonInteraction,
  dependencies: HandlerDependencies,
): Promise<void> {
  const { config, github, store } = dependencies
  const match = /^retract:(confirm|cancel):(\d{17,20}):(p-[a-f0-9]{12}):([01])$/
    .exec(interaction.customId)
  if (!match || match[2] !== interaction.user.id || !isAuthorized(config, interaction.user.id)) {
    await interaction.reply({
      content: 'This retraction action is not available to this account.',
      flags: MessageFlags.Ephemeral,
    })
    return
  }
  if (!channelAllowed(config, interaction)) {
    await interaction.reply({
      content: 'Use this action in a configured bot channel.',
      flags: MessageFlags.Ephemeral,
    })
    return
  }

  await interaction.deferUpdate()
  if (match[1] === 'cancel') {
    await interaction.editReply({ content: 'Retraction canceled.', components: [] })
    return
  }

  const id = match[3]
  const requeue = match[4] === '1'
  try {
    await github.dispatchWorkflow({
      repository: config.repositories.control,
      workflow: config.repositories.publishWorkflow,
      branch: config.repositories.controlBranch,
      inputs: { action: 'retract', slug: id, requeue: String(requeue) },
    })
    store.audit({
      actor: interaction.user.id,
      action: 'retract_dispatched',
      detail: `${id}:${requeue}`,
    })
    await interaction.editReply({
      content: `Private retraction workflow requested for \`${id}\`. Check the private Actions run.`,
      components: [],
    })
  } catch (error) {
    const kind = error instanceof Error ? error.name : 'unknown'
    console.error(`Retraction dispatch failed (${kind}).`)
    await interaction.editReply({
      content: 'Retraction was not dispatched. The published post was not changed by this bot.',
      components: [],
    })
  }
}

export async function handleInteraction(
  interaction: Interaction,
  dependencies: HandlerDependencies,
): Promise<void> {
  if (interaction.isChatInputCommand()) {
    await handleCommand(interaction, dependencies)
  } else if (interaction.isModalSubmit() && interaction.customId.startsWith('compose:')) {
    await handleComposeSubmit(interaction, dependencies)
  } else if (interaction.isButton() && interaction.customId.startsWith('compose:')) {
    await handleComposeButton(interaction, dependencies)
  } else if (interaction.isStringSelectMenu() && interaction.customId.startsWith('qsel:')) {
    await handleQueueSelect(interaction, dependencies)
  } else if (interaction.isButton() && interaction.customId.startsWith('qact:')) {
    await handleQueueButton(interaction, dependencies)
  } else if (interaction.isButton() && interaction.customId.startsWith('qconfirm:')) {
    await handleQueueConfirmation(interaction, dependencies)
  } else if (interaction.isButton() && interaction.customId.startsWith('retract:')) {
    await handleRetractButton(interaction, dependencies)
  }
}
