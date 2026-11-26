import { MessageFlags } from 'discord.js'
import type { Interaction, InteractionReplyOptions } from 'discord.js'

export async function guardInteraction(
  interaction: Interaction,
  operation: () => Promise<void>,
): Promise<void> {
  try {
    await operation()
  } catch (error) {
    const name = error instanceof Error ? error.name : 'unknown error'
    console.error(`Interaction handler failed (${name}).`)

    if (!interaction.isRepliable()) return
    try {
      const response: InteractionReplyOptions = {
        content: 'The request could not be completed. Your content was not intentionally discarded; check the private state before retrying.',
        flags: MessageFlags.Ephemeral,
      }
      if (interaction.deferred || interaction.replied) {
        await interaction.followUp(response)
      } else {
        await interaction.reply(response)
      }
    } catch (replyError) {
      const replyName = replyError instanceof Error ? replyError.name : 'unknown error'
      console.error(`Could not report interaction failure (${replyName}).`)
    }
  }
}
