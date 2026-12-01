import {
  ActionRowBuilder,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
} from 'discord.js'
import type { Config } from '../config.ts'
import type { ChatInputCommandInteraction } from 'discord.js'
import { createPostId } from '../post-id.ts'

const TITLE_LIMIT = 160
const BODY_LIMIT = 4000
const TAGS_LIMIT = 300

function clamp(value: string | undefined, limit: number): string | undefined {
  if (value === undefined) return undefined
  return [...value].slice(0, limit).join('')
}

function textInput(input: {
  id: string
  label: string
  style: TextInputStyle
  required: boolean
  maxLength: number
  placeholder?: string
  value?: string
}): ActionRowBuilder<TextInputBuilder> {
  const component = new TextInputBuilder()
    .setCustomId(input.id)
    .setLabel(input.label)
    .setStyle(input.style)
    .setRequired(input.required)
    .setMaxLength(input.maxLength)
  if (input.placeholder) component.setPlaceholder(input.placeholder)
  if (input.value !== undefined) component.setValue(input.value)
  return new ActionRowBuilder<TextInputBuilder>().addComponents(component)
}

export type ComposeModalValues = {
  id: string
  userId: string
  queue: string
  evergreen: boolean
  title?: string
  body?: string
  tags?: string[]
  edit?: boolean
}

export function buildPrefilledComposeModal(
  config: Config,
  values: ComposeModalValues,
): ModalBuilder {
  const modal = new ModalBuilder()
    .setCustomId(values.edit
      ? `compose:edit:${values.queue}:${values.userId}:${values.id}:${values.evergreen ? '1' : '0'}`
      : `compose:${values.queue}:${values.userId}:${values.id}:${values.evergreen ? '1' : '0'}`)
    .setTitle(config.queues.titleRequired.has(values.queue) ? 'Compose essay' : 'Compose post')

  if (config.queues.titleRequired.has(values.queue)) {
    modal.addComponents(textInput({
      id: 'title',
      label: 'Author-written title',
      style: TextInputStyle.Short,
      required: true,
      maxLength: TITLE_LIMIT,
      value: clamp(values.title, TITLE_LIMIT),
    }))
  }

  modal.addComponents(
    textInput({
      id: 'body',
      label: 'Body',
      style: TextInputStyle.Paragraph,
      required: true,
      maxLength: BODY_LIMIT,
      placeholder: 'Write your text. It will not be summarized or rewritten.',
      value: clamp(values.body, BODY_LIMIT),
    }),
    textInput({
      id: 'tags',
      label: 'Optional comma-separated tags',
      style: TextInputStyle.Short,
      required: false,
      maxLength: TAGS_LIMIT,
      placeholder: 'for example: notes, personal',
      value: clamp(values.tags?.join(', '), TAGS_LIMIT),
    }),
  )
  return modal
}

export function buildComposeModal(
  config: Config,
  interaction: ChatInputCommandInteraction,
  queue: string,
  evergreen: boolean,
): ModalBuilder {
  return buildPrefilledComposeModal(config, {
    id: createPostId(),
    userId: interaction.user.id,
    queue,
    evergreen,
  })
}
