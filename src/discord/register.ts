import { REST, Routes } from 'discord.js'
import { loadConfig } from '../config.ts'
import { buildCommands } from './commands.ts'

const config = loadConfig()
const rest = new REST({ version: '10' }).setToken(config.discord.token)

try {
  await rest.put(
    Routes.applicationGuildCommands(config.discord.clientId, config.discord.guildId),
    { body: buildCommands(config).map((command) => command.toJSON()) },
  )
  console.log('Guild commands registered.')
} catch (error) {
  console.error(`Command registration failed (${error instanceof Error ? error.name : 'unknown error'}).`)
  process.exitCode = 1
}
