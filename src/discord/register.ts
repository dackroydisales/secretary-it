import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { REST, Routes } from 'discord.js'
import { loadConfig } from '../config.ts'
import { buildCommands } from './commands.ts'

export async function registerCommands(config = loadConfig()): Promise<void> {
  const rest = new REST({ version: '10' }).setToken(config.discord.token)
  await rest.put(
    Routes.applicationGuildCommands(config.discord.clientId, config.discord.guildId),
    { body: buildCommands(config).map((command) => command.toJSON()) },
  )
  console.log('Guild commands registered.')
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await registerCommands()
  } catch (error) {
    console.error(`Command registration failed (${error instanceof Error ? error.name : 'unknown error'}).`)
    process.exitCode = 1
  }
}
