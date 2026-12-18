import { randomInt } from 'node:crypto'
import type { FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import type { RateLimit } from './assistants.ts'
import { type Bots, MAX_SUPERVISION_DEVICES } from './bots-store.ts'
import {
  checkBot,
  deleteBot,
  deleteOwnerBots,
  enforceScope
} from './bots-watch.ts'
import {
  AGENT,
  type BotsHomeserver,
  SUPERVISION,
  UserIdTakenError
} from './bots-homeserver.ts'
import type { Directory } from './directory.ts'
import { corsFor, type HttpServer, matrixError, sendFailure } from './http.ts'
import { Refusal } from './openid.ts'
import type { Sso } from './sso.ts'
import { isSameToken } from './transactions.ts'

export interface BotsDeps {
  /** The homeserver whose users own the bots. */
  serverName: string
  sso: Pick<Sso, 'usernameOf'>
  directory: Pick<Directory, 'knows'>
  bots: Bots
  /** None when the deployment serves no bots: the routes answer 404. */
  homeserver: Pick<
    BotsHomeserver,
    | 'register'
    | 'login'
    | 'deleteDevice'
    | 'devices'
    | 'deactivate'
    | 'createControlRoom'
    | 'setName'
    | 'backupVersion'
    | 'masterKey'
    | 'joinedRooms'
    | 'leave'
  > | null
  /** The `hs_token` of the registration of the bots, which Synapse calls the hook with. */
  hsToken: string | null
  rateLimit: RateLimit
  /** The calls of each address, counted before the SSO is asked who calls. */
  ipRateLimit: RateLimit
}

type Homeserver = NonNullable<BotsDeps['homeserver']>
interface Call {
  owner: string
  request: FastifyRequest
  reply: FastifyReply
  homeserver: Homeserver
}

const QUOTA = 5
const OWNER_CACHE_MS = 60_000
const OWNER_CACHE_MAX = 10_000

const cors = corsFor('GET, POST, PUT, DELETE', 'authorization, content-type')

const nameField = z.string().trim().min(1).max(48)
const createBody = z.object({
  slug: z.string().regex(/^[a-z0-9-]{2,32}$/),
  name: nameField
})
const nameBody = z.object({ name: nameField })
const agentBody = z.object({ identityReady: z.boolean().optional() })
const hookBody = z.object({ owner: z.string().regex(/^@[^:]+:.+$/) })
const MAX_ROOMS = 5000
const MAX_BOTS = 200
const scopeBody = z.object({
  owner: hookBody.shape.owner,
  scopes: z
    .record(z.string(), z.object({ rooms: z.array(z.string()).max(MAX_ROOMS) }))
    .refine(scopes => Object.keys(scopes).length <= MAX_BOTS)
})

const refuse = (status: number, errcode: string, message: string) =>
  new Refusal(status, errcode, message)

function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  const parsed = schema.safeParse(body ?? {})
  if (!parsed.success) {
    const fields = parsed.error.issues.map(i => i.path.join('.') || 'body')
    throw refuse(400, 'M_INVALID_PARAM', `Invalid ${fields.join(', ')}`)
  }
  return parsed.data
}

/** The Matrix id of the owner the SSO token stands for, a user of this server the directory knows. */
async function ownerOf(
  request: FastifyRequest,
  deps: BotsDeps,
  owners: OwnerCache
): Promise<string> {
  const key = request.headers.authorization ?? ''
  const known = owners.get(key)
  if (known && known.until > Date.now()) return known.owner
  const owner = await resolveOwner(request, deps)
  if (owners.size >= OWNER_CACHE_MAX) owners.clear()
  owners.set(key, { owner, until: Date.now() + OWNER_CACHE_MS })
  return owner
}

/** Whom each token was last found to stand for: only a token that was accepted is kept. */
type OwnerCache = Map<string, { owner: string; until: number }>

async function resolveOwner(
  request: FastifyRequest,
  deps: BotsDeps
): Promise<string> {
  const token = /^Bearer (\S+)$/.exec(request.headers.authorization ?? '')?.[1]
  if (!token) {
    throw refuse(401, 'M_MISSING_TOKEN', 'A Twake SSO access token is required')
  }
  const localpart = await deps.sso.usernameOf(token)
  if (!localpart) {
    throw refuse(401, 'M_UNKNOWN_TOKEN', 'The SSO rejects the access token')
  }
  if (!(await deps.directory.knows(localpart))) {
    throw refuse(403, 'M_FORBIDDEN', 'The directory knows no such user')
  }
  return `@${localpart}:${deps.serverName}`
}

const notServed = (reply: FastifyReply) =>
  reply.code(404).send(matrixError('M_NOT_FOUND', 'No bots are served here'))

const tooMany = (reply: FastifyReply, waitMs: number) =>
  reply
    .code(429)
    .header('retry-after', String(Math.ceil(waitMs / 1000)))
    .send({
      ...matrixError('M_LIMIT_EXCEEDED', 'Too many requests'),
      retry_after_ms: waitMs
    })

/** The routes of the owner: the SSO token says who, the rate limit and the failures are answered once, here. */
function ownerRoute(
  app: HttpServer,
  deps: BotsDeps,
  owners: OwnerCache,
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  url: string,
  action: (call: Call) => Promise<FastifyReply>
): void {
  app.route({
    method,
    url,
    onSend: cors,
    handler: async (request, reply) => {
      const { homeserver } = deps
      if (!homeserver) return notServed(reply)
      try {
        const addressWaitMs = deps.ipRateLimit.take(request.ip)
        if (addressWaitMs !== null) return await tooMany(reply, addressWaitMs)
        const owner = await ownerOf(request, deps, owners)
        const waitMs = deps.rateLimit.take(owner)
        if (waitMs !== null) return await tooMany(reply, waitMs)
        return await action({ owner, request, reply, homeserver })
      } catch (err) {
        return sendFailure(reply, err, {
          refused: 'bot call refused',
          fields: { route: `${method} ${url}` }
        })
      }
    }
  })
}

/** A bot of the caller; one of someone else is answered as one that does not exist. */
async function ownBot(deps: BotsDeps, { owner, request }: Call) {
  const { userId } = request.params as { userId: string }
  const bot = await deps.bots.find(userId)
  if (bot?.owner !== owner) {
    throw refuse(404, 'M_NOT_FOUND', 'No such bot')
  }
  return bot
}

const controlRoom = (deps: BotsDeps, homeserver: Homeserver) =>
  deps.bots.controlRoom(() => homeserver.createControlRoom())

/** Makes the account and its SUPERVISION device; what fails after the account exists takes it back, so that a retry starts clean. */
async function createBot(deps: BotsDeps, call: Call): Promise<FastifyReply> {
  const { owner, request, reply, homeserver } = call
  const { slug, name } = parse(createBody, request.body)
  const userId = `@bot.${owner.slice(1, owner.indexOf(':'))}.${slug}:${deps.serverName}`
  const added = await deps.bots.add({ userId, owner, name }, QUOTA)
  if (added === 'exists') {
    throw refuse(409, 'M_USER_IN_USE', 'You already have a bot of that name')
  }
  if (added === 'quota') {
    throw refuse(
      409,
      'APP.TWAKE.BOT_QUOTA',
      `You may have ${String(QUOTA)} bots`
    )
  }
  try {
    await homeserver.register(userId)
  } catch (err) {
    await takeBack(request, userId, () => deps.bots.remove(userId))
    if (err instanceof UserIdTakenError) {
      throw refuse(
        409,
        'M_USER_IN_USE',
        'That name was used by a bot that was deleted: choose another'
      )
    }
    throw err
  }
  try {
    await homeserver.setName(await controlRoom(deps, homeserver), userId, name)
    const supervision = await homeserver.login(userId, SUPERVISION)
    return await reply.code(201).send({ userId, supervision })
  } catch (err) {
    await takeBack(request, userId, async () => {
      await homeserver.deactivate(userId)
      await deps.bots.remove(userId)
    })
    throw err
  }
}

/** A bot left behind stays listed, for its owner to delete; the caller gets the first error, this one is only logged. */
async function takeBack(
  request: FastifyRequest,
  userId: string,
  undo: () => Promise<void>
): Promise<void> {
  try {
    await undo()
  } catch (err) {
    request.log.warn({ userId, err }, 'bot not taken back')
  }
}

async function giveAgent(deps: BotsDeps, call: Call): Promise<FastifyReply> {
  const bot = await ownBot(deps, call)
  const { userId } = bot
  const { identityReady } = parse(agentBody, call.request.body)
  const drift = await checkBot(
    { bots: deps.bots, homeserver: call.homeserver },
    bot
  )
  if (drift) {
    throw refuse(
      409,
      'APP.TWAKE.BOT_SUSPENDED',
      `The bot is suspended: ${drift}`
    )
  }
  if (!identityReady) {
    throw refuse(
      409,
      'APP.TWAKE.BOT_IDENTITY_NOT_READY',
      'The encryption identity of the bot is not ready'
    )
  }
  const [backupVersion, masterKey] = await Promise.all([
    call.homeserver.backupVersion(userId),
    call.homeserver.masterKey(userId)
  ])
  if (!backupVersion || !masterKey) {
    throw refuse(
      409,
      'APP.TWAKE.BOT_IDENTITY_NOT_READY',
      'The bot has no key backup or no master key yet'
    )
  }
  await deps.bots.snapshot(userId, {
    backupVersion,
    masterKey,
    agentDeviceId: AGENT
  })
  await call.homeserver.deleteDevice(userId, AGENT)
  return call.reply.code(201).send(await call.homeserver.login(userId, AGENT))
}

const DEVICE_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'

/**
 * A new SUPERVISION_ device, for a browser other than the one that made the bot; it works for a suspended bot too.
 * The oldest device beyond the limit is deleted from the homeserver before the store forgets it: a device the store
 * forgot but the homeserver kept would suspend the bot, and a deletion that fails fails the call with the store unchanged.
 */
async function giveSupervision(
  deps: BotsDeps,
  call: Call
): Promise<FastifyReply> {
  const { userId, supervisionDevices } = await ownBot(deps, call)
  const deviceId = `${SUPERVISION}_${Array.from({ length: 8 }, () => DEVICE_CHARS[randomInt(DEVICE_CHARS.length)]).join('')}`
  const over = supervisionDevices.length + 1 - MAX_SUPERVISION_DEVICES
  for (const old of supervisionDevices.slice(0, Math.max(over, 0))) {
    await call.homeserver.deleteDevice(userId, old)
  }
  await deps.bots.addSupervisionDevice(userId, deviceId)
  const { accessToken } = await call.homeserver.login(userId, deviceId)
  return call.reply.code(201).send({ accessToken, deviceId })
}

/** Tries every bot of the owner, logs each failure, and fails only after all were tried. */
async function deleteAllBots(
  deps: BotsDeps,
  homeserver: Homeserver,
  request: FastifyRequest,
  owner: string
): Promise<void> {
  const failures = await deleteOwnerBots({ bots: deps.bots, homeserver }, owner)
  for (const err of failures) {
    request.log.warn({ owner, err }, 'bot not deleted')
  }
  if (failures.length > 0) throw failures[0]
}

function registerOwnerRoutes(
  app: HttpServer,
  deps: BotsDeps,
  owners: OwnerCache
): void {
  const route = (
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    url: string,
    action: (call: Call) => Promise<FastifyReply>
  ) => {
    ownerRoute(app, deps, owners, method, url, action)
  }
  route('GET', '/bots', async ({ owner, reply }) =>
    reply.send(await deps.bots.list(owner))
  )
  route('POST', '/bots', call => createBot(deps, call))
  route('PUT', '/bots/:userId/name', async call => {
    const { userId } = await ownBot(deps, call)
    const { name } = parse(nameBody, call.request.body)
    const room = await controlRoom(deps, call.homeserver)
    await call.homeserver.setName(room, userId, name)
    await deps.bots.rename(userId, name)
    return call.reply.code(204).send()
  })
  route('POST', '/bots/:userId/agent', call => giveAgent(deps, call))
  route('POST', '/bots/:userId/supervision', call =>
    giveSupervision(deps, call)
  )
  route('DELETE', '/bots/:userId/agent', async call => {
    const { userId } = await ownBot(deps, call)
    await call.homeserver.deleteDevice(userId, AGENT)
    return call.reply.code(204).send()
  })
  route('DELETE', '/bots/:userId', async call => {
    const { userId } = await ownBot(deps, call)
    await deleteBot({ bots: deps.bots, homeserver: call.homeserver }, userId)
    return call.reply.code(204).send()
  })
}

/** Synapse tells that a person was deactivated: their bots go with them. Only the `hs_token` opens it. */
function registerOwnerDeactivated(app: HttpServer, deps: BotsDeps): void {
  app.post('/_twake/bots/owner-deactivated', async (request, reply) => {
    const { homeserver, hsToken } = deps
    if (!homeserver || !hsToken) return notServed(reply)
    const token = /^Bearer (\S+)$/.exec(
      request.headers.authorization ?? ''
    )?.[1]
    try {
      if (!token || !isSameToken(token, hsToken)) {
        throw refuse(403, 'M_FORBIDDEN', 'Only the homeserver may call this')
      }
      const { owner } = parse(hookBody, request.body)
      await deleteAllBots(deps, homeserver, request, owner)
      return await reply.code(204).send()
    } catch (err) {
      return sendFailure(reply, err, {
        refused: 'bot hook refused',
        fields: { route: 'owner-deactivated' }
      })
    }
  })
}

/** Stores what the owner limited each bot to, then makes each limited bot leave the rest; fails after all were tried. */
async function applyScopes(
  deps: BotsDeps,
  homeserver: Homeserver,
  request: FastifyRequest,
  owner: string,
  scopes: Record<string, { rooms: string[] }>
): Promise<void> {
  const failures: unknown[] = []
  for (const { userId } of await deps.bots.list(owner)) {
    const rooms = scopes[userId]?.rooms ?? null
    await deps.bots.setScope(userId, rooms)
    if (!rooms) continue
    try {
      failures.push(...(await enforceScope(homeserver, userId, rooms)))
    } catch (err) {
      failures.push(err)
    }
  }
  for (const err of failures) {
    request.log.warn({ owner, err }, 'bot not left a room')
  }
  if (failures.length > 0) throw failures[0]
}

/** Synapse sends the rooms the owner limits each bot to: they are kept, and the bots leave the others. Only the `hs_token` opens it. */
function registerScopeChanged(app: HttpServer, deps: BotsDeps): void {
  app.post('/_twake/bots/scope-changed', async (request, reply) => {
    const { homeserver, hsToken } = deps
    if (!homeserver || !hsToken) return notServed(reply)
    const token = /^Bearer (\S+)$/.exec(
      request.headers.authorization ?? ''
    )?.[1]
    try {
      if (!token || !isSameToken(token, hsToken)) {
        throw refuse(403, 'M_FORBIDDEN', 'Only the homeserver may call this')
      }
      const { owner, scopes } = parse(scopeBody, request.body)
      if (!owner.endsWith(`:${deps.serverName}`)) {
        throw refuse(400, 'M_INVALID_PARAM', 'Invalid owner')
      }
      await applyScopes(deps, homeserver, request, owner, scopes)
      return await reply.code(204).send()
    } catch (err) {
      return sendFailure(reply, err, {
        refused: 'bot hook refused',
        fields: { route: 'scope-changed' }
      })
    }
  })
}

/**
 * The bot accounts of the people of this server: `GET`/`POST /bots`, `PUT .../name`,
 * `POST`/`DELETE .../agent`, `POST .../supervision` and `DELETE /bots/:userId`, for the owner the Twake SSO
 * token names, and the hook Synapse calls when an owner is deactivated.
 */
export function registerBots(app: HttpServer, deps: BotsDeps): void {
  for (const url of [
    '/bots',
    '/bots/:userId/name',
    '/bots/:userId/agent',
    '/bots/:userId/supervision',
    '/bots/:userId'
  ]) {
    app.options(url, { onSend: cors }, (_request, reply) =>
      reply.code(204).send()
    )
  }
  registerOwnerRoutes(app, deps, new Map())
  registerOwnerDeactivated(app, deps)
  registerScopeChanged(app, deps)
}
