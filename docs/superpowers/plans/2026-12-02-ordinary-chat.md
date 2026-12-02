# Ordinary chat implementation plan

**Goal** — receive a message through pappai and reply through the public bot APP with topic-scoped permissions.

- [x] Normalize addresses and publish bounded message summaries. Prove normal chat, General, a non-General topic and ambiguous replies.
- [x] Add text send and point lookup to the persistent process. Validate the Telegram chat and topic before returning content or sending a reply.
- [x] Run the SDK and controller tests. Exercise one live send and point read in an authorized direct chat.
- [ ] Observe a live incoming update and reply in a thread-scoped agent flow when a forum fixture is available.
- [ ] Follow with edits, deletions, callbacks and public retry handling.
