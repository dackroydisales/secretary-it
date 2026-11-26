# Deployment runbook

Do not commit credentials. Configure them in the host's environment-variable panel.

## Discord application

1. Create a Discord application and bot user in the Developer Portal; keep the bot token private.
2. Invite it to a private server with the `bot` and `applications.commands` scopes and permissions to send messages and attachments.
3. Enable only the `Guilds` intent. Message Content is not used.
4. Set the application, server, authorized-user, and channel IDs from `.env.example`.
5. Do not enable DM command contexts. Commands are intentionally registered to one server; private command replies are ephemeral in that server, not direct messages.

## Repository access

Create two fine-grained PATs under the account that can access the private repositories. Fine-grained-token permissions apply across all repositories selected for a token, so keep the content and Actions scopes separate:

- `BLOG_CONTENT_PAT`: select only the private control and drafts repositories; grant Contents read/write. This token reads drafts and updates queue/source files.
- `BLOG_ACTIONS_PAT`: select only the private control repository; grant Actions read/write. This token only dispatches confirmed private workflows.
- Do not grant either token access to the public static-output repository.

Set them as `BLOG_CONTENT_PAT` and `BLOG_ACTIONS_PAT`, with expiry dates in `BLOG_CONTENT_PAT_EXPIRES` and `BLOG_ACTIONS_PAT_EXPIRES`. `/status` reports both expiries. `BLOG_AUTHOR_NAME` and `BLOG_AUTHOR_EMAIL` configure commit identity; the push actor remains the account that owns each token.

Repository names, branches, workflow filename, public feed/site URLs, and repository-relative paths are supplied through environment variables. Use the exact private values from the control repository's runbook. Startup verifies that configured queues, title policies, schedule, and quarantine file agree; it exits without connecting if they do not.

## Host

1. Create the bot from this repository on the free bot plan.
2. Select Node 26.13.1 or newer. The package engine is strict.
3. Use `npm start` as the process command. The app is TypeScript and runs directly under Node's type stripping; no build step is required.
4. Put `DB_PATH` on the host's persistent volume, outside the application checkout (for example, a file under `/data/state/`).
5. Set every required value from `.env.example`. Set both Bluesky variables or neither.
6. Run `npm run register` once after environment variables are configured. This registers guild slash commands and is deliberately not part of startup.
7. Start the service and check its private logs. `/status` reports schedule pause state and buffer counts.

The low-buffer monitor is informational and does not publish. `LOW_BUFFER_THRESHOLDS` maps each configured base queue to its warning depth; reserve-shelf stock does not suppress a low regular-buffer notice. Publishing remains controlled by the private workflow's pause setting.

## Local checks

With Node 26 and a local `.env` that is ignored by Git:

```sh
npm ci
npm test
npm run typecheck
npm run register
npm start
```

Do not use real credentials in fixtures. Never paste tokens or app passwords into chat, logs, or repository files.
