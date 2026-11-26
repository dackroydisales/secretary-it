import type { Interaction } from 'discord.js'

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
      const response = {
        content: 'The request could not be completed. Your content was not intentionally discarded; check the private state before retrying.',
        flags: 64,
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
