# pappai-app-telegram

The Telegram authorizer and bot are separate pappai process APPs. An administrator configures the authorizer with the Telegram API credentials. The bot APP supplies its own bot token and uses the transferred MTProto session for its connection. Optional APPs index messages for search and manage button presses for agents.

## Install

This release requires a pappai controller with named INSTANCE manifests and the current process runner. Install the package in a workspace directory on the pappai host with `npm install @flinbein/pappai-app-telegram`. Select the `main` configuration with the `process` runner for each manifest under `node_modules/@flinbein/pappai-app-telegram`. Grant each APP read access to its manifest and package directory, and grant the authorizer and bot read access to their installed runtime dependencies. The process sandbox runs Node.js and the installed `pappai` CLI. When developing from a source checkout, use `npm ci` in that checkout.

1. Create a process APP from `authorizer.json`. Set `apiId` and the secret `apiHash` in Options. Grant network access and start the APP.
2. Create a process APP from `bot.json`. Set `authorizerAppId` to the authorizer node ID and store `botToken` in its secret option.
3. Give the bot APP network access, permission to call `telegram.auth.createBotSession` on that authorizer. Start the bot APP.

Example permissions for the bot APP when the installation uses `/workspace/node_modules` and the authorizer node ID is `telegram-authorizer`. Use your installation path. You can narrow the read grant to the package and its resolved dependency directories.

```json
[
  {"read": "/workspace/node_modules"},
  {"network": true},
  {"node": "telegram-authorizer", "methods": "telegram.auth.createBotSession"}
]
```

Use `telegram.bot.getStatus` to inspect the connection. When Telegram invalidates the saved authorization, a caller with permission can use `telegram.bot.reauthorize`. Restart the APP after changing its options so the process reads the current values. If the process exits unexpectedly while idle, restart the APP to resume receiving Telegram updates. An ordinary call can wake the process. A pipe call requires the process to be running.

The bot session and its update cursor are stored in the executor's private `/tmp/pappai-telegram`. Keep the pappai private temporary root on a persistent volume. After the first connection establishes a baseline, restarting the bot requests updates Telegram still makes available from the saved cursor. The process waits for pappai to accept each recovered event before saving the cursor. Subscribers can see repeats after an interrupted batch and should deduplicate when needed. Telegram controls how much of a gap it can recover.

## Use the bot from an agent

1. Find the bot APP ID with `pappai_discover`, or use the ID supplied by the workspace operator. The authorizer, bot and optional history store are separate APPs.
2. Ask the bot APP for its current contract with `pappai_help`.

   ```json
   {"node":"TELEGRAM_BOT_APP_ID","features":["telegram","telegram.**"],"doc":true,"schema":true}
   ```

3. Call ordinary methods with `pappai_call`. Put the arguments in `data`. Check the returned `ok` and `code`, or the tool error if the call was rejected. Start with `telegram.bot.getStatus` and `data: {}`. The `ready` state means the Telegram connection is usable.
4. Take the Telegram chat, message and topic IDs from an event or method result. For example, to reply to a message in a private bot topic, use both the topic and the message ID.

   ```json
   {"node":"TELEGRAM_BOT_APP_ID","method":"telegram.message.send","data":{"chatId":"123456789","topicId":42,"replyToMessageId":81,"text":"Received.","idempotencyKey":"reply-to-81"}}
   ```

   In a `telegram.message.created` event, `data.message.silent` is `true` only when the sender sent the message without sound. The reply target is `data.message.messageId`; `data.chatId` and `data.topicId` are beside `message`. Telegram chat IDs are decimal strings; message and topic IDs are integers. Grant the method on the bot APP for that address. Use the same `idempotencyKey` and payload for an uncertain retry of this reply.

To receive events, grant the receiving APP the event on the bot APP and configure a runner route. A process APP uses a named subscription under its persistent worker. A Codex APP uses an event trigger with `session` to start or resume a conversation. Require both `chatId` and `topicId` in the permit for one topic. `telegram.bot.membershipChanged` is chat-wide and carries no topic ID.

From a Codex APP shell, open pipe methods with `pappai cli --pipe APP_ID METHOD INPUT_JSON`. External MCP clients use `pappai_stream_open` and the matching read, write and close-input tools. The method docs explain what to send on stdin and whether stdout is JSON or raw bytes. See [Files and streams](#files-and-streams) and `telegram.message.streams`.

## Bot membership

Subscribe to `telegram.bot.membershipChanged` to observe changes to this bot’s own status in a basic group or supergroup. The event includes `chatId`, `chatType`, `botId`, `previousStatus`, `status` and `occurredAt`. It is independent of permission to read messages. For example, a membership-only permit for one supergroup could be:

```json
{"node":"TELEGRAM_BOT_APP_ID","events":{"telegram.bot.membershipChanged":{"type":"object","required":["chatId"],"properties":{"chatId":{"const":"-1001234567890"}}}}}
```

Statuses are `left`, `member`, `administrator`, `owner`, `restricted` and `banned`. The event is emitted when Telegram reports a change and the adapter can confirm the group type. Each emitted event represents a transition between two statuses.

For other participants in a basic group or supergroup, subscribe separately to `telegram.member.changed`. The bot needs administrator access for these Telegram updates. The event uses the same statuses and timestamp, with `userId` for the affected participant. A `left` to `member` transition reports actual membership and can be used to welcome the user. Recovered events describe the transition at `occurredAt`. Restrict this chat-wide subscription by chat and, optionally, by participant.

```json
{"node":"TELEGRAM_BOT_APP_ID","events":{"telegram.member.changed":{"type":"object","required":["chatId","userId"],"properties":{"chatId":{"const":"-1001234567890"},"userId":{"const":"42"}}}}}
```

Add a runner route for the same event name. The event permit is sufficient to subscribe. A welcome message requires its own method permit.

## Join requests

Subscribe to `telegram.joinRequest.received` on the bot APP. The bot needs administrator rights to invite users in Telegram. The event includes `chatId`, `chatType`, `userId` and `requestedAt`. Scope the event permit by `chatId` and optionally by `userId`. This is a chat-wide event.

An event with `requestId` and `expiresAt` carries a live [Telegram Guard Bot query](https://core.telegram.org/bots/webapps#launching-mini-apps-on-chat-join-requests). Give a low-latency subscriber a separate `telegram.joinRequest.answer` method permit on the same APP. Scope the method permit with the same chat and applicant fields. Submit before `expiresAt`, which is within ten seconds of the Telegram request. Copy all three IDs from the event.

```json
{"node":"TELEGRAM_BOT_APP_ID","method":"telegram.joinRequest.answer","data":{"chatId":"-1001234567890","userId":"42","requestId":"37ef7528-1a13-433e-9f35-0abf161684ce","action":"approve"}}
```

Use `approve` or `decline`. The ID is valid for one answer attempt, and a newer request from the same user in the same chat or a replaced bot connection invalidates it. If the result is uncertain, check the request state in Telegram. Decide again using the new event if the same user reapplies. An event without `requestId` is a notification, and a Telegram administrator can review the application if it is still pending.

## Chat

- `telegram.chat.get` reads the current chat title or the display name of a private-chat peer. `telegram.topic.get` reads the title, closed state and icon of a known topic using `chatId` and `topicId`. It returns `topic_deleted` when Telegram has no live topic with that ID.
- `telegram.topic.create`, `telegram.topic.edit` and `telegram.topic.delete` manage topics in forum supergroups and in private chats with a bot that has Threaded Mode enabled. `telegram.topic.close` and `telegram.topic.reopen` work only in groups. The bot needs the `manageTopics` admin right in a group. A person creates the forum group; a bot cannot create one. Grant deletion separately: it removes the whole topic history.
- Subscribe to `telegram.topic.changed` for topic creation, edits, closing and reopening. Telegram sends no deletion event. In a group, the deletion appears as `telegram.message.deleted` for the message whose ID equals the topic ID. In a private chat, the agent or an automation script checks `telegram.topic.get` for `topic_deleted`; the bot APP does not store or poll topics. Users can really delete private bot topics only when "Disallow users to create new threads" is off in @BotFather.
- `telegram.invite.create` creates an invite link with an optional title, expiry, usage limit or join-request requirement. The bot needs the `inviteUsers` admin right. Grant it separately and treat the link as a secret.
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

## Polls

Use `telegram.poll.send` with a question and 2–12 distinct options. It sends a single-choice poll, anonymous by default. Use `topicId` and, for private bot topics, `replyToMessageId`. The result includes the message address and an ID for each option. For uncertain sends, use the same retry key as for ordinary messages.

Use `telegram.poll.close` with the returned message address. Grant closing separately from sending. To follow the results, subscribe to `telegram.poll.updated` with an event permit for the same chat and topic. Updates can omit fields and individual options. Match `results[].optionId` to the option IDs returned when sending. Update events carry aggregate counts and never identify voters. The bot keeps a private cache of up to 4,096 poll addresses across restarts for updates without an address.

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

The source path must be readable and a download destination must be writable from the calling APP's current file view. From a Codex APP, use the built-in `pappai_call` with the same top-level file grants. Open streaming methods from its shell with `pappai cli --pipe NODE METHOD JSON`, or use `pappai_stream_*` from an external MCP client.

## Search

Create a process APP from `store.json` on a Node.js 24 host. Give the store APP read access to its installation directory. The manifest subscribes the process to message creation, edits and deletions. The store APP’s event permissions select the bot APPs, chats and topics to index. Grant `telegram.message.get` on the same addresses for full indexing.

Example permissions for indexing all permitted chats from two bot APPs. Use event and method schemas to narrow these grants to a chat or topic when needed.

```json
[
  {"read": "/workspace/node_modules/@flinbein/pappai-app-telegram"},
  {
    "node": ["TELEGRAM_BOT_APP_ID_A", "TELEGRAM_BOT_APP_ID_B"],
    "events": ["telegram.message.created", "telegram.message.edited", "telegram.message.deleted"],
    "methods": "telegram.message.get"
  }
]
```

Grant `telegram.message.deletedUnresolved` separately if the store should process deletions from the source bot’s common message ID sequence. The event has no chat address. Use `retentionDays` to change the default 30-day retention and restart the APP to apply the updated option.

Set the optional `databasePath` to an absolute SQLite file path such as `/workspace/data/team-telegram/history.sqlite`. For a path outside the APP's private `/tmp`, create a dedicated directory and grant the APP `write` on that directory so SQLite can create the database and its journal files. Use a separate database file for each store APP. Restart the APP after changing the option. To move an existing index, stop the APP and copy the database to the new location before starting it with the new option.

An unset or empty `databasePath` uses the store APP's private `/tmp/pappai-telegram-store/history.sqlite`. A persistent pappai private temporary volume preserves the index and pending reads across restarts. On each create or edit event the store reads the current message and indexes its normalized text and filter metadata. It retries temporary read failures and handles Telegram deletions independently of the read result.

Grant `telegram.history.search` on the store APP to readers. A search returns message addresses and searchable metadata. A caller with permission can use `telegram.message.get` on the source bot to read the current message. Revoking the store's event permissions stops new updates in that scope. Existing index entries remain accessible under the store's reader permissions until retention or a received deletion removes them.

Use the source `botAppId` for a search. Add `chatId` or, together with `chatId`, `topicId` to restrict the address. A search without `chatId` requires a permit that allows the wider address. Filters can be combined and `query` is optional. Unquoted words must all match, double quotes select a phrase, and a trailing `*` matches the start of a word. For example, `{"botAppId":"TELEGRAM_BOT_APP_ID","query":"\"release notes\"","attachmentType":"image"}` searches for that phrase in messages with images.

Use `pappai_help` with `features: ["telegram", "telegram.**"]`, `doc: true` and `schema: true` to read the available methods, events and permissions examples on each APP.

## Connect a Codex agent

Use the Codex runner's [Telegram batching example](https://github.com/flinbein/pappai-runner-codex/blob/master/examples/telegram-batched.json) to route incoming messages to named sessions by chat and topic. Set the bot APP ID in the triggers and give the Codex APP event and method permissions for the selected chats. Use the same session key in the typing example. For a bot serving a private topic, preserve the incoming message ID as the reply target.

## Managed buttons for agents

Create a process APP from `actions.json` on a Node.js 24 host. Give it read access to its installation directory. Give it these permissions on each bot APP it can use.

```json
{
  "node": "TELEGRAM_BOT_APP_ID",
  "methods": [
    "telegram.message.send",
    "telegram.message.edit",
    "telegram.message.sendRich",
    "telegram.message.editRich",
    "telegram.message.disableCallbacks",
    "telegram.callback.answer"
  ],
  "events": "telegram.callback.received"
}
```

Scope the permits to the required chats and topics. On the actions APP, the agent needs method permissions for the operations it uses and an event permission for `telegram.actions.pressed`. These are pappai permissions. The `allowedUserIds` field is a list of Telegram user IDs for a single button. An omitted list allows any Telegram user who can press the button. An empty list allows nobody.

Send ordinary messages through `telegram.actions.send` with the usual `text` and `buttons`. For a managed callback button, put its callback string in `data` and use the exact same string as a key under `actions.callbacks`.

```json
{
  "node": "TELEGRAM_ACTIONS_APP_ID",
  "method": "telegram.actions.send",
  "data": {
    "botAppId": "TELEGRAM_BOT_APP_ID",
    "chatId": "-1001234567890",
    "topicId": 42,
    "text": "Publish the report?",
    "buttons": [[
      {"type": "callback", "text": "Approve", "data": "approve"},
      {"type": "callback", "text": "Reject", "data": "reject"}
    ]],
    "actions": {
      "routeKey": "report-42",
      "callbacks": {
        "approve": {
          "groupId": "decision",
          "allowedUserIds": ["100123456"],
          "answerText": "Approval accepted",
          "payload": {"reportId": "42"}
        },
        "reject": {"groupId": "decision", "answerText": "Rejection accepted"}
      }
    }
  }
}
```

For `telegram.actions.sendRich`, replace the text and buttons in this example with the following `rich` body, keeping the same `actions` block. Rich messages may also carry a separate inline keyboard in `buttons`. Managed rich sends support rich bodies without local file attachments. `telegram.actions.editRich` can keep attachments from the same message using `source: {type: "message", attachmentId}`.

```json
{
  "format": "html",
  "body": "<p>Publish the report?</p><tg-button-row><tg-button type=\"callback_data\" data=\"approve\">Approve</tg-button><tg-button type=\"callback_data\" data=\"reject\">Reject</tg-button></tg-button-row>"
}
```

The first permitted press closes its `groupId` on that message. Use a group with one button for a one-time action. A button without a group is repeatable. The APP acknowledges presses independently of the agent. It attempts to disable closed buttons in Telegram and acknowledges stale presses without publishing another event. A callback on a message managed by this APP with no entry in `actions.callbacks` receives an empty callback answer.

Edit managed messages using `telegram.actions.edit` or `telegram.actions.editRich`. Omit `actions` to keep the rules or pass a complete replacement. Use a new group ID and new callback strings to create a new choice after a group closes. A message managed by a different caller or past its retention period is unavailable for editing. When the result of an edit is unknown, repeat the edit with the desired content and an explicit actions block. Presses receive an empty answer while an edit is in progress or awaiting confirmation.

`telegram.actions.pressed` is sent to the APP that created the message. It carries the address, `eventId`, `callback`, `userId`, `pressedAt`, the optional `groupId` and `payload`, and the `routeKey` unchanged. Each serialized `payload` can contain up to 6 KiB of JSON. The `telegram.actions.routing` help document explains how a named Codex session can subscribe using `pappai_me({}).session` as the route key. The actions APP attempts to publish each accepted press once. To retrieve missed presses, call `telegram.actions.listPresses` with `botAppId`, `chatId`, `messageId` and `topicId` when applicable. Pass a returned `nextCursor` as `after` to get the next page. Use `eventId` to deduplicate live events against this history. A separate method permit and message ownership are required to list presses.

`retentionDays` defaults to 30 whole days from the original message date. Later edits and presses keep the same expiry. Expired buttons stop accepting actions, and the saved rules and history expire together. `databasePath` optionally selects an absolute SQLite file. The default uses the APP's private persistent storage. For an external database path, give the APP write permission on the database directory so it can also create SQLite journal files. Use a separate database per actions APP and restart the APP after changing either option.

## Test

`npm test` exercises the process protocol, session transfer, PFS transport guard, bot identity and session recovery without contacting Telegram.

To test the installed archive in a Linux pappai sandbox, set `PAPPAI_TEST_CONTROLLER_ROOT` to the controller checkout and `PAPPAI_TEST_TELEGRAM_PACKAGE` to the installed package path under `/workspace`. Run `node --test test/instance-linux.test.mjs` on a host where the controller can start bubblewrap. The test uses a synthetic Telegram connection.

A live smoke check uses a local JSON file with `api_id`, `api_hash`, and `bot_token` for a disposable bot. Run `node scripts/smoke-session.mjs PATH`. Add `--wait-for-update` to wait for an incoming message after reconnecting.

## Releases

Pull requests run the tests and package the APPs. A push to `master` builds the same archive and publishes it as `@flinbein/pappai-app-telegram`. The workflow run number offsets the patch version, and the workflow stamps that version on every `help` entry in the manifests. Run `npm run stamp` after changing the base version in `package.json`. Rerunning the workflow reuses its version and checks the published archive's integrity if that version already exists.

For the first release, download the `npm-package` artifact from the tested workflow and publish `package.tgz` under the npm scope owner's login. Then configure npm Trusted Publishing for GitHub owner `flinbein`, repository `pappai-app-telegram`, workflow `publish.yml` and direct publishing. Subsequent releases use GitHub's OIDC identity.
