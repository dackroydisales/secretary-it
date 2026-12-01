# Deployment runbook

Do not commit credentials. Configure them in the host's environment-variable panel.

## Discord application

1. Create a Discord application and bot user in the Developer Portal; keep the bot token private.
2. Invite it to a private server with the `bot` and `applications.commands` scopes and permissions to send messages and attachments.
3. Enable only the `Guilds` intent. Message Content is not used.
4. Set the application, server, authorized-user, and channel IDs from `.env.example`.
5. Do not enable DM command contexts. Commands are intentionally registered to one server; private command replies are ephemeral in that server, not direct messages.

## Repository access

Create one fine-grained PAT under the account that can access the private repositories. Select only the private control and drafts repositories:

- Grant Contents read/write for draft reads/writes and queue updates.
- Grant Actions read/write for confirmed workflow dispatches. Fine-grained PAT permissions may apply to both selected repositories; if so, that gives the token Actions access on both private repositories.
- Do not grant access to the public static-output repository.

Set it as `BLOG_PAT` and its displayed expiry date as `BLOG_PAT_EXPIRES`; `/status` reports that date. `BLOG_AUTHOR_NAME` and `BLOG_AUTHOR_EMAIL` configure commit identity; the push actor remains the account that owns the token.

`BLOG_AUTHOR_EMAIL` must be a GitHub noreply address (`<id>+<login>@users.noreply.github.com`). A real inbox address in commit metadata links the commits to a person, which is the opposite of what the private control repository is for. `/status` reports the configured identity and warns when the address is not a noreply one.

Repository names, branches, workflow filename, public feed/site URLs, and repository-relative paths are supplied through environment variables. Use the exact private values from the control repository's runbook. Startup verifies that configured queues, title policies, schedule, and quarantine file agree; it exits without connecting if they do not.

## Host

1. Create the bot from this repository on the free bot plan.
2. Select Node 26.13.1 or newer. The package engine is strict.
3. Use `npm start` as the process command. The app is TypeScript and runs directly under Node's type stripping; no build step is required.
4. Put `DB_PATH` on the host's persistent volume, outside the application checkout (for example, a file under `/data/state/`).
5. Set every required value from `.env.example`. Set both Bluesky variables or neither.
6. Set `REGISTER_COMMANDS_ON_START=true` so the bot refreshes the guild slash commands on every start. A restart is how a new command or a changed option reaches Discord. The registration is one API call and a failure is logged without stopping the bot, so leaving the flag on is safe. To register once from a terminal instead, run `npm run register` with the same environment and then clear the flag.
7. Start the service and check its private logs. `/status` reports schedule pause state and buffer counts.

The low-buffer monitor is informational and does not publish. `LOW_BUFFER_THRESHOLDS` maps each configured base queue to its warning depth; reserve-shelf stock does not suppress a low regular-buffer notice. A threshold of `0` warns only when that regular queue is empty. Publishing remains controlled by the private workflow's pause setting.

The slot dispatcher checks every 30 seconds and calls `workflow_dispatch` with `action=tick` when a schedule boundary opens. This replaces GitHub's best-effort `schedule` trigger as the primary publish path; the cron entries stay as a fallback. The dispatcher reads the private schedule through `BLOG_PAT`, records each dispatched slot in `DB_PATH`, and retries a failed dispatch up to four times while the slot remains within `lateness_min`. A paused schedule dispatches nothing. Because the private workflow ledger makes ticks idempotent, an extra tick cannot publish the same slot twice. Keep the bot running continuously for unattended publishing; a bot restart inside an open window dispatches that slot once.

## Bluesky account

To enable automatic announcements from an existing account:

1. Sign in to that account on Bluesky and create an **App Password** in **Settings → Privacy and Security → App Passwords**. Do not use the account's regular password.
2. In the bot host's private environment/secret settings, set `BLUESKY_HANDLE` to the account handle (without `@`) and `BLUESKY_APP_PASSWORD` to the generated app password. Never paste the password into Discord, chat, logs, or this repository.
3. Save the settings and restart the bot. `/status` should show Bluesky as configured.
4. The first feed poll establishes a baseline and does not back-post existing articles. If an article was already live when Bluesky was enabled, use `/announce id:<opaque-id>` to post that one feed item; the command is idempotent and does not back-post the rest of the feed.
5. Newly appearing untitled weekday posts are posted as one post with as much authored body text as fits, followed by the article link; a truncation is marked with an ellipsis. Titled Saturday posts use the headline and link. No threads or generated summaries are made.
6. Confirm a new announcement appears on the connected account after the next article enters the public feed. `/status` reports the last successful announcement time.

Set both Bluesky variables or neither. If the account uses a custom domain, use its full handle (for example, `name.example.com`).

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
