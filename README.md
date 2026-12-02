# pappai-app-telegram

Two pappai process APPs share Telegram authorization. An administrator configures the authorizer with the Telegram API credentials. The bot APP supplies its own bot token and uses the transferred MTProto session for its connection.

## Install

Install Node.js 22 or later and run `npm ci` in the package directory on the pappai host. The pappai process sandbox must be able to read this directory and run Node.js and the installed `pappai` CLI.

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

The bot session is stored in the executor's private `/tmp/pappai-telegram`. Keep the pappai private temporary root backed by a persistent volume to preserve the session across controller replacement. The current bootstrap starts the mtcute update loop. Recovery of update gaps across process restarts is later work.

## Chat

- `telegram.message.created` publishes a bounded plain-text and metadata summary.
- `telegram.message.get` reads an ordinary message by chat ID and message ID.
- `telegram.message.send` sends text and can reply to a message in a verified topic. Text formatting and inline URL and callback buttons are supported. Answering callback queries is later work.

Use decimal strings for chat IDs. A topic-specific grant requires a `topicId` and fixes its value in both method and event permissions. The bot checks the Telegram message's actual chat and topic before returning it or replying. Use `topicId: 1` for General in a forum supergroup.

## Test

`npm test` exercises the process protocol, session transfer, PFS transport guard, bot identity and session recovery without contacting Telegram.

A live smoke check uses a local JSON file with `api_id`, `api_hash`, and `bot_token` for a disposable bot. Run `node scripts/smoke-session.mjs PATH`. Add `--wait-for-update` to wait for an incoming message after reconnecting.

## Releases

Pull requests run the tests and package the APPs. A push to `master` builds the same archive and publishes it as `@flinbein/pappai-app-telegram`. The workflow run number offsets the patch version. Rerunning the workflow reuses its version and checks the published archive's integrity if that version already exists.

For the first release, download the `npm-package` artifact from the tested workflow and publish `package.tgz` under the npm scope owner's login. Then configure npm Trusted Publishing for GitHub owner `flinbein`, repository `pappai-app-telegram`, workflow `publish.yml` and direct publishing. Subsequent releases use GitHub's OIDC identity.
