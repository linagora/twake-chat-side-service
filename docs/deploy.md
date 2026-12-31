# Deploying

The service is the side service of Twake Chat: the MatrixRTC token service of
its calls, the relay of its assistants to twake-harness (see
[Assistants](#assistants)), and the public web pages of its rooms open to all
(see [Public pages](#public-pages)), and the bot accounts people make for their
AI agents (see [Bots](#bots)). The client finds it in the client well-known and
calls `POST /sfu/get` on it directly, with an OpenID token of its homeserver.
The service checks the token and the membership with the homeserver, then asks
Meet for the LiveKit token, in the Meet room of the Matrix room.

```mermaid
sequenceDiagram
    participant C as Twake Chat
    participant V as Twake Chat side service
    participant S as Synapse
    participant L as LDAP
    participant M as Meet
    C->>V: POST /sfu/get {room, openid_token, device_id}
    V->>S: openid/userinfo (who the token stands for)
    V->>S: is_joined, power levels, display name (as_token)
    V->>L: email and Twake instance of the user
    V->>M: Meet room of the Matrix room (created once), then its livekit-token
    V-->>C: {url, jwt}
```

The service refuses, before it asks Meet:

- a user of another homeserver (403 `M_FORBIDDEN`);
- an OpenID token the homeserver rejects (401 `M_UNKNOWN_TOKEN`);
- a user who is not joined to the room (403 `M_FORBIDDEN`);
- a user without a single email in the directory (403 `M_FORBIDDEN`).

Meet refusing to act for the user (domain not allowed, no account) answers 403
`M_FORBIDDEN`. A failure of the homeserver, the directory, Postgres or Meet
answers 502, and so does a request still pending after 14 seconds (Twake Chat
gives up after 15). Moderators of the room (power level 50 or more, or a
creator from room version 12) join as `administrator` of the Meet room, the
others as `member`. The LiveKit identity is `@user:server:device`.

## Image

`ghcr.io/linagora/twake-chat-side-service`, tagged `latest` from `main`
and `X.Y.Z` from each release tag `vX.Y.Z`. Node 24; it runs as uid 1000 and
works on a read-only root filesystem, and listens on port 8080. It logs JSON
lines with
[`@linagora/twake-node-telemetry`](https://github.com/linagora/twake-libs/tree/%40linagora/twake-node-telemetry%401.1.0/packages/twake-node-telemetry):
`service`, the level as text and an ISO `time` on every line, secrets and the
`email` key masked. It logs one line per refused token and per failure. It
starts with `node --import ./dist/instrument.js dist/main.js`: a command
override must keep the `--import`, or Sentry gets nothing.

## Routes

- `POST /sfu/get`: public, reached by browsers of any origin (CORS `*`; the
  credentials are in the body). Expose it over HTTPS. It has no rate limit of
  its own: set one at the ingress if needed.
- `GET`/`PUT /assistants/me`, `PUT /assistants/me/home`,
  `POST /assistants/me/recover`, `GET`/`PUT /assistants/me/suggestions`:
  public as well, with a rate limit per user and replica (see
  [Assistants](#assistants)). The service checks the token with Synapse before
  that limit: set a limit per IP at the ingress too.
- `GET`/`POST /bots`, `PUT /bots/<userId>/name`, `POST`/`DELETE
  /bots/<userId>/agent`, `POST /bots/<userId>/supervision`, `DELETE /bots/<userId>`: the bot accounts of a person,
  with their Twake SSO access token (see [Bots](#bots)), with the same rate
  limit as the assistants, and a limit per address before the SSO is asked. Served with the `BOTS_*` variables only, else 404.
- `POST /_twake/bots/owner-deactivated`: sent by the Synapse module of the bots
  alone, with the `hs_token` of the registration of the bots. The ingress must
  not route `/_twake/` to the outside.
- `POST /_twake/bots/scope-changed`: sent by the same module, same token, with
  the rooms an owner limits each bot to; the bots leave the others (see
  [Bots](#bots)).
- `GET /b/<ref>`, `GET /b/<ref>/media/<server>/<id>`, `GET /sitemap.xml`,
  `GET /robots.txt`: the public pages, for visitors and crawlers without any
  credential (see [Public pages](#public-pages)). They have no rate limit of
  their own and a request may cost several reads of Synapse: a limit per IP at
  the ingress is required before they are exposed.
- `POST /analytics/server-stats/<token>`: the usage stats of Synapse, without
  OpenID (see [Analytics](#analytics)), and `POST /analytics/server-stats/<token>/clients`,
  the active devices per Matrix client (see [Synapse usage stats](#synapse-usage-stats)).
- `POST /activity/events` (and its former name `/analytics/events`, which
  content blockers drop): the product analytics of Twake Chat (see
  [Analytics](#analytics)), with the OpenID token like the routes above.
- `GET /features`: whether Twake Chat offers the Scribe to the user (see
  [Scribe](#scribe)), with the OpenID token like the routes above.
- `PUT /_matrix/app/v1/transactions/<txnId>`: the events of the rooms, sent by
  Synapse alone with the `hs_token` (see [Activity](#activity)). Served with
  `HS_TOKEN` only. It shares the port of the public routes: the ingress must
  not route `/_matrix/app/` to the service.
- `POST /meet/deliveries`: what Meet produces after a call, sent by Meet alone
  with `Authorization: Bearer <MEET_DELIVERIES_SECRET>`. Body: `meet_room_id`,
  `kind` (`recording`, `transcript` or `summary`), `title`, `url` (http or
  https), and an optional `preview`. The service posts a notice in the thread
  of the latest call of the Matrix room (the message marked
  `app.twake.chat.call_thread`, whatever its age), or in the room when it has
  no such thread. Answers `200 {event_id}`, `204` and nothing posted in an
  encrypted room, `404` for a Meet room no Matrix room owns, `401` for a wrong
  secret, `502` when the homeserver fails or refuses. The service account
  must be in the room: a refusal is logged with the room id, never worked
  around. Served with `MEET_DELIVERIES_SECRET` only, else 404. A delivery
  sent again is one message (transaction id from room, kind and link).
- Liveness: `GET /health/live`.
- Readiness: `GET /health/ready`, 503 while Postgres does not answer within
  2 seconds.

## Environment

All required unless a default is given.

- `AS_TOKEN`: the `as_token` of the registration.
- `MATRIX_HOMESERVER_URL`: a listener of Synapse with the `client` resource and
  the `federation` or `openid` one (for `/_matrix/federation/v1/openid/userinfo`),
  for example `http://synapse:8008`.
- `MATRIX_SERVER_NAME`: the server name of the homeserver, whose users only
  are served.
- `DATABASE_URL`: the Postgres database, for example
  `postgres://chat_side_service:secret@postgresql:5432/chat_side_service`.
- `MEET_URL`: Meet, for example `https://meet.example.com`.
- `MEET_CLIENT_ID`, `MEET_CLIENT_SECRET`: the application of the service in
  Meet.
- `MEET_SERVICE_ACCOUNT_EMAIL`: the owner of the Meet rooms of the calls.
- `LDAP_URL`, `LDAP_BASE`: the directory, and where its users are.
- `LDAP_BIND_DN`, `LDAP_BIND_PASSWORD`: a bind that may read `mail`,
  `twakeWorkspaceUrl` and `workspaceUrl`, and for the
  [activity](#activity) `entryUUID` and the organization attribute, anonymous
  when unset. The password is required with a DN.
- `LDAP_ORG_ATTRIBUTE` (optional): the attribute that holds the id of the
  organization of the user, read with the directory entry. It becomes the
  `twakeorg` of the [activity](#activity), which needs it wherever people
  belong to an organization; the analytics no longer use it.
- `LDAP_UID_ATTRIBUTE`: the attribute that gives the Matrix localpart (see
  [LDAP](#ldap)), `uid` by default. `mail` means the local part of the email,
  and the bots refuse it (see [Bots](#bots)).
- `AMQP_URL` (optional, secret): the RabbitMQ of the platform, for
  example `amqp://user:secret@rabbitmq:5672`. Without it, the analytics route
  answers 202 and publishes nothing.
- `HS_TOKEN` (optional, secret): the `hs_token` of the registration, to receive
  the events of Synapse and publish the [activity](#activity). It needs
  `AMQP_URL`. Without it, the transactions route answers 404.
- `MEET_DELIVERIES_SECRET` (optional, secret): the shared secret Meet sends to
  `POST /meet/deliveries`. Without it, that route answers 404.
- `ACTIVITY_EXCHANGE`: the exchange of the activity, `activity` by default.
- `ACTIVITY_ORGANIZATION` (optional): the organization of the homeserver, the
  only one whose people the [activity](#activity) tells. It needs
  `LDAP_ORG_ATTRIBUTE`. Unset, the activity tells the people without an
  organization only: with `LDAP_ORG_ATTRIBUTE`, an entry that holds an
  organization is no longer told.
- `BILLING_AMQP_URL` (optional, secret): the RabbitMQ of the Cloudery. With
  it, the Scribe follows the plan of each user; without it, every user gets
  the Scribe (see [Scribe](#scribe)).
- `ASSISTANTS_URL`, `ASSISTANTS_TOKEN_URL`, `ASSISTANTS_CLIENT_ID`,
  `ASSISTANTS_CLIENT_SECRET`: all four or none, to serve the assistants (see
  [Assistants](#assistants)). Without them, the assistant routes answer 404.
- `ASSISTANTS_SCOPE`: the scope of the client credentials request, `openid` by
  default (LemonLDAP-NG refuses a request without one).
- `ASSISTANTS_REQUESTS_PER_MINUTE`: the assistant calls a user may make per
  minute and replica, 60 by default.
- `ANALYTICS_BATCHES_PER_MINUTE`: the analytics batches a user may send per
  minute and replica, 60 by default. Twake Chat sends at most one every 5 seconds per
  open tab, and one when a tab is hidden.
- `SERVER_STATS_TOKEN` (optional, secret): the secret in the path of
  `POST /analytics/server-stats/<token>`, where Synapse reports its usage (see
  [Analytics](#analytics)). Without it, that route answers 404.
- `PUBLIC_PAGES_URL`, `CHAT_URL`: both or none, to serve the public pages: the
  public address of this service, for the links of the pages and the sitemap,
  and the address of Twake Chat, where « React in Twake Chat » opens the room.
  Without them, those routes answer 404.
- `BOTS_AS_TOKEN`, `BOTS_HS_TOKEN` (secret), `SSO_ISSUER_URL`, `SSO_CLIENT_ID`,
  `SSO_CLIENT_SECRET` (secret), `SSO_BOT_CLIENT_IDS`: all six or none, to serve
  the bots (see [Bots](#bots)): the `as_token` and the `hs_token` of the second
  registration, the issuer of the Twake SSO (for example
  `https://auth.example.com`), the OIDC client of this service, which the SSO
  must allow to introspect tokens (RFC 7662, `client_secret_basic`), and the
  client ids of the apps whose tokens may call, comma separated:
  `SSO_BOT_CLIENT_IDS` is Twake Chat's client id. A token issued to another
  client, or not active, is refused. Without them, the bot routes answer 404.
  The owner of a bot is the `preferred_username` of that token (userinfo, so
  the token needs the `profile` scope).
- `BOTS_SENDER_LOCALPART`: the `sender_localpart` of that registration,
  `_twake_bots` by default.
- `TRUST_PROXY_HOPS`: how many proxies in front of the service set
  `X-Forwarded-For`, 0 by default. Behind the ingress set it (1 for one
  ingress): the limit per address of the bot routes counts the address that
  header gives, and with 0 it would count the ingress alone.
- `HTTP_HOST`, `HTTP_PORT`: `0.0.0.0` and 8080 by default.
- `LOG_LEVEL`: `info` by default.
- `SENTRY_DSN` (optional, secret) and `SENTRY_ENVIRONMENT` (optional): every
  `error` and `fatal` line becomes a Sentry event, with the release
  `twake-chat-side-service@<version>` and the tag `service`, and without request
  data (headers, bodies, query strings, database parameters). On an unhandled
  promise rejection, Sentry reports it and the process exits with code 1.
  Without `SENTRY_DSN`, nothing is sent.

Each request to Synapse or Meet gives up after 5 seconds, and so does each step
with the directory (connection, bind, search). The token request as a whole
answers within 14 seconds.

## Well-known

The client well-known (`/.well-known/matrix/client`) names the service under
three keys, with the same URL:

- `livekit_base_url`: the one Twake Chat reads for the calls (the Flutter
  client reads only this one, the React client reads both);
- `livekit_service_url`: the one of the MatrixRTC clients of Element;
- `side_service.base_url` of the `app.twake.chat` object: the one Twake Chat
  reads for the assistants and the analytics (it falls back to the former
  `assistants.base_url`). Without either, Twake Chat shows no assistant and
  sends no analytics.

```json
{
  "org.matrix.msc4143.rtc_foci": [
    {
      "type": "livekit",
      "livekit_base_url": "https://chat-side.example.com",
      "livekit_service_url": "https://chat-side.example.com"
    }
  ],
  "app.twake.chat": {
    "side_service": { "base_url": "https://chat-side.example.com" }
  }
}
```

## Meet

- The external API on (`EXTERNAL_API_ENABLED`, `APPLICATION_ENABLED`), with
  the `livekit-token/` route of the rooms
  ([linto-ai/meet#6](https://github.com/linto-ai/meet/pull/6)).
- An application with the scopes `rooms:create` and `rooms:livekit_token`.
  When it has allowed domains, they must hold the domain of every user and of
  the service account.
- `APPLICATION_ALLOW_USER_CREATION`, so that a user who never signed in to
  Meet gets an account from their email.
- The route of linto-ai/meet#6 at `e1502eb9` ignores `twake_instance`. Until
  Meet stores it, Meet knows no Drive for a user who never signed in to it,
  so their recordings and transcripts are not delivered there.
- Meet hands the LiveKit tokens of a room to the application that created it
  only. Changing `MEET_CLIENT_ID` makes each Matrix room get a new Meet room at
  its next call.

## Assistants

The service relays the assistant of the user to the provisioning API of
twake-harness, which owns the assistants as its application service. It reaches
the harness through APISIX inside the cluster, never the browser, with a token
of its own OIDC client.

```mermaid
sequenceDiagram
    participant C as Twake Chat
    participant V as Twake Chat side service
    participant S as Synapse
    participant O as LemonLDAP
    participant A as APISIX (in cluster)
    participant H as twake-harness
    C->>V: PUT /assistants/me (Bearer OpenID token, x-matrix-server-name)
    V->>S: openid/userinfo (who the token stands for)
    V->>O: client credentials token (kept until it nearly expires)
    V->>A: PUT /b2b/agents/v1/provisioning/assistants/{user}
    A->>H: same request
    H-->>V: {userId, deviceId, masterKey}
    V-->>C: {userId, deviceId, masterKey}
```

- The client sends its OpenID token in `Authorization: Bearer` and the server
  that issued it in `x-matrix-server-name`. The owner is always the user of the
  token; the routes take no other.
- The service answers what the harness answers, `Retry-After` included: a 503
  while the assistant is not ready, which the client asks again. A refusal
  keeps the `error` of the harness and gains an `errcode`:
  `APP.TWAKE.BOT_NOT_FOUND` for `no assistant`, `APP.TWAKE.BOT_RECOVERY_NEEDED`
  for `recovery_needed`, `M_UNKNOWN` for the other failures of its API. The
  `M_` prefix belongs to the Matrix spec: a code of our own is namespaced. Any other answer, such as a route missing
  at APISIX, is logged and answers 502.
- A 401 or a 403 of the harness concerns the token of the service, never the
  user's: the service asks a new token once on a 401, then answers 502. Its own
  401 means the homeserver rejected the OpenID token.
- More than `ASSISTANTS_REQUESTS_PER_MINUTE` calls of a user in a minute answer
  429 `M_LIMIT_EXCEEDED` with a `Retry-After`. The count and the token are kept
  by each replica, unshared.
- A failure of the homeserver, LemonLDAP or the harness answers 502. The
  harness gets 12 seconds per call, since `/home` waits for the assistant to
  join the room. A request still pending after 14 seconds answers 503 with
  `Retry-After: 5`, which the client asks again.

To serve them:

- `ASSISTANTS_URL`: the harness through APISIX, before its `/v1` routes, for
  example `http://apisix-gateway.apisix.svc.cluster.local/b2b/agents`. On its
  route `b2b-agents-api` (`/b2b/agents/v1/*`, the prefix stripped), APISIX
  adds the shared secret of the harness itself, checks the token with the JWKS
  of LemonLDAP-NG, and admits the pods of the cluster only: the service runs in
  one.
- An OIDC client of the service in LemonLDAP-NG, confidential, with the client
  credentials grant, as the tenant ToM's client `tom-<tenant>` that the harness
  already admits. Its access tokens must carry the issuer and the audience the
  harness expects (`AUTH_ISSUER`, `AUTH_AUDIENCE`). `ASSISTANTS_TOKEN_URL` is
  the token endpoint of LemonLDAP-NG, for example
  `https://auth.example.com/oauth2/token`.
- Its client id in `PROVISIONER_CLIENT_IDS` of the harness, which admits the
  provisioners by the subject of their token.
- The network: the service reaches APISIX and the token endpoint.

## Analytics

`POST /activity/events` (or `/analytics/events`, kept for the clients already
deployed; EasyPrivacy blocks `/analytics/event`) takes the batches of events that Twake Chat collects
(`{ app, version, visit?, platform?, events: [{ name, properties, view?, at }] }`, at most 200
events; `platform` is `web`, `desktop` or `mobile`, `web` when missing or unknown; the precise system goes in the event properties, e.g. `os`) and publishes each as a CloudEvent `com.twake.chat.user.active.v1` on
the `user-activity` exchange, where twake-user-activity forwards it to PostHog.

- The browser decides on the consent: the service cannot read the account data
  and publishes whatever an authenticated user sends. Twake Chat sends nothing
  without the consent of the user.
- The user is the one of the OpenID token (`Authorization: Bearer` and
  `x-matrix-server-name`, a 401 otherwise). A body that is no object with an `events` array of 200 at most answers 400; a
  bad event (name, date) is dropped alone and the others published, with one
  warning that counts them.
  Otherwise the answer is 202 at once: the broker is never
  waited for, and a failed publish is logged and lost, as the bridge allows.
- More than `ANALYTICS_BATCHES_PER_MINUTE` batches of a user in a minute answer
  429 with `Retry-After`; Twake Chat drops that batch.
- While the broker lags, at most 1000 events wait per replica; the others are
  dropped and counted in one warning a minute (`dropped`), even if the broker
  never comes back.
- The events are anonymous: the OpenID token only proves the caller and sets
  the rate limit. The CloudEvent carries no `twakeactor`, `twakeactorid`,
  `twakeorg` nor any value derived from the user, and no LDAP lookup is made.
  The `bot_` and `hermes_` accounts publish nothing.
- Properties keep the flat values (text cut to 200 characters, number, boolean,
  null) and drop the nested ones; `view` and the version of the app join them as
  `view` and `appVersion`, then `deployment`, the homeserver name, set by the
  service last so that it wins. An event older than 24 hours or more than 5
  minutes ahead is dropped.
- `visit`, a random UUID v4 of the body, the same in every tab of one browser
  visit, goes to `data.visit`: twake-user-activity uses it as the PostHog
  `distinct_id`, so funnels hold within a visit and nothing links two visits.
  Another value is ignored, never a 400.
- twake-user-activity 0.2.0 forwards `data.properties` to PostHog; an older
  bridge drops them.
- The exchange is declared as a durable topic exchange, as the bridge does, at
  the first publish. The bridge must have started once, or the exchange routes
  to no queue. Readiness does not depend on the broker.

## Scribe

`GET /features` answers `{ "scribe": true | false }` to the user of the OpenID
token (`Authorization: Bearer` and `x-matrix-server-name`, a 401 otherwise).
Twake Chat shows the Scribe only when its own `SCRIBE_ENABLED` is on and this
answer is `true`.

- Without `BILLING_AMQP_URL`, the answer is `true` for every user, and nothing
  is consumed.
- With `BILLING_AMQP_URL`, the service reads the `mail` of the user in
  LDAP, then the plan of that email, else the plan of its domain. A user
  without a single `mail`, or whose plan and domain are unknown, gets `false`.
  A directory that fails answers 502.
- The plans come from the `billing` exchange of the Cloudery, on the quorum
  queue `twake-chat-side-service.billing`, bound to `subscription.changed`
  (a user, by `internalEmail`) and `domain.subscription.changed` (an
  organization, by `domain`). `features.ai.scribe` turns it on, `features`
  without `ai` turns it off, and a message without `features` changes nothing.
  Messages are handled one at a time, so an older plan never overwrites a
  newer one. A message it cannot read goes at once, through the exchange
  `twake-chat-side-service.dlx`, to `twake-chat-side-service.billing.dlq`.
- The RabbitMQ user of `BILLING_AMQP_URL` needs to read the `billing`
  exchange (the service checks it exists, never declares it), and to configure,
  write and read `twake-chat-side-service.billing*` and
  `twake-chat-side-service.dlx*`.
- The service starts even when the broker is down: it answers from the last
  plans it stored and keeps reconnecting until the broker is back. The plans of the users and
  organizations that changed before the first start arrive only when the
  Cloudery publishes them again.

## Activity

With `HS_TOKEN`, `AMQP_URL` and a `url` in the registration, Synapse sends the
service the events of every room a user of the homeserver is in, and the
service tells the platform about them: CloudEvents on the `activity` exchange,
which twake-webhook-gateway forwards to the webhooks people subscribed, such
as the triggers of n8n.

- `com.twake.chat.message.created.v1`: a message (`m.room.message`) in a direct
  conversation. The room counts two joined members, and one of them, on this
  homeserver, holds it in `m.direct`, as Twake Chat does for a direct
  conversation. The recipient is the other person.
- `com.twake.chat.message.mentioned.v1`: a message that mentions people in
  `m.mentions.user_ids`, in any room. The recipients are the mentioned members
  of the room, the first 50. « @room » tells no one, and neither does a client
  that fills no `m.mentions`: the text of a message is never read.
- An event carries ids only: the Matrix event as `data.object` (`type`
  `message`), its room as the `container` (`kind` `direct` or `room`), the
  sender as `twakeactorid` and the recipients, each with its `uuid` and its
  `reason` (`direct` or `mentioned`). Never the text, a name or an address. A
  subscriber reads the message from Synapse with its own token.
- People are named by the `entryUUID` of their directory entry. A user of
  another homeserver, or one without an entry or whose `entryUUID` the bind
  cannot read, is no recipient: without any, nothing is published, and no
  error says so.
- An event belongs to one organization (`LDAP_ORG_ATTRIBUTE`, none for the
  people without one), as the gateway only matches a subscription of the
  organization of the event. The attribute must hold, in a single value, what
  the SSO puts in the `org_id` claim the gateway reads. Otherwise the events
  match no subscription, and no error says so.
- The service tells the people of the organization of its homeserver only,
  `ACTIVITY_ORGANIZATION`, and without it the people without an organization
  only. Anyone else is no recipient, nor named as the sender, and the service
  logs a warning that names no one.
- The gateway also delivers an event to its sender: a subscriber tells a
  mention it made by `twakeactorid`.
- Not published: an encrypted message (the service cannot tell a message from
  an edit or a mention), an edit, a request of device verification, a message
  sent from another homeserver, a message sent to a direct conversation before
  the other person joined it, and anything else that happens in a room.
- The id of an event is derived from the Matrix event, its type and its
  organization: an event Synapse sends twice is published under the same id,
  which the consumers deduplicate on.
- Synapse sends a transaction again until it is answered 200, later each time
  and for as long as it takes, and sends nothing else meanwhile. The service
  answers 502 for what ends by itself only: a failure of the homeserver (an
  error, no answer, its `as_token` refused), of the directory or of the
  broker. No event is lost then, and Synapse keeps them while the service is
  down. A request the homeserver refuses (a room or a user it does not know)
  and an event the service fails on for any other reason are skipped, the
  latter with an `event skipped` error in the logs.
- With a `url` in the registration and no `HS_TOKEN`, the service answers 404
  to every transaction, which Synapse keeps and sends again without end: set
  both or none.
- Each replica remembers the members of a room, `m.direct` of a user for a
  minute, and a directory entry for 10 minutes. The replica that receives a
  membership forgets the members of the room and the `m.direct` of its people
  at once; the others only after the minute. So for up to a minute, a room
  just made direct may not count, and someone who just left a room may still
  be told of a mention.
- The broker user must be allowed to publish on the exchange, which is
  declared as a durable topic exchange at the first publish. The gateway must
  have started once, or the exchange routes to no queue and the events are
  lost. The gateway needs `"chat":{"source":"twake://chat"}` in its
  `PUBLISHERS`.

## Public pages

A room has a read-only web page at `/b/<slug>` (its local alias) or
`/b/<room id>` when anyone may read its history (`world_readable`) and join
it (`public`), it is not encrypted, not a space, its owner turned the page on
(`app.twake.chat.public_page`), and it is in the room directory. Any other
answers 404. Decided in D388 and D398 of the decision log of Twake Chat.

- The service reads the rooms as its own account (`sender_localpart`), never on
  behalf of a user. The registration has no `rooms` namespace, so Synapse
  serves it only what it serves anyone outside the room, event by event.
- A page shows the 30 latest posts with the reactions of members, and the media
  it shows only, up to 50 MiB each. It sends no script and keeps no state: each
  replica keeps a page a minute and the sitemap five minutes.
- The colours of the pages are the Twake palette of `@linagora/twake-css`,
  light or dark as the visitor's system asks, and the colour the owner chose
  for the room. Their stylesheet is `/b/assets/page.css?v=<version>`, kept a
  year by caches: a CDN in front must keep the query string in its cache key.
- Pages and media answer with `cache-control: public, max-age=60`. A page
  turned off is still served for up to a minute by each replica, and a shared
  cache (a CDN) may keep it the `max-age` more.
- Each page names its one address in `<link rel="canonical">`. A link to it
  encoded twice (`%253A` for `:`) is redirected there (301); a proxy in front
  may hand the path on decoded or not, both answer.
- The sitemap lists the rooms of the directory that pass the same checks.
- Twake Chat links to the pages with its own `PUBLIC_PAGES_URL`, set to the
  same address. D388 has it publish a room in the directory as its owner turns
  the page on: the `room_list_publication_rules` of Synapse must let users
  publish.

## LDAP

One entry per Matrix user, found under `LDAP_BASE` by one search on
`LDAP_UID_ATTRIBUTE`, with no other try. The attribute gives the localpart.
With `mail`, the localpart is the local part of the email, at any domain. Set
it for each deployment: `mail` on tenants, where the homeserver names users
after their email, and `uid` where it uses the username. The bots refuse
`mail`: the service does not start with it. One entry is the
user; none or several, nobody. `twakeWorkspaceUrl` (or the older
`workspaceUrl`) goes to Meet as `twake_instance` when present.

## Bots

A bot gets its AGENT token (`POST /bots/<userId>/agent`) only once it has a key
backup and a master cross-signing key; the service then records both and the
AGENT device. Every 60 s it compares each such bot with that record, through
the Matrix API alone: a changed master key (`identity_changed`), a changed or
missing backup (`backup_changed`) or a device that is neither SUPERVISION nor
the recorded AGENT (`unknown_device`) suspends the bot, deleting its AGENT and
unknown devices. `GET /bots` then lists it with `status: "suspended"` and
`suspendedReason`; a new AGENT token, once it is ready again, reactivates it.

`POST /bots/<userId>/supervision` logs in a new `SUPERVISION_` + 8 characters
device and answers 201 `{ accessToken, deviceId }`; no token is stored. At most
5 such devices are recorded per bot: from the sixth, the oldest is deleted from
the homeserver, then forgotten (a failed deletion fails the call, 502). The
pass takes a recorded one for a known device, also on a suspended bot.

`POST /bots/<userId>/agent` checks the bot the same way first, and answers 409:

- `APP.TWAKE.BOT_IDENTITY_NOT_READY`: the bot has no key backup or master key
  yet; ask again once its identity is ready.
- `APP.TWAKE.BOT_SUSPENDED`: the bot drifted from its record. It is suspended
  now, the reason (`identity_changed`, `backup_changed`, `unknown_device`) is in
  the message of the body, and no token is given. Ask again for a new token
  once the bot is ready, which reactivates it.

The same pass asks the Synapse module (`POST /_twake/bots/deactivated-owners`,
with the `hs_token`) which owners of bots are deactivated, and deletes every bot
of each: the hook `owner-deactivated` is only the fast path, this sweep catches
the owners it missed. A failure is logged and the next pass tries again.

The pass also applies the stored room limits again: each limited bot leaves the
rooms it is in outside its list (`GET /joined_rooms` and `POST
/rooms/<id>/leave` as the bot, with the `as_token`), so a leave that failed or a
room joined since is caught.

Nothing is watched without the `BOTS_*` variables.

The owner of a bot is the `preferred_username` of the Chat SSO token (read from
userinfo, so the token needs the `profile` scope). It must be the Matrix
localpart Synapse maps from it, and the directory must hold exactly one entry
whose `LDAP_UID_ATTRIBUTE` is that localpart, else the owner gets 403. The
bots refuse `LDAP_UID_ATTRIBUTE=mail` (any case): a username equal to another
person's email local part would own that person's bots.

## Postgres

A database of its own. The service creates its tables, `call_rooms` (the Meet
room of each Matrix room), `bots` and `bots_control` (see [Bots](#bots)), at
startup, so its user needs the right
to create tables. It exits when the database cannot be reached at startup.
Several replicas can share the database.

## Synapse

Synapse 1.160 or later. Copy
[`registration.example.yaml`](../registration.example.yaml), fill in the
`as_token` and any secret as `hs_token`, and list the file in
`app_service_config_files`. Then, in `homeserver.yaml`:

```yaml
experimental_features:
  msc4502_enabled: true # is_joined for application services
```

- Synapse reads the registration at startup only: restart it after any
  change.
- For the [activity](#activity), set `url` to the address of the service as
  Synapse reaches it and give the service the same `hs_token` as `HS_TOKEN`.
  Synapse then sends it every event of the rooms its local users are in, the
  encrypted ones as they are, and asks it about the local users it does not
  know, which the service answers 404. With `url: null`, Synapse sends nothing.
- Only Synapse reads `id` and `sender_localpart`: a registration made with
  other values, such as `twake-chat-visio`, keeps working. To rename it, edit
  the file Synapse loads and restart it. Never list the old and the new file
  together: Synapse refuses two registrations with the same `id` or
  `as_token`.
- The registration lets the `as_token` act as any local user (the `users`
  namespace is `@.*`). Keep it as secret as an admin token.

### Synapse usage stats

`POST /analytics/server-stats/<token>` takes the phone-home report of Synapse
(every 3 hours, JSON, no authentication) and publishes one CloudEvent
`server_stats_reported` (category `background`, no platform, actor or visit) on
the same exchange. It is served only when `SERVER_STATS_TOKEN` is set; a wrong
token answers 404, a `homeserver` other than `MATRIX_SERVER_NAME` answers 403,
a missing or invalid `timestamp` answers 400, otherwise 202 at once. The event
time is the `timestamp` of Synapse; the properties are the numeric usage counters
(users, rooms, messages, r30v2) and the `deployment`, never the technical fields.

In `homeserver.yaml`:

```yaml
report_stats: true
report_stats_endpoint: https://<side service>/analytics/server-stats/<token>
```

`POST /analytics/server-stats/<token>/clients` takes, once a day, the active
devices per Matrix client: `{ homeserver, timestamp, clients: [{ client,
active_7d, active_30d }] }` (at most 200 clients, `client` in `[a-z][a-z0-9_]*`,
48 characters at most). The checks are those of the route above, and an invalid
entry answers 400 and publishes nothing. It publishes one `client_devices_counted`
event per client (category `background`) with `client`, `active_7d`, `active_30d`
and the `deployment`. The Synapse module `twake_client_stats` (`synapse-module/`
of linagora/twake-space-chat) calls it, with its `stats_token` set to
`SERVER_STATS_TOKEN`.
