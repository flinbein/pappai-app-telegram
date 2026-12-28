# pappai-app-telegram

The Telegram authorizer and bot are separate pappai APPs. An administrator configures the authorizer with the Telegram API credentials. The bot APP supplies its own bot token and uses the transferred MTProto session for its connection. Optional APPs index messages for search and manage button presses for agents.

## Install

This release requires pappai v2: manifests configured with `$.app.configure`, secrets, leases and the `pappai` CLI in the sandbox. It does not run on earlier controllers.

1. Put the package where the APPs can read it, for example `npm install @flinbein/pappai-app-telegram` in `/workspace/apps/telegram`. From a source checkout use `npm ci`.
2. Create the APPs on a TEAM's `+`, each with a read key on the installation directory and the permits it needs:

   ```sh
   pappai call 'TEAM_ID/+' '$.new.app' '{"name": "telegram-authorizer", "permissions": [{"network": true}],
     "files": {"open": [], "keys": {"code": {"origin": "~", "key": "workspace", "path": "/apps/telegram", "access": "R"}}}}'
   pappai call 'TEAM_ID/+' '$.new.app' '{"name": "telegram-bot", "permissions": [{"network": true},
     {"node": "AUTHORIZER_ID", "methods": "telegram.auth.createBotSession"}],
     "files": {"open": [], "keys": {"code": {"origin": "~", "key": "workspace", "path": "/apps/telegram", "access": "R"}}}}'
   ```

3. Render each manifest with `scripts/manifest.mjs` and configure the APP with it. The script fills in the Node.js path, the package directory and the values you pass with `--set`:

   ```sh
   node scripts/manifest.mjs authorizer > authorizer.manifest.json
   node scripts/manifest.mjs bot --set AUTHORIZER_APP_ID=AUTHORIZER_ID > bot.manifest.json
   pappai call AUTHORIZER_ID '$.app.configure' @authorizer.manifest.json
   pappai call BOT_ID '$.app.configure' @bot.manifest.json
   ```

   Run the script where the package path and `node` are the ones the sandbox sees, or pass `--set NODE=/usr/local/bin/node --set PACKAGE=/workspace/apps/telegram`.
4. Store the secrets. The authorizer needs `apiId` and `apiHash` from my.telegram.org; the bot needs `botToken` from BotFather:

   ```sh
   pappai call AUTHORIZER_ID '$.secrets.set' '{"key": "apiId", "value": "123456"}'
   pappai call AUTHORIZER_ID '$.secrets.set' '{"key": "apiHash", "value": "..."}'
   pappai call BOT_ID '$.secrets.set' '{"key": "botToken", "value": "..."}'
   ```

5. Start both APPs with `$.lifecycle.start`. The bot starts by itself on later controller starts.

Use `telegram.bot.getStatus` to inspect the connection. When Telegram invalidates the saved authorization, a caller with permission can use `telegram.bot.reauthorize`. Restart the APP after changing a secret so the process reads the new value. Reconfigure the APP after upgrading the package.

The bot keeps its session, its update cursor and the registry of message owners in `/tmp/pappai-telegram`. An APP's `/tmp` survives restarts of the APP but not of the controller; to keep the data across controller restarts, give the bot a read-write key on a directory and render its manifest with `--set DATA_DIRECTORY=/workspace/data/telegram-bot`. After the first connection, restarting the bot requests the updates Telegram still makes available from the saved cursor. The process waits for pappai to accept each recovered event before saving the cursor. Subscribers can see repeats after an interrupted batch and should deduplicate when needed.

## Use the bot from an agent

1. Find the bot APP ID with `pappai_discover`, or use the ID supplied by the workspace operator. The authorizer, bot and optional history store are separate APPs.
2. Ask the bot APP for its current contract with `pappai_help`.

   ```json
   {"node":"TELEGRAM_BOT_APP_ID","features":["telegram","telegram.**"],"doc":true,"schema":true}
   ```

3. Call ordinary methods with `pappai_call`. Put the arguments in `input`. Check the returned `ok` and `code`, or the tool error if the call was rejected. Start with `telegram.bot.getStatus` and `input: {}`. The `ready` state means the Telegram connection is usable.
4. Take the Telegram chat, message and topic IDs from an event or method result. For example, to reply to a message in a private bot topic, use both the topic and the message ID.

   ```json
   {"node":"TELEGRAM_BOT_APP_ID","method":"telegram.message.send","input":{"chatId":"123456789","topicId":42,"replyToMessageId":81,"text":"Received.","idempotencyKey":"reply-to-81"}}
   ```

   In a `telegram.message.created` event, `data.message.silent` is `true` only when the sender sent the message without sound. The reply target is `data.message.messageId`; `data.chatId` and `data.topicId` are beside `message`. Telegram chat IDs are decimal strings; message and topic IDs are integers. Grant the method on the bot APP for that address. Use the same `idempotencyKey` and payload for an uncertain retry of this reply.

To receive events, grant the receiving APP the event on the bot APP and subscribe to it: a manifest handler lists it in `subscriptions`, and a running process can add a subscription with `handler.subscriptions.add`. Require both `chatId` and `topicId` in the permit for one topic. `telegram.bot.membershipChanged` is chat-wide and carries no topic ID.

From a sandbox shell, open stream methods with `pappai call APP_ID METHOD INPUT_JSON --stdin --stdout`. External MCP clients use `pappai_stream_open` and the matching read, write and close-input tools. The method docs explain what to send on stdin and what stdout carries. See [Files and streams](#files-and-streams) and `telegram.message.streams`.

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
- Inline buttons have a `type`, `text`, an optional `style` (`primary`, `success` or `danger`) and an optional `iconCustomEmojiId`. Types: `url`, `callback` (`data`, up to 64 bytes), `copy_text` (`copyText`), `switch_inline_query` and `switch_inline_query_current_chat` (`query`), `switch_inline_query_chosen_chat` (`query` and at least one of `allowUserChats`, `allowBotChats`, `allowGroupChats`, `allowChannelChats`), `web_app` (an `https` URL, private chats only) and `disabled`. Buttons inside a rich body are written in its HTML as `<tg-button-row>` and `<tg-button type="…" style="…">`, where `style="link"` is also allowed for callback buttons.
- `telegram.message.forward` and `telegram.message.copy` transfer 1–100 messages using `source: {chatId,topicId?,messageIds}` and `destination: {chatId,topicId?}`. A permit should constrain both addresses. Forward preserves attribution. Copy uses Telegram's native unattributed transfer for ordinary text, link previews, photos and documents. The result lists confirmed destination message addresses in source order. The `partial_transfer` error includes any addresses already confirmed.
- `telegram.message.pin` and `telegram.message.unpin` use the message address. Pins default to silent. Grant `telegram.message.unpinAll` separately. For a topic-only grant, require `topicId` and constrain it to that topic. Subscribe to `telegram.message.pinChanged` to receive native pin changes.
- `telegram.message.setReaction` replaces the bot's reaction on a message. Pass `reaction: {type:"emoji",emoji:"👍"}`, a supported custom emoji, or `reaction: null` to clear it. A successful response means Telegram accepted the request. Subscribe to `telegram.message.reactionChanged` for updates with an actor or `telegram.message.reactionCountsChanged` for counts. Telegram controls which updates the bot receives and can require administrator rights.
- `telegram.message.delete` attempts to delete any message in the verified chat and optional topic, including incoming messages. Telegram decides whether the bot can delete it. The APP confirms the message is gone before reporting success and returns `outcome_unknown` if confirmation is unavailable. Subscribe to `telegram.message.created`, `telegram.message.edited` or `telegram.message.deleted` for chat-scoped updates. When Telegram supplies only a deleted ID, `telegram.message.deletedUnresolved` publishes only `messageId` under a separate event permission.
- Message events carry a short summary. Besides the address, time, sender and a text preview, it can contain, when they apply:

  | Field | Meaning |
  | --- | --- |
  | `media` | `{type, fileName?, emoji?, title?}`; `type` is `photo`, `video`, `animation`, `audio`, `voice`, `videoNote`, `sticker`, `document`, `location`, `liveLocation`, `venue`, `contact`, `poll`, `todo` or `other`. `title` is a venue name or a poll question, cut to 128 characters. |
  | `location` | `{latitude, longitude}` of a location, live location or venue. |
  | `contact` | `{name, userId?}`; the phone number is only in the full message. |
  | `hasButtons` | The message has inline buttons, in its keyboard or in its rich body. |
  | `forwarded` | The message was forwarded. |
  | `command` | A bot command at the start of the text, such as `/start`, without `@bot` and arguments. |
  | `mentionsBot` | The message mentions the bot or replies to it. |

  Read the full message with `telegram.message.get` when the summary is not enough.
- Subscribe to `telegram.callback.received` to handle button clicks. A click reaches only the node that sent the message, see [Events about your own messages](#events-about-your-own-messages). Use `telegram.callback.answer` with the event's `chatId`, `messageId`, `callbackId` and optional `topicId`. Callback IDs expire after 60 seconds or after the APP restarts. The event provides `dataBase64` for binary data and `data` for valid UTF-8.
- `telegram.message.sendDice` sends a Telegram dice roll. The default emoji is 🎲.
- `telegram.message.sendLocation` sends a point (`latitude`, `longitude`, optional `horizontalAccuracy`) or, with `livePeriod`, a live location with optional `heading` and `proximityAlertRadius`. `telegram.message.sendVenue` adds a `title` and an `address`. `telegram.message.sendContact` sends `phoneNumber`, `firstName` and optional `lastName` and `vcard`. All three take optional `buttons` and the usual retry keys.

Use decimal strings for chat IDs. A topic-specific grant requires a `topicId` and fixes its value in method input and event permissions. The bot checks the actual chat and topic before accessing a message or acting on it. Use `topicId: 1` for General in a forum supergroup.

For a send to a topic in a private bot chat, use both `topicId` and `replyToMessageId` from an existing message in that topic. Telegram can return the topic metadata while withholding its original creation message. In that case the bot rejects a send addressed by `topicId` alone.

### Retrying sends

When a `pappai_call` error returns a `callId`, copy the first failed call's ID into `retryOfCallId` and resend the same input. Keep that first ID if the retry also times out. If the MCP response itself can be lost, set a unique `idempotencyKey` before the first attempt and keep it for all retries. A send accepts one of the two fields. Use a fresh call or key for a new message or dice roll. Telegram controls the deduplication window. An `outcome_unknown` result can mean that Telegram accepted the operation and the message ID is still unconfirmed.

## Events about your own messages

The bot remembers for 30 days which pappai node sent each message through it, and adds that node as `owner` to events about the message: `telegram.callback.received`, reactions, edits, pins and deletions. A reply carries `replyToOwner` for the message it answers. Messages sent before 0.2.0 or by Telegram users have no owner.

A button click on a message with an owner is published only to that owner. Other events still reach every subscriber whose permit allows them. To receive events only about your own messages, filter a manifest or handler subscription by the owner field:

```json
{"node": "BOT_ID", "events": {"telegram.message.reactionChanged": {"properties": {"owner": {"const": "YOUR_NODE_ID"}}, "required": ["owner"]}}}
```

Several agents that work through one lease are one owner to the bot: their sessions share the lease's identity. To tell their messages apart, set `tag` on a send to a label of your own, up to 64 letters, digits, `_`, `.`, `:` or `-`. Events about the message carry it as `tag`, and a reply carries `replyToTag`. Subscribe once, before the first send:

```json
{"events": {"telegram.callback.received": {"properties": {"tag": {"const": "agent-7f3a"}}, "required": ["tag"]}}}
```

A tag filters events; it does not hide them. Any session of the same lease can subscribe without the filter. Use separate leases to keep agents apart.

## Polls

Use `telegram.poll.send` with a question and 2–12 distinct options. It sends a single-choice poll, anonymous by default. Use `topicId` and, for private bot topics, `replyToMessageId`. The result includes the message address and an ID for each option. For uncertain sends, use the same retry key as for ordinary messages.

Use `telegram.poll.close` with the returned message address. Grant closing separately from sending. To follow the results, subscribe to `telegram.poll.updated` with an event permit for the same chat and topic. Updates can omit fields and individual options. Match `results[].optionId` to the option IDs returned when sending. Update events carry aggregate counts and never identify voters. The bot keeps a private cache of up to 4,096 poll addresses across restarts for updates without an address.

## Files and streams

- Call `telegram.media.download` with `{chatId,messageId,topicId?,attachmentId?,destinationPath}` and lend `write` on the destination's directory. The APP reports `bytesWritten` after the copy completes.
- Open `telegram.media.stream` as a stream with the same message address and no destination path. Stdout carries raw bytes. A successful call confirms a complete transfer. Specify `attachmentId` when the message contains several supported attachments.
- `telegram.message.sendMedia` takes `media: {type,source}`. A source is `{type:"file",path}` with `read` lent on the path, `{type:"url",url}` for an `https` URL that Telegram downloads itself (up to 5 MB for photos, 20 MB for other files), or `{type:"fileId",fileId}` for a Bot API file_id of this bot whose kind matches `type`. `telegram.message.get` returns a `fileId` for each attachment, so a caller that may read one chat and send to another can resend its files without downloading them. The bot adds no content protection of its own: Telegram decides what may be downloaded, forwarded or resent, and its refusal comes back as `protected_content` or `telegram_forbidden`. To restrict more than Telegram does, put a proxy APP in front of the bot. Supported types are `photo`, `document`, `audio`, `voice`, `video`, `animation`, `videoNote` and `sticker`. Use `telegram.message.sendAlbum` with 2 to 10 compatible `items`. Lend a read on each file source. A call may upload up to 256 MiB of files.
- `telegram.message.sendRich` and `telegram.message.editRich` take `rich: {format,body,attachments?}` with `format` set to `markdown` or `html`. Attach a photo, document, video, animation, audio or voice file by connecting a body reference such as `tg://photo?id=hero` (or `tg://video?id=`, `tg://audio?id=`, `tg://document?id=`) to an entry named `hero`. A source is `{type:"file",path}`, `{type:"url",url}` or `{type:"fileId",fileId}`, as for `sendMedia`. Lend each file path in the top-level `read` list. A public `https` URL can go straight into the body without an attachment: `<img src>`, `<video src>`, `<audio src>`, `<tg-document src>`. A map needs no file: `<tg-map lat="41.9" long="12.5" zoom="14"/>` (HTML only). Contacts, venues, live locations, polls and stickers cannot appear in a rich message; send them as ordinary messages.
- To keep an attachment from the message being edited, use a source of `{type:"message",attachmentId}` in `editRich`. Read IDs from `telegram.message.get`. To use an attachment from another message, use `telegram.message.sendRichFromMessage` or `telegram.message.editRichFromMessage` and provide its `sourceMessage: {chatId,messageId,topicId?}`. The method permit should constrain this source together with the destination. An `editRichFromMessage` attachment source of `{type:"target",attachmentId}` selects an attachment from the message being edited.
- For payloads beyond pappai's call input limit, open `telegram.message.sendStream` or `telegram.message.editStream` with address fields and pass a UTF-8 JSON object with `text`, optional `entities` and optional `buttons` on stdin. The separate `telegram.message.sendRichStream` and `telegram.message.editRichStream` methods take `rich` and optional `buttons`. The call returns a JSON result. The stream accepts up to 256 KiB of input JSON. Telegram's content limits still apply.

Lend the files to the call: `read` and `write` list paths of the caller's own file view.

```json
{
  "node": "TELEGRAM_BOT_APP_ID",
  "method": "telegram.message.sendMedia",
  "input": {
    "chatId": "123456789",
    "media": {"type": "photo", "source": {"type": "file", "path": "/workspace/photos/lighthouse.png"}}
  },
  "read": ["/workspace/photos/lighthouse.png"]
}
```

The source path must be readable and a download directory writable from the caller's file view. From a sandbox shell, `pappai call NODE METHOD JSON --read PATH` lends the same way. Open streaming methods with `pappai call NODE METHOD JSON --stdin --stdout`, or with `pappai_stream_*` from an MCP client.

## Search

Create an APP from `store.json` (`node scripts/manifest.mjs store`) with a read key on the installation directory. The manifest subscribes the process to message creation, edits and deletions. The store APP’s event permissions select the bot APPs, chats and topics to index. Grant `telegram.message.get` on the same addresses for full indexing.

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

Grant `telegram.message.deletedUnresolved` separately if the store should process deletions from the source bot’s common message ID sequence. The event has no chat address. Render the manifest with `--set RETENTION_DAYS=N` to change the default 30-day retention, and reconfigure the APP.

Set `--set DATABASE_PATH=/workspace/data/team-telegram/history.sqlite` to keep the index in an absolute SQLite file. For a path outside the APP's `/tmp`, create a dedicated directory and give the APP a read-write key on it so SQLite can create the database and its journal files. Use a separate database file for each store APP. To move an existing index, stop the APP and copy the database to the new location before reconfiguring it.

By default the index is in the APP's `/tmp/pappai-telegram-store/history.sqlite`, which survives restarts of the APP but not of the controller. On each create or edit event the store reads the current message and indexes its normalized text and filter metadata. It retries temporary read failures and handles Telegram deletions independently of the read result.

Grant `telegram.history.search` on the store APP to readers. A search returns message addresses and searchable metadata. A caller with permission can use `telegram.message.get` on the source bot to read the current message. Revoking the store's event permissions stops new updates in that scope. Existing index entries remain accessible under the store's reader permissions until retention or a received deletion removes them.

Use the source `botAppId` for a search. Add `chatId` or, together with `chatId`, `topicId` to restrict the address. A search without `chatId` requires a permit that allows the wider address. Filters can be combined and `query` is optional. Unquoted words must all match, double quotes select a phrase, and a trailing `*` matches the start of a word. For example, `{"botAppId":"TELEGRAM_BOT_APP_ID","query":"\"release notes\"","attachmentType":"image"}` searches for that phrase in messages with images.

Use `pappai_help` with `features: ["telegram", "telegram.**"]`, `doc: true` and `schema: true` to read the available methods, events and permissions examples on each APP.

## Connect a Codex agent

Use the Codex runner's [Telegram batching example](https://github.com/flinbein/pappai-runner-codex/blob/master/examples/telegram-batched.json) to route incoming messages to named sessions by chat and topic. Set the bot APP ID in the triggers and give the Codex APP event and method permissions for the selected chats. Use the same session key in the typing example. For a bot serving a private topic, preserve the incoming message ID as the reply target.

## Managed buttons for agents

Create an APP from `actions.json` (`node scripts/manifest.mjs actions`) with a read key on the installation directory. Give it these permissions on each bot APP it can use.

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

`RETENTION_DAYS` defaults to 30 whole days from the original message date. Later edits and presses keep the same expiry. Expired buttons stop accepting actions, and the saved rules and history expire together. `DATABASE_PATH` optionally selects an absolute SQLite file; the default is in the APP's `/tmp`. For an external database path, give the APP a read-write key on the database directory so it can also create SQLite journal files. Use a separate database per actions APP. Both values are set with `--set` when rendering the manifest.

## Test

`npm test` exercises the process protocol, session transfer, PFS transport guard, bot identity and session recovery without contacting Telegram.

A live smoke check uses a local JSON file with `api_id`, `api_hash`, and `bot_token` for a disposable bot. Run `node scripts/smoke-session.mjs PATH`. Add `--wait-for-update` to wait for an incoming message after reconnecting.

## Releases

Pull requests run the tests and package the APPs. A push to `master` builds the same archive and publishes it as `@flinbein/pappai-app-telegram`. The workflow run number offsets the patch version, and the workflow stamps that version on every `help` entry in the manifests. Run `npm run stamp` after changing the base version in `package.json`. Rerunning the workflow reuses its version and checks the published archive's integrity if that version already exists.

For the first release, download the `npm-package` artifact from the tested workflow and publish `package.tgz` under the npm scope owner's login. Then configure npm Trusted Publishing for GitHub owner `flinbein`, repository `pappai-app-telegram`, workflow `publish.yml` and direct publishing. Subsequent releases use GitHub's OIDC identity.
