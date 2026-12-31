# Decisions

Decisions taken on twake-chat-side-service, oldest first. Append only: a decision that changes gets a new entry that replaces the old one and cites it. Entry format: the `twake-decisions` skill of [linagora/twake-guidelines](https://github.com/linagora/twake-guidelines/blob/main/skills/twake-decisions/SKILL.md).

Categories: UX, UI, Product, Architecture, Infra, Tech.

## 2026-12-10, [Architecture] Meet deliveries land in the call thread of the Chat room

- Decision: when Meet finishes a recording, a transcript or a summary of a call started from a Twake Chat room, it calls `POST /meet/deliveries` of the side service, which posts the link as an `m.notice` in the call thread of that room; an encrypted room gets nothing.
- Decided by: Clément Guyon, Claude Code session, 2026-12-10.
- Why: today only the person who recorded gets the result, by e-mail or in their Drive; the members should find it where they talked.
- Scope: the side service and Meet (`TWAKE_CHAT_SIDE_SERVICE_URL`); Twake Chat shows the notice like any message of the thread.

## 2026-12-17, [Architecture] A bot owner is the SSO username, not the email

- Decision: the owner of a bot is the `preferred_username` of the Chat SSO token, confirmed by one directory entry with that uid; the bots refuse `LDAP_UID_ATTRIBUTE=mail`.
- Decided by: Clément Guyon, Claude Code session, 2026-12-17.
- Why: on dev the email of the Chat SSO token (cguyon@space.twake-dev...) is not the LDAP mail, so every owner got 403; Synapse maps the localpart from `preferred_username`, so the service must too.
- Scope: the bot routes of the side service (`/bots`), its directory and its deployment (`LDAP_UID_ATTRIBUTE`, the `profile` scope of the Chat client).

## 2026-12-17, [Architecture] A bot leaves the rooms outside its owner's scope, by its application service

- Decision: the Synapse module posts the scope of each bot of an owner (`{ "<bot>": { rooms: [ids] } }`, from the owner's account data) to `POST /_twake/bots/scope-changed` with the `hs_token`; the side service stores it, and makes the bot leave each room of `joined_rooms` outside it, as the bot through its application service. The 60 s pass applies the stored scopes again.
- Decided by: Clément Guyon, Claude Code session, 2026-12-17.
- Why: Synapse has no private API to evict a member from the module, while the application service may act as its bot with the Matrix API alone; D956 of twake-space-chat.
- Scope: the side service (bots store, hook, pass) and the Synapse module of the bots; no new variable.

## 2026-12-18, [Architecture] An owner pins a bot's supervision from any browser

- Decision: `POST /bots/<userId>/supervision` logs in a new `SUPERVISION_` device for the owner, who may call it from any browser, also for a suspended bot; the store keeps the last 5 ids per bot and the watch takes them for known devices. The oldest is deleted from the homeserver before it is forgotten.
- Decided by: Clément Guyon, Claude Code session, 2026-12-18.
- Why: the SUPERVISION token was given once, at creation, to one browser; D958 of twake-space-chat needs it from any other. A device the store forgot but the homeserver kept would suspend the bot, hence the deletion first.
- Risk: up to 5 extra supervision devices per bot, all issued by the side service to the SSO owner. Two simultaneous calls may leave an unrecorded device, so the watch suspends the bot until a new token.
- Scope: the bots routes, store and pass of the side service; no new variable.

## 2026-12-31, [Architecture] The activity tells the people of the homeserver's organization only

- Decision: with `ACTIVITY_ORGANIZATION`, the activity tells and names the people whose directory entry holds that organization only; without it, the people without an organization only. An entry without the attribute, or of another organization, is skipped with a warning that names no one.
- Decided by: Claude Code orchestrator session, to be confirmed by Crash-- (CTO), 2026-12-31.
- Why: each organization has its own homeserver and side service; a subscriber must only get the events of their own organization, whatever a directory entry says.
- Scope: the activity of the side service and its deployment (`ACTIVITY_ORGANIZATION`, set by the control plane of the tenants).
