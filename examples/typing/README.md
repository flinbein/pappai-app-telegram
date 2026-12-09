# Show an agent typing in Telegram

Create a process APP and select the `main` configuration from `examples/typing/manifest.json` in the installed Telegram package. Set `agentId` to the source agent's node ID, set `session` to that agent's named session, and set `botId` to the Telegram bot APP's node ID. Set `chatId` to the Telegram dialog ID as a decimal string. For a forum destination, set `topicId` to the topic's integer ID. Use `1` for the General topic.

Give the typing APP read access to its installation directory, permission to receive `agent.session.status.updated` from that agent, and permission to call `telegram.chat.setAction` on the bot with the configured destination. Use the actual node IDs, session name, dialog ID, topic ID, and package path in these rules.

```json
[
  {"read":"/workspace/node_modules/@flinbein/pappai-app-telegram"},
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

For a chat without a topic, leave the option empty and remove `topicId` from both the method grant's `required` array and its `properties`. Start the typing APP before the agent begins work. One status transition to `working` sends `typing` immediately, then refreshes it about every four seconds. A transition to `idle` stops refreshes and sends `cancel` after any in-flight call finishes. If the typing APP stops before it can cancel, Telegram expires the last indicator. Restart the typing APP after changing its options.
