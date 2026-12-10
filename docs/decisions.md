# Decisions

Decisions taken on twake-chat-side-service, oldest first. Append only: a decision that changes gets a new entry that replaces the old one and cites it. Entry format: the `twake-decisions` skill of [linagora/twake-guidelines](https://github.com/linagora/twake-guidelines/blob/main/skills/twake-decisions/SKILL.md).

Categories: UX, UI, Product, Architecture, Infra, Tech.

## 2026-12-10, [Architecture] Meet deliveries land in the call thread of the Chat room

- Decision: when Meet finishes a recording, a transcript or a summary of a call started from a Twake Chat room, it calls `POST /meet/deliveries` of the side service, which posts the link as an `m.notice` in the call thread of that room; an encrypted room gets nothing.
- Decided by: Clément Guyon, Claude Code session, 2026-12-10.
- Why: today only the person who recorded gets the result, by e-mail or in their Drive; the members should find it where they talked.
- Scope: the side service and Meet (`TWAKE_CHAT_SIDE_SERVICE_URL`); Twake Chat shows the notice like any message of the thread.
