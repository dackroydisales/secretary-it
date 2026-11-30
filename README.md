# Secretary It

Secretary It is a command-driven Discord bot for managing private content queues. It has no free-text agent; authorized slash commands and buttons are the only control surface.

This repository is published on purpose, as a public record of an AI-assisted build: the bot, the queue mechanics it implements, and the tests that hold them honest. The blog it manages lives in a separate repository and is not named here. This repository contains no organization names, repository URLs, authored post titles, queue filenames, slot times, or credentials — including in its test fixtures, which use a synthetic schedule so that a published copy cannot be correlated with a particular site. Deployment-specific values are supplied through environment variables. Do not commit a real `.env` file.

## Runtime

- Node.js 26 or newer; the host runs TypeScript directly with Node's type stripping.
- The Discord gateway uses only the `Guilds` intent. Message Content is not required.
- Persistent SQLite state must live on the host's durable volume, outside the application checkout.
- The database uses rollback-journal mode and full synchronous writes for compatibility with the host's persistent filesystem.

## Development

```sh
npm ci
npm test
npm run typecheck
npm start
```

With `REGISTER_COMMANDS_ON_START=true` the bot refreshes the guild slash commands on every start, so a restart is also how a new command or a changed option reaches Discord. A registration failure is logged and does not stop the bot. `npm run register` does the same thing once from a terminal, against the same configuration.

The current command surface is `/help`, `/status`, `/queue show`, `/queue add`, `/queue swap`, `/post`, `/essay`, `/announce`, and `/retract`. `/help` posts its static guide publicly in the channel where it is invoked. Queue views show authored-title/body previews for the first 10 IDs, suppress link embeds, and send the full selected post in ephemeral Discord messages (split into parts when needed). Queue actions offer GitHub edit/remove controls. Authoring commands show a private canonical Markdown preview and require a separate confirmation before saving.

`/post` offers a title only for configured title-required queues, optional author-written tags, and evergreen eligibility. `/essay` accepts an author-written description and tags in its Markdown frontmatter. Tags are stored as authored; the bot does not infer them from body text. A ready evergreen draft can be added to its configured reserve shelf with `/queue add`.

## Queue buffers

Set `QUEUE_NAMES` to the base queues and `QUEUE_EMERGENCY_SUFFIX` to the suffix used for their reserve shelves. Set `TITLE_REQUIRED_QUEUES` and `TITLE_FORBIDDEN_QUEUES` to classify each base queue, and `LOW_BUFFER_THRESHOLDS` as comma-separated `<queue>:<count>` pairs.

The buffer monitor warns when a regular queue reaches or falls below its configured threshold—even if its reserve shelf contains posts. It reports the reserve count separately, sends at most one warning per queue per day while the queue remains low, and resets the warning when the regular queue recovers. These are private, informational notices; they do not dispatch publishing actions and still work while publishing is paused.

For formatting, `/help` shows the Discord Markdown rules in-app. Supported forms include `**bold**`, `*italic*`, `` `inline code` ``, fenced code, `> quote`, `- list`, and `[label](https://example.com)`. `/post` normalizes Discord underline, spoiler, subtext, and multiline quote markers and previews those changes. `/essay` is Markdown input and is not rewritten.

When both `BLUESKY_HANDLE` and `BLUESKY_APP_PASSWORD` are configured, the bot polls the public JSON Feed every five minutes. It establishes a seen-post baseline on first startup, then posts only new feed items. `/announce id:<id>` can force one already-published feed item, including one captured by that baseline, without back-posting other items. If that item's authored text changed after it was announced, rerunning `/announce` deletes the older Bluesky record and posts the current version once. For untitled weekday posts it includes as much authored body text as fits in one Bluesky post, adds an ellipsis if truncated, and appends the post link. For titled Saturday posts it uses the authored headline and link. Authored Markdown links and images are reduced to plain text, so the post link is the only link and no images are attached. It does not create threads or generate summaries. See [DEPLOYMENT.md](DEPLOYMENT.md#bluesky-account) to connect an existing account safely.

Copy `.env.example` to a local, ignored `.env` only for development. Use disposable credentials and a test server. Never put tokens in source files, test fixtures, logs, or messages.

## Safety

- Every interaction is checked against `ALLOWED_USER_IDS` before it can read or mutate state.
- Private compose text is stored only in the configured private persistence locations.
- User-authored content is never summarized, retitled, or rewritten by this bot.
- Publishing, force-publishing, and retracting are delegated to the private control workflow; the bot does not stamp publication metadata.
