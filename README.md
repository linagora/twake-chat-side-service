# twake-chat-side-service

Matrix application service of Twake Chat. It issues the call tokens through
Meet, relays the assistants to twake-harness, serves the public pages of the
rooms open to all, publishes the activity of the rooms for the platform and
keeps the bot accounts people make for their AI agents.
Deploying it: [docs/deploy.md](docs/deploy.md).

## Bots

A bot gets its AGENT token (`POST /bots/<userId>/agent`) only once it has a key
backup and a master cross-signing key; the service then records both and the
AGENT device. Every 60 s it compares each such bot with that record, through
the Matrix API alone: a changed master key (`identity_changed`), a changed or
missing backup (`backup_changed`) or a device that is neither SUPERVISION nor
the recorded AGENT (`unknown_device`) suspends the bot, deleting its AGENT and
unknown devices. `GET /bots` then lists it with `status: "suspended"` and
`suspendedReason`; a new AGENT token, once it is ready again, reactivates it.

`POST /bots/<userId>/supervision` logs in one more SUPERVISION_ device for
another browser of the owner and answers its token, even for a suspended bot.
The service records up to 5 of them per bot (the oldest is deleted from the
homeserver, then forgotten) and the pass takes them for known devices.

An owner can limit a bot to some rooms. The Synapse module sends the rooms of
each bot (`POST /_twake/bots/scope-changed`, with the `hs_token`); the service
stores them and makes the bot leave every room it is in outside them, as the
bot through its application service. The same pass re-applies the stored limits.

## Development

Needs Node 24 and a Postgres for the tests (`TEST_DATABASE_URL`, by default
`postgres://postgres:postgres@localhost:5432/postgres`).

```sh
npm ci
npm run check   # lint, format, type check, tests, build
npm run dev     # reads .env, see docs/deploy.md for the variables
```
