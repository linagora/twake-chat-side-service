import { setTimeout as delay } from 'node:timers/promises'
import { createLogger } from '@linagora/twake-node-telemetry'
import * as Sentry from '@sentry/node'
import postgres from 'postgres'
import { ChatActivity } from './activity.ts'
import { ANALYTICS_EXCHANGE, registerAnalytics } from './analytics.ts'
import { RateLimit, registerAssistants } from './assistants.ts'
import { registerBots } from './bots.ts'
import { BotsHomeserver } from './bots-homeserver.ts'
import { Bots } from './bots-store.ts'
import { watchBots } from './bots-watch.ts'
import { amqpClient, brokerUserOf, publisherOn } from './broker.ts'
import { CallRooms } from './call-rooms.ts'
import { loadConfig } from './config.ts'
import { Directory } from './directory.ts'
import {
  billingClient,
  consumeBilling,
  registerFeatures,
  ScribePlans
} from './features.ts'
import { Harness } from './harness.ts'
import { Homeserver } from './homeserver.ts'
import { createServer } from './http.ts'
import { handleSignals } from './lifecycle.ts'
import { Meet } from './meet.ts'
import { registerMeetDeliveries } from './meet-deliveries.ts'
import { OpenId } from './openid.ts'
import { registerPublicPages } from './public-pages.ts'
import { RoomReader } from './room-reader.ts'
import { registerSfuGet } from './sfu-get.ts'
import { Sso } from './sso.ts'
import { registerTransactions } from './transactions.ts'

// Readiness answers 503 this long before the server closes, so the load
// balancer stops routing here first. Both fit the default 30 s grace period.
const DRAIN_MS = 5000
const SHUTDOWN_DEADLINE_MS = 25_000
const BILLING_CLOSE_MS = 5000
const BOTS_WATCH_MS = 60_000
const IP_REQUESTS_PER_MINUTE = 600

const config = loadConfig()
const logger = createLogger({
  service: 'twake-chat-side-service',
  level: config.LOG_LEVEL
})
const lifecycle = handleSignals({
  log: logger,
  deadlineMs: SHUTDOWN_DEADLINE_MS,
  // process.exit drops what Sentry has not sent yet.
  exit: code => void Sentry.close(2000).then(() => process.exit(code))
})

const connect = (max?: number) =>
  postgres(config.DATABASE_URL, {
    connect_timeout: 5,
    onnotice: () => undefined,
    ...(max && { max })
  })
const sql = connect()
// Its own connection: calls waiting for a Meet room may hold every one of the pool
const probe = connect(1)
const callRooms = new CallRooms(sql)
await callRooms.migrate()
const bots = new Bots(sql)
await bots.migrate()
const scribePlans = config.BILLING_AMQP_URL ? new ScribePlans(sql) : null
await scribePlans?.migrate()

let accepting = false
const server = createServer({
  logger,
  // A database that holds the connection without answering is not ready either
  trustProxyHops: config.TRUST_PROXY_HOPS,
  isReady: () =>
    Promise.race([
      probe`select 1`.then(() => accepting),
      delay(2000).then(() => false)
    ])
})
const openId = new OpenId(config.MATRIX_HOMESERVER_URL)
const directory = new Directory({
  url: config.LDAP_URL,
  base: config.LDAP_BASE,
  bindDn: config.LDAP_BIND_DN ?? null,
  bindPassword: config.LDAP_BIND_PASSWORD ?? '',
  uidAttribute: config.LDAP_UID_ATTRIBUTE,
  ...(config.LDAP_ORG_ATTRIBUTE && { orgAttribute: config.LDAP_ORG_ATTRIBUTE })
})
const homeserver = new Homeserver(config.MATRIX_HOMESERVER_URL, config.AS_TOKEN)
const broker = config.AMQP_URL
  ? // The client logs each publish at info and its payload at debug
    // (linagora/rabbitmq-client#25): its warnings only.
    amqpClient(
      config.AMQP_URL,
      logger.child({}, { level: logger.levelVal > 40 ? logger.level : 'warn' })
    )
  : null
const brokerUser = config.AMQP_URL ? brokerUserOf(config.AMQP_URL) : null
registerSfuGet(server, {
  serverName: config.MATRIX_SERVER_NAME,
  openId,
  homeserver,
  directory,
  meet: new Meet({
    url: config.MEET_URL,
    clientId: config.MEET_CLIENT_ID,
    clientSecret: config.MEET_CLIENT_SECRET,
    serviceAccountEmail: config.MEET_SERVICE_ACCOUNT_EMAIL
  }),
  callRooms
})
registerAnalytics(server, {
  serverName: config.MATRIX_SERVER_NAME,
  openId,
  publisher: broker
    ? publisherOn(broker, ANALYTICS_EXCHANGE, brokerUser)
    : null,
  rateLimit: new RateLimit(config.ANALYTICS_BATCHES_PER_MINUTE),
  serverStatsToken: config.SERVER_STATS_TOKEN
})
if (config.HS_TOKEN && broker) {
  registerTransactions(server, {
    hsToken: config.HS_TOKEN,
    activity: new ChatActivity({
      serverName: config.MATRIX_SERVER_NAME,
      homeserver,
      directory,
      publisher: publisherOn(broker, config.ACTIVITY_EXCHANGE, brokerUser)
    })
  })
}
const {
  ASSISTANTS_URL: url,
  ASSISTANTS_TOKEN_URL: tokenUrl,
  ASSISTANTS_CLIENT_ID: clientId,
  ASSISTANTS_CLIENT_SECRET: clientSecret
} = config
registerAssistants(server, {
  serverName: config.MATRIX_SERVER_NAME,
  openId,
  harness:
    url && tokenUrl && clientId && clientSecret
      ? new Harness({
          url,
          tokenUrl,
          clientId,
          clientSecret,
          scope: config.ASSISTANTS_SCOPE
        })
      : null,
  rateLimit: new RateLimit(config.ASSISTANTS_REQUESTS_PER_MINUTE)
})
const {
  BOTS_AS_TOKEN: botsAsToken,
  BOTS_HS_TOKEN: botsHsToken,
  SSO_ISSUER_URL: ssoUrl,
  SSO_CLIENT_ID: ssoClientId,
  SSO_CLIENT_SECRET: ssoClientSecret,
  SSO_BOT_CLIENT_IDS: ssoBotClientIds
} = config
const botsHomeserver =
  botsAsToken && botsHsToken && ssoUrl
    ? new BotsHomeserver({
        url: config.MATRIX_HOMESERVER_URL,
        asToken: botsAsToken,
        senderLocalpart: config.BOTS_SENDER_LOCALPART,
        serverName: config.MATRIX_SERVER_NAME,
        hsToken: botsHsToken
      })
    : null
registerBots(server, {
  serverName: config.MATRIX_SERVER_NAME,
  sso: new Sso(ssoUrl ?? '', fetch, {
    clientId: ssoClientId ?? '',
    clientSecret: ssoClientSecret ?? '',
    botClientIds: (ssoBotClientIds ?? '')
      .split(',')
      .map(id => id.trim())
      .filter(Boolean)
  }),
  directory,
  bots,
  homeserver: botsHomeserver,
  hsToken: botsHsToken ?? null,
  rateLimit: new RateLimit(config.ASSISTANTS_REQUESTS_PER_MINUTE),
  ipRateLimit: new RateLimit(IP_REQUESTS_PER_MINUTE)
})
registerFeatures(server, {
  serverName: config.MATRIX_SERVER_NAME,
  openId,
  directory,
  plans: scribePlans
})
if (config.MEET_DELIVERIES_SECRET) {
  registerMeetDeliveries(server, {
    secret: config.MEET_DELIVERIES_SECRET,
    callRooms,
    reader: new RoomReader(config.MATRIX_HOMESERVER_URL, config.AS_TOKEN),
    homeserver
  })
}
const { PUBLIC_PAGES_URL: publicUrl, CHAT_URL: chatUrl } = config
if (publicUrl && chatUrl) {
  registerPublicPages(server, {
    reader: new RoomReader(config.MATRIX_HOMESERVER_URL, config.AS_TOKEN),
    serverName: config.MATRIX_SERVER_NAME,
    publicUrl,
    chatUrl
  })
}
await server.listen({ host: config.HTTP_HOST, port: config.HTTP_PORT })

accepting = true
const billing = config.BILLING_AMQP_URL
  ? billingClient(
      config.BILLING_AMQP_URL,
      // Its payloads, emails included, are logged at debug: warnings only
      logger.child(
        { consumer: 'billing' },
        { level: logger.levelVal > 40 ? logger.level : 'warn' }
      )
    )
  : null
if (billing && scribePlans) {
  // Not awaited: a broker that is down must not keep the calls from being served
  consumeBilling(billing, scribePlans).catch((err: unknown) => {
    logger.error({ err }, 'billing messages not consumed')
  })
}
const stopWatchingBots = botsHomeserver
  ? watchBots({
      bots,
      homeserver: botsHomeserver,
      intervalMs: BOTS_WATCH_MS,
      log: logger
    })
  : null
lifecycle.started(async () => {
  accepting = false
  stopWatchingBots?.()
  await delay(DRAIN_MS)
  try {
    // Bounded: a broker that does not answer must not eat the shutdown deadline
    await Promise.race([billing?.close(), delay(BILLING_CLOSE_MS)])
  } catch (err) {
    logger.warn({ err }, 'billing client not closed')
  } finally {
    await server.close()
    await Promise.all([sql.end({ timeout: 5 }), probe.end({ timeout: 5 })])
  }
})
