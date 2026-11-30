import { SlashCommandBuilder } from 'discord.js'
import type { Config } from '../config.ts'

export function buildCommands(config: Config) {
  const queues = [
    ...config.queues.names,
    ...config.queues.names.map((name) => `${name}${config.queues.emergencySuffix}`),
  ]

  if (queues.length > 25) {
    throw new Error('Discord supports at most 25 queue choices per command.')
  }

  return [
    new SlashCommandBuilder()
      .setName('status')
      .setDescription('Show service and queue health.'),
    new SlashCommandBuilder()
      .setName('help')
      .setDescription('Post the command and Markdown-formatting guide in this channel.'),
    new SlashCommandBuilder()
      .setName('announce')
      .setDescription('Force one Bluesky announcement for an already-published post.')
      .addStringOption((option) =>
        option
          .setName('id')
          .setDescription('Opaque published ID.')
          .setRequired(true)
          .setMinLength(14)
          .setMaxLength(14),
      ),
    new SlashCommandBuilder()
      .setName('queue')
      .setDescription('View queues or add an existing draft.')
      .addSubcommand((command) =>
        command
          .setName('show')
          .setDescription('Show IDs and controls for a queue.')
          .addStringOption((option) =>
            option
              .setName('name')
              .setDescription('Queue to inspect.')
              .setRequired(true)
              .addChoices(...queues.map((name) => ({ name, value: name }))),
          ),
      )
      .addSubcommand((command) =>
        command
          .setName('add')
          .setDescription('Queue or move an existing draft.')
          .addStringOption((option) =>
            option
              .setName('name')
              .setDescription('Destination queue.')
              .setRequired(true)
              .addChoices(...queues.map((name) => ({ name, value: name }))),
          )
          .addStringOption((option) =>
            option
              .setName('id')
              .setDescription('Existing opaque draft ID.')
              .setRequired(true)
              .setMinLength(14)
              .setMaxLength(14),
          ),
      )
      .addSubcommand((command) =>
        command
          .setName('swap')
          .setDescription('Swap two entries within one queue.')
          .addStringOption((option) =>
            option
              .setName('name')
              .setDescription('Queue to reorder.')
              .setRequired(true)
              .addChoices(...queues.map((name) => ({ name, value: name }))),
          )
          .addStringOption((option) =>
            option
              .setName('first')
              .setDescription('ID to move earlier.')
              .setRequired(true)
              .setMinLength(14)
              .setMaxLength(14),
          )
          .addStringOption((option) =>
            option
              .setName('second')
              .setDescription('ID to move later.')
              .setRequired(true)
              .setMinLength(14)
              .setMaxLength(14),
          ),
      ),
    new SlashCommandBuilder()
      .setName('retract')
      .setDescription('Request workflow retraction of a published ID.')
      .addStringOption((option) =>
        option
          .setName('id')
          .setDescription('Opaque published ID.')
          .setRequired(true)
          .setMinLength(14)
          .setMaxLength(14),
      )
      .addBooleanOption((option) =>
        option
          .setName('requeue')
          .setDescription('Put the restored draft at its regular queue head.')
          .setRequired(false),
      ),
    new SlashCommandBuilder()
      .setName('post')
      .setDescription('Compose a private ready draft.')
      .addStringOption((option) =>
        option
          .setName('queue')
          .setDescription('Choose the destination queue.')
          .setRequired(true)
          .addChoices(...config.queues.names.map((name) => ({ name, value: name }))),
      )
      .addBooleanOption((option) =>
        option
          .setName('evergreen')
          .setDescription('Mark this draft as eligible for an emergency shelf.')
          .setRequired(false),
      ),
    new SlashCommandBuilder()
      .setName('essay')
      .setDescription('Submit a Markdown attachment as a private draft.')
      .addStringOption((option) =>
        option
          .setName('queue')
          .setDescription('Choose the destination queue.')
          .setRequired(true)
          .addChoices(...config.queues.names.map((name) => ({ name, value: name }))),
      )
      .addAttachmentOption((option) =>
        option
          .setName('file')
          .setDescription('Author-written Markdown file.')
          .setRequired(true),
      ),
  ]
}
