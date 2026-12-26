# Show an agent typing in Telegram

Render the manifest with the source agent's node ID, its named session, the Telegram bot APP's node ID and the dialog ID as a decimal string, then configure an APP with it. For a forum destination, add `--set TOPIC_ID=N`; use `1` for the General topic.

```sh
node scripts/manifest.mjs typing --set AGENT_NODE_ID=AGENT_ID --set SESSION='chat:-1000000000642:topic:42' \
  --set BOT_APP_ID=BOT_ID --set CHAT_ID=-1000000000642 --set TOPIC_ID=42 > typing.manifest.json
pappai call TYPING_APP_ID '$.app.configure' @typing.manifest.json
```

Give the typing APP a read key on the installation directory, permission to receive `agent.session.status.updated` from that agent, and permission to call `telegram.chat.setAction` on the bot with the configured destination. Use the actual node IDs, session name, dialog ID, topic ID, and package path in these rules.

```json
[
  {"node":"agent-node-id","events":{"agent.session.status.updated":{"type":"object","required":["session"],"properties":{"session":{"const":"chat:-1000000000642:topic:42"}}}}},
  {"node":"telegram-bot-node-id","methods":{
    "telegram.chat.setAction":{
      "type":"object",
      "required":["chatId","topicId","action"],
      "properties":{
        "chatId":{"const":"-1000000000642"},
        "topicId":{"const":42},
        "action":{"enum":["typing","cancel"]}
      },
      "additionalProperties":false
    }
  }}
]
```

For a chat without a topic, leave out `TOPIC_ID` and remove `topicId` from both the method grant's `required` array and its `properties`. Start the typing APP before the agent begins work. One status transition to `working` sends `typing` immediately, then refreshes it about every four seconds. A transition to `idle` stops refreshes and sends `cancel` after any in-flight call finishes. If the typing APP stops before it can cancel, Telegram expires the last indicator. Render and configure the manifest again to change these values.
