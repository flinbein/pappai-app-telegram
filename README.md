# pappai-app-telegram

The Telegram authorizer and bot are separate pappai process APPs. An administrator configures the authorizer with the Telegram API credentials. The bot APP supplies its own bot token and uses the transferred MTProto session for its connection. An optional store APP indexes messages for search.

## Install

Install the package in a workspace directory on the pappai host with `npm install @flinbein/pappai-app-telegram`. Use the manifests under `node_modules/@flinbein/pappai-app-telegram`. The process sandbox must be able to read the package and run Node.js and the installed `pappai` CLI. When developing from a source checkout, use `npm ci` in that checkout.

1. Create a process APP from `authorizer.json`. Set `apiId` and the secret `apiHash` in Options. Grant network access and start the APP.
2. Create a process APP from `bot.json`. Set `authorizerAppId` to the authorizer node ID and store `botToken` in its secret option.
3. Give the bot APP network access, permission to call `telegram.auth.createBotSession` on that authorizer, and permission to receive its own lifecycle events. Start the bot APP.

Example permissions for the bot APP with an authorizer node ID of `telegram-authorizer`.

```json
[
  {"network": true},
  {"node": "telegram-authorizer", "methods": "telegram.auth.createBotSession"},
  {"node": ".", "events": ["$.node.init", "$.lifecycle.statusChanged", "$.app.restarted", "$.app.executors.failed"]}
]
```

Use `telegram.bot.getStatus` to inspect the connection. When Telegram invalidates the saved authorization, a caller with permission can use `telegram.bot.reauthorize`. Restart the APP after changing its options so the process reads the current values.

The bot session and its update cursor are stored in the executor's private `/tmp/pappai-telegram`. Keep the pappai private temporary root on a persistent volume. After the first connection establishes a baseline, restarting the bot requests updates Telegram still makes available from the saved cursor. The process waits for pappai to accept each recovered event before saving the cursor. Subscribers can see repeats after an interrupted batch and should deduplicate when needed. Telegram controls how much of a gap it can recover.

## Chat

- `telegram.chat.get` reads the current chat title or the display name of a private-chat peer. `telegram.topic.get` reads the current title of a known topic using `chatId` and `topicId`.
- `telegram.chat.setAction` shows the short-lived typing indicator with `action: "typing"` or clears it with `action: "cancel"`. See the [agent status example](examples/typing/README.md) for a process that keeps the indicator visible while an agent is working.
- `telegram.message.get` reads a message by chat and message ID. It also lists available attachments with their `attachmentId`.
- `telegram.message.send` sends text, formatting and inline buttons. `telegram.message.edit` edits the bot's own text or keyboard. Set `buttons: []` to clear the keyboard.
- `telegram.message.forward` and `telegram.message.copy` transfer 1–100 messages using `source: {chatId,topicId?,messageIds}` and `destination: {chatId,topicId?}`. A permit should constrain both addresses. Forward preserves attribution. Copy uses Telegram's native unattributed transfer for ordinary text, link previews, photos and documents. The result lists confirmed destination message addresses in source order. The `partial_transfer` error includes any addresses already confirmed.
- `telegram.message.pin` and `telegram.message.unpin` use the message address. Pins default to silent. Grant `telegram.message.unpinAll` separately. For a topic-only grant, require `topicId` and constrain it to that topic. Subscribe to `telegram.message.pinChanged` to receive native pin changes.
- `telegram.message.setReaction` replaces the bot's reaction on a message. Pass `reaction: {type:"emoji",emoji:"👍"}`, a supported custom emoji, or `reaction: null` to clear it. A successful response means Telegram accepted the request. Subscribe to `telegram.message.reactionChanged` for updates with an actor or `telegram.message.reactionCountsChanged` for counts. Telegram controls which updates the bot receives and can require administrator rights.
- `telegram.message.delete` attempts to delete any message in the verified chat and optional topic, including incoming messages. Telegram decides whether the bot can delete it. The APP confirms the message is gone before reporting success and returns `outcome_unknown` if confirmation is unavailable. Subscribe to `telegram.message.created`, `telegram.message.edited` or `telegram.message.deleted` for chat-scoped updates. When Telegram supplies only a deleted ID, `telegram.message.deletedUnresolved` publishes only `messageId` under a separate event permission.
- Subscribe to `telegram.callback.received` to handle button clicks. Use `telegram.callback.answer` with the event's `chatId`, `messageId`, `callbackId` and optional `topicId`. Callback IDs expire after 60 seconds or after the APP restarts. The event provides `dataBase64` for binary data and `data` for valid UTF-8.
- `telegram.message.sendDice` sends a Telegram dice roll. The default emoji is 🎲.

Use decimal strings for chat IDs. A topic-specific grant requires a `topicId` and fixes its value in method input and event permissions. The bot checks the actual chat and topic before accessing a message or acting on it. Use `topicId: 1` for General in a forum supergroup.

For a send to a topic in a private bot chat, use both `topicId` and `replyToMessageId` from an existing message in that topic. Telegram can return the topic metadata while withholding its original creation message. In that case the bot rejects a send addressed by `topicId` alone.

### Retrying sends

On a pappai controller that returns `callId` in `pappai_call` errors, copy the first failed call's ID into `retryOfCallId` and resend the same input. Keep that first ID if the retry also times out. If the MCP response itself can be lost, set a unique `idempotencyKey` before the first attempt and keep it for all retries. A send accepts one of the two fields. Use a fresh call or key for a new message or dice roll. Telegram controls the deduplication window. An `outcome_unknown` result can mean that Telegram accepted the operation and the message ID is still unconfirmed.

## Files and streams

- Call `telegram.media.download` with `{chatId,messageId,topicId?,attachmentId?,destinationPath}` and delegate `create` or `write` for the exact destination. The APP reports `bytesWritten` after the copy completes.
- Open `telegram.media.stream` as a pipe with the same message address and no destination path. Stdout carries raw bytes. Exit code 0 confirms a complete transfer. Specify `attachmentId` when the message contains several supported attachments.
- `telegram.message.sendMedia` takes `media: {type,source:{type:"file",path}}`. Delegate `read` for the source path. Supported types are `photo`, `document`, `audio`, `voice`, `video`, `animation`, `videoNote` and `sticker`. Use `telegram.message.sendAlbum` with 2 to 10 compatible `items`. Delegate a read for each source. A call may upload up to 256 MiB of files.
- `telegram.message.sendRich` and `telegram.message.editRich` take `rich: {format,body,attachments?}` with `format` set to `markdown` or `html`. Attach photos and documents by connecting a body reference such as `tg://photo?id=hero` to an entry named `hero`. A local source has `{type:"file",path}`. Put each source path in the top-level `read` list.
- To keep an attachment from the message being edited, use a source of `{type:"message",attachmentId}` in `editRich`. Read IDs from `telegram.message.get`. To use an attachment from another message, use `telegram.message.sendRichFromMessage` or `telegram.message.editRichFromMessage` and provide its `sourceMessage: {chatId,messageId,topicId?}`. The method permit should constrain this source together with the destination. An `editRichFromMessage` attachment source of `{type:"target",attachmentId}` selects an attachment from the message being edited.
- For payloads beyond pappai's RPC input limit, open `telegram.message.sendStream` or `telegram.message.editStream` with address fields and pass a UTF-8 JSON object with `text`, optional `entities` and optional `buttons` on stdin. The separate `telegram.message.sendRichStream` and `telegram.message.editRichStream` methods take `rich` and optional `buttons`. Stdout returns a JSON result. Exit code 0 confirms success. The pipe accepts up to 256 KiB of input JSON. Telegram's content limits still apply.

Pass the file grant to `pappai_call` with the method parameters.

```json
{
  "node": "TELEGRAM_BOT_APP_ID",
  "method": "telegram.message.sendMedia",
  "data": {
    "chatId": "123456789",
    "media": {"type": "photo", "source": {"type": "file", "path": "/workspace/photos/lighthouse.png"}}
  },
  "read": ["/workspace/photos/lighthouse.png"]
}
```

The path must be readable from the calling APP's current file view. The CLI flag `--permissions` restricts the caller's permissions. File delegation uses the RPC `read` list.

## Search

Create an optional process APP from `store.json` on a Node.js 24 host. Give it permission to receive `telegram.message.created`, `telegram.message.edited` and `telegram.message.deleted` from the chosen bot and chat or topic, and to call `telegram.message.get` for the same scope. Add personal subscriptions for these events. The additional `telegram.message.deletedUnresolved` event carries deletions from Telegram's common message ID sequence. Grant and subscribe to it separately if the store should apply those deletions to its existing records. Use `retentionDays` to change the default 30-day retention for this store, then restart it to apply the updated option.

Give the store APP read access to its installation directory and permission to receive its own lifecycle events declared in `store.json`. These events let it resume pending reads after a restart.

Set the optional `databasePath` to an absolute SQLite file path such as `/workspace/data/team-telegram/history.sqlite`. For a path outside the APP's private `/tmp`, create a dedicated directory and grant the APP `write` on that directory so SQLite can create the database and its journal files. Use a separate database file for each store APP. Restart the APP after changing the option. To move an existing index, stop the APP and copy the database to the new location before starting it with the new option.

An unset or empty `databasePath` uses the store APP's private `/tmp/pappai-telegram-store/history.sqlite`. A persistent pappai private temporary volume preserves the index and pending reads across restarts. On each create or edit event the store reads the current message and indexes its normalized text and filter metadata. It retries temporary read failures and handles Telegram deletions independently of the read result.

Grant `telegram.history.search` on the store APP to readers. A search returns message addresses and searchable metadata. A caller with permission can use `telegram.message.get` on the source bot to read the current message. Revoking the store's event permissions stops new updates in that scope. Existing index entries remain accessible under the store's reader permissions until retention or a received deletion removes them.

Use the source `botAppId` for a search. Add `chatId` or, together with `chatId`, `topicId` to restrict the address. A search without `chatId` requires a permit that allows the wider address. Filters can be combined and `query` is optional. Unquoted words must all match, double quotes select a phrase, and a trailing `*` matches the start of a word. For example, `{"botAppId":"TELEGRAM_BOT_APP_ID","query":"\"release notes\"","attachmentType":"image"}` searches for that phrase in messages with images.

Use `pappai_help` with `features: ["telegram", "telegram.**"]`, `doc: true` and `schema: true` to read the available methods, events and permissions examples on each APP.

## Test

`npm test` exercises the process protocol, session transfer, PFS transport guard, bot identity and session recovery without contacting Telegram.

A live smoke check uses a local JSON file with `api_id`, `api_hash`, and `bot_token` for a disposable bot. Run `node scripts/smoke-session.mjs PATH`. Add `--wait-for-update` to wait for an incoming message after reconnecting.

## Releases

Pull requests run the tests and package the APPs. A push to `master` builds the same archive and publishes it as `@flinbein/pappai-app-telegram`. The workflow run number offsets the patch version. Rerunning the workflow reuses its version and checks the published archive's integrity if that version already exists.

For the first release, download the `npm-package` artifact from the tested workflow and publish `package.tgz` under the npm scope owner's login. Then configure npm Trusted Publishing for GitHub owner `flinbein`, repository `pappai-app-telegram`, workflow `publish.yml` and direct publishing. Subsequent releases use GitHub's OIDC identity.
