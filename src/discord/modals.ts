import {
  ActionRowBuilder,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
} from 'discord.js'
import type { Config } from '../config.ts'
import type { ChatInputCommandInteraction } from 'discord.js'
import { createPostId } from '../post-id.ts'

function textInput(input: {
  id: string
  label: string
  style: TextInputStyle
  required: boolean
  maxLength: number
  placeholder?: string
}): ActionRowBuilder<TextInputBuilder> {
  const component = new TextInputBuilder()
    .setCustomId(input.id)
    .setLabel(input.label)
    .setStyle(input.style)
    .setRequired(input.required)
    .setMaxLength(input.maxLength)
  if (input.placeholder) component.setPlaceholder(input.placeholder)
  return new ActionRowBuilder<TextInputBuilder>().addComponents(component)
}

export function buildComposeModal(
  config: Config,
  interaction: ChatInputCommandInteraction,
  queue: string,
  evergreen: boolean,
): ModalBuilder {
  const id = createPostId()
  const modal = new ModalBuilder()
    .setCustomId(`compose:${queue}:${interaction.user.id}:${id}:${evergreen ? '1' : '0'}`)
    .setTitle(config.queues.titleRequired.has(queue) ? 'Compose essay' : 'Compose post')

  if (config.queues.titleRequired.has(queue)) {
    modal.addComponents(textInput({
      id: 'title',
      label: 'Author-written title',
      style: TextInputStyle.Short,
      required: true,
      maxLength: 160,
    }))
  }

  modal.addComponents(
    textInput({
      id: 'body',
      label: 'Body',
      style: TextInputStyle.Paragraph,
      required: true,
      maxLength: 4000,
      placeholder: 'Write your text. It will not be summarized or rewritten.',
    }),
    textInput({
      id: 'description',
      label: 'Optional author-written description',
      style: TextInputStyle.Paragraph,
      required: false,
      maxLength: 300,
    }),
    textInput({
      id: 'tags',
      label: 'Optional comma-separated tags',
      style: TextInputStyle.Short,
      required: false,
      maxLength: 300,
      placeholder: 'for example: notes, personal',
    }),
  )
  return modal
}
