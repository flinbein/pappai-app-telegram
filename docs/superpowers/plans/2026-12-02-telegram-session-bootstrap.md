# Telegram session bootstrap implementation plan

**Goal** — install two pappai process APPs and hand an authorized bot session from the shared authorizer to the bot.

- [x] Verify the authorizer uses a bound temporary MTProto key for the login RPC and closes the client before emitting the session. Test input limits and sanitized errors.
- [x] Connect the persistent bot using the transferred session, verify the bot identity and replace private state atomically. Test restart, revoked authorization and explicit reauthorization.
- [x] Validate the file manifests, JSONL status and reauthorization, and the pipe error path in Linux process sandboxes.
- [x] Verify live PFS authorization, transfer over the real pappai pipe, restart without access to the authorizer, and revocation of a separate newly issued test session.
- [ ] Observe a new incoming message after reconnecting. The bounded wait completed without an incoming update.
