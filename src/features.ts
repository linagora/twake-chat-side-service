import {
  DeadLetterError,
  RabbitMQClient,
  type RabbitMQMessage,
  type RabbitMQMessageProperties
} from '@linagora/rabbitmq-client'
import type postgres from 'postgres'
import type { Logger } from 'pino'
import { z } from 'zod'
import { tokenOf } from './assistants.ts'
import { databaseFailure } from './call-rooms.ts'
import type { Directory } from './directory.ts'
import { corsFor, type HttpServer, sendFailure } from './http.ts'
import { type OpenId, openIdUser } from './openid.ts'

export const FEATURES_PATH = '/features'

/** The exchange of the Cloudery, which declares it. */
const EXCHANGE = 'billing'
const USER_ROUTING_KEY = 'subscription.changed'
const DOMAIN_ROUTING_KEY = 'domain.subscription.changed'
const QUEUE = 'twake-chat-side-service.billing'
// Its own: a dead-letter exchange shared with other consumers hides which one failed
const DEAD_LETTER_EXCHANGE = 'twake-chat-side-service.dlx'

type Kind = 'user' | 'domain'

/**
 * The Scribe of each plan the Cloudery announced, per email for a user and per mail
 * domain for an organization.
 */
export class ScribePlans {
  readonly #sql: postgres.Sql

  constructor(sql: postgres.Sql) {
    this.#sql = sql
  }

  /** Creates the table; replicas starting together wait for each other instead of racing on it. */
  async migrate(): Promise<void> {
    await this.#sql.begin(async sql => {
      await sql`select pg_advisory_xact_lock(hashtextextended('scribe_plans', 0))`
      await sql`create table if not exists scribe_plans (
        kind text not null check (kind in ('user', 'domain')),
        name text not null,
        scribe boolean not null,
        primary key (kind, name)
      )`
    })
  }

  async set(kind: Kind, name: string, scribe: boolean): Promise<void> {
    await this.#sql`
      insert into scribe_plans (kind, name, scribe)
      values (${kind}, ${name.toLowerCase()}, ${scribe})
      on conflict (kind, name) do update set scribe = excluded.scribe`
  }

  /** The plan of the email itself, else the one of its domain; off when neither is known. */
  async scribeOf(email: string): Promise<boolean> {
    const address = email.toLowerCase()
    const domain = address.slice(address.lastIndexOf('@') + 1)
    try {
      const rows = await this.#sql<{ kind: Kind; scribe: boolean }[]>`
        select kind, scribe from scribe_plans
        where (kind = 'user' and name = ${address})
           or (kind = 'domain' and name = ${domain})`
      const of = (kind: Kind) => rows.find(row => row.kind === kind)?.scribe
      return of('user') ?? of('domain') ?? false
    } catch (err) {
      throw databaseFailure(err)
    }
  }
}

/** A plan without AI sends no `ai` key: its absence turns the Scribe off. */
const features = z
  .object({ ai: z.object({ scribe: z.boolean().optional() }).nullish() })
  .nullish()
const userMessage = z.object({ internalEmail: z.email(), features })
const domainMessage = z.object({ domain: z.string().min(1), features })

/** Stores the Scribe of a billing message; a message without `features` keeps the stored one. */
export function billingHandler(plans: Pick<ScribePlans, 'set'>) {
  return async (
    message: RabbitMQMessage,
    { routingKey }: RabbitMQMessageProperties
  ): Promise<void> => {
    const kind = routingKey === DOMAIN_ROUTING_KEY ? 'domain' : 'user'
    const parsed = (kind === 'domain' ? domainMessage : userMessage).safeParse(
      message
    )
    if (!parsed.success) {
      throw new DeadLetterError(`invalid ${routingKey} message`)
    }
    const { data } = parsed
    if (!data.features) return
    const name = 'domain' in data ? data.domain : data.internalEmail
    await plans.set(kind, name, data.features.ai?.scribe === true)
  }
}

/** A client that keeps trying to connect until it is closed: a pod started while the broker is down catches up. */
export function billingClient(url: string, logger: Logger): RabbitMQClient {
  return new RabbitMQClient({ url, logger, initMaxAttempts: Infinity })
}

/** Consumes the billing messages of users and organizations into the plans; closes the client when it cannot. */
export async function consumeBilling(
  client: RabbitMQClient,
  plans: Pick<ScribePlans, 'set'>
): Promise<void> {
  try {
    await client.init()
    await client.subscribe(
      EXCHANGE,
      USER_ROUTING_KEY,
      QUEUE,
      billingHandler(plans),
      {
        bindings: [{ exchange: EXCHANGE, routingKey: DOMAIN_ROUTING_KEY }],
        passiveExchanges: [EXCHANGE],
        deadLetterExchange: DEAD_LETTER_EXCHANGE,
        // One at a time, retries included: an older plan never lands after a newer one
        concurrency: 1
      }
    )
  } catch (err) {
    await client.close().catch(() => undefined)
    throw err
  }
}

export interface FeaturesDeps {
  serverName: string
  openId: Pick<OpenId, 'userOf'>
  directory: Pick<Directory, 'entry'>
  /** None when the Scribe is on for every user: the deployment reads no billing messages. */
  plans: Pick<ScribePlans, 'scribeOf'> | null
}

const localpart = (userId: string) => userId.slice(1, userId.indexOf(':'))

const cors = corsFor('GET', 'authorization, x-matrix-server-name')

/** `GET /features`: what Twake Chat may offer to the user of an OpenID token. */
export function registerFeatures(app: HttpServer, deps: FeaturesDeps): void {
  app.options(FEATURES_PATH, { onSend: cors }, (_request, reply) =>
    reply.code(204).send()
  )
  app.get(FEATURES_PATH, { onSend: cors }, async (request, reply) => {
    let scribe: boolean
    try {
      const user = await openIdUser(
        deps.openId,
        deps.serverName,
        tokenOf(request)
      )
      if (deps.plans) {
        const { email } = await deps.directory.entry(localpart(user))
        scribe = email ? await deps.plans.scribeOf(email) : false
      } else {
        scribe = true
      }
    } catch (err) {
      return sendFailure(reply, err, {
        refused: 'features refused',
        fields: {}
      })
    }
    return reply.send({ scribe })
  })
}
