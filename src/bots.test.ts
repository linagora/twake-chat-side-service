import { pino } from 'pino'
import postgres from 'postgres'
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi
} from 'vitest'
import { RateLimit } from './assistants.ts'
import { type BotsDeps, registerBots } from './bots.ts'
import { Bots, type Expected } from './bots-store.ts'
import { BotsHomeserver } from './bots-homeserver.ts'
import { createServer } from './http.ts'
import { createTestDb, type TestDb } from './testing.ts'
import { UpstreamError } from './upstream.ts'

const SERVER = 'example.org'
const HS_TOKEN = 'bots-hs-token'
const HEADERS = { authorization: 'Bearer sso-alice' }
const ALICE_BOT = (slug: string) => `@bot.alice.${slug}:${SERVER}`
const BOB_BOT = (slug: string) => `@bot.bob.${slug}:${SERVER}`

type Homeserver = Pick<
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
>

/** The rooms each bot is in, for `joinedRooms` and `leave` of the fake homeserver. */
let joined: Map<string, string[]>

let testDb: TestDb
let pool: postgres.Sql
let store: Bots
let log: string[]

function fakes() {
  const usernames: Record<string, string | null> = {
    'sso-alice': 'alice',
    'sso-bob': 'bob',
    'sso-nobody': 'ghost',
    'sso-dev': 'cguyon'
  }
  const known = new Set(['alice', 'bob', 'cguyon'])
  const homeserver = {
    register: vi.fn<Homeserver['register']>(userId => {
      log.push(`register ${userId}`)
      return Promise.resolve()
    }),
    login: vi.fn<Homeserver['login']>((userId, deviceId) => {
      log.push(`login ${userId} ${deviceId}`)
      return Promise.resolve({
        accessToken: `syt_${deviceId}_${String(log.length)}`,
        deviceId
      })
    }),
    deleteDevice: vi.fn<Homeserver['deleteDevice']>((userId, deviceId) => {
      log.push(`deleteDevice ${userId} ${deviceId}`)
      return Promise.resolve()
    }),
    devices: vi.fn<Homeserver['devices']>(() =>
      Promise.resolve(['SUPERVISION', 'AGENT'])
    ),
    deactivate: vi.fn<Homeserver['deactivate']>(userId => {
      log.push(`deactivate ${userId}`)
      return Promise.resolve()
    }),
    createControlRoom: vi.fn<Homeserver['createControlRoom']>(() =>
      Promise.resolve('!control:example.org')
    ),
    backupVersion: vi.fn<Homeserver['backupVersion']>(() =>
      Promise.resolve('v1')
    ),
    masterKey: vi.fn<Homeserver['masterKey']>(() => Promise.resolve('MASTER')),
    joinedRooms: vi.fn<Homeserver['joinedRooms']>(userId =>
      Promise.resolve([...(joined.get(userId) ?? [])])
    ),
    leave: vi.fn<Homeserver['leave']>((userId, roomId) => {
      log.push(`leave ${userId} ${roomId}`)
      joined.set(
        userId,
        (joined.get(userId) ?? []).filter(room => room !== roomId)
      )
      return Promise.resolve()
    }),
    setName: vi.fn<Homeserver['setName']>((roomId, userId, name) => {
      log.push(`setName ${roomId} ${userId} ${name}`)
      return Promise.resolve()
    })
  }
  return {
    serverName: SERVER,
    sso: {
      usernameOf: vi.fn<(token: string) => Promise<string | null>>(token =>
        Promise.resolve(usernames[token] ?? null)
      )
    },
    directory: {
      knows: vi.fn<(localpart: string) => Promise<boolean>>(localpart =>
        Promise.resolve(known.has(localpart))
      )
    },
    bots: store,
    homeserver,
    hsToken: HS_TOKEN,
    rateLimit: new RateLimit(1000),
    ipRateLimit: new RateLimit(1000)
  } satisfies BotsDeps
}

let deps = fakes()

function app(overrides: Partial<BotsDeps> = {}) {
  const server = createServer({
    logger: pino({ level: 'silent' }),
    isReady: () => Promise.resolve(true)
  })
  registerBots(server, { ...deps, ...overrides })
  return server
}

type Method = 'GET' | 'POST' | 'PUT' | 'DELETE'
function ask(
  method: Method,
  url: string,
  payload?: unknown,
  headers: Record<string, string> = HEADERS
) {
  return app().inject({
    method,
    url,
    headers,
    ...(payload !== undefined && {
      payload: payload as Record<string, unknown>
    })
  })
}
const as = (token: string) => ({ authorization: `Bearer ${token}` })
const path = (userId: string, suffix = '') =>
  `/bots/${encodeURIComponent(userId)}${suffix}`
const create = (slug: string, name = 'Helper', headers = HEADERS) =>
  ask('POST', '/bots', { slug, name }, headers)
const errcode = (response: { json: () => unknown }) =>
  (response.json() as { errcode: string }).errcode

beforeAll(async () => {
  testDb = await createTestDb()
  pool = postgres(testDb.url)
  store = new Bots(pool)
  await store.migrate()
})

beforeEach(async () => {
  await pool`truncate bots, bots_control`
  log = []
  joined = new Map()
  deps = fakes()
})

afterAll(async () => {
  await pool.end()
  await testDb.drop()
})

describe('when the deployment serves no bots', () => {
  it('answers 404 on every route, without asking the SSO', async () => {
    const off = { homeserver: null, hsToken: null }
    const calls: [Method, string][] = [
      ['GET', '/bots'],
      ['POST', '/bots'],
      ['PUT', path(ALICE_BOT('x'), '/name')],
      ['POST', path(ALICE_BOT('x'), '/agent')],
      ['DELETE', path(ALICE_BOT('x'), '/agent')],
      ['DELETE', path(ALICE_BOT('x'))],
      ['POST', '/_twake/bots/owner-deactivated']
    ]
    for (const [method, url] of calls) {
      const response = await app(off).inject({
        method,
        url,
        headers: HEADERS,
        payload: {}
      })

      expect([url, response.statusCode]).toEqual([url, 404])
    }
    expect(deps.sso.usernameOf).not.toHaveBeenCalled()
  })
})

describe('before the caller is known', () => {
  it('limits each address, answering 429 with Retry-After before any call to the SSO or the directory', async () => {
    const server = app({ ipRateLimit: new RateLimit(2) })
    const hit = (
      remoteAddress: string,
      headers: Record<string, string> = HEADERS
    ) => server.inject({ method: 'GET', url: '/bots', headers, remoteAddress })

    expect((await hit('198.51.100.1')).statusCode).toBe(200)
    expect((await hit('198.51.100.1', {})).statusCode).toBe(401)
    deps.sso.usernameOf.mockClear()
    deps.directory.knows.mockClear()
    const limited = await hit('198.51.100.1')

    expect(limited.statusCode).toBe(429)
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0)
    expect(deps.sso.usernameOf).not.toHaveBeenCalled()
    expect(deps.directory.knows).not.toHaveBeenCalled()
    expect((await hit('198.51.100.2')).statusCode).toBe(200)
  })

  it('knows the owner of a token for a minute: one SSO call and one directory lookup for two requests', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const server = app()
      const get = () =>
        server.inject({ method: 'GET', url: '/bots', headers: HEADERS })

      expect((await get()).statusCode).toBe(200)
      vi.setSystemTime(Date.now() + 59_000)
      expect((await get()).statusCode).toBe(200)

      expect(deps.sso.usernameOf).toHaveBeenCalledTimes(1)
      expect(deps.directory.knows).toHaveBeenCalledTimes(1)

      vi.setSystemTime(Date.now() + 2_000)
      expect((await get()).statusCode).toBe(200)
      expect(deps.sso.usernameOf).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not remember a token the SSO rejected', async () => {
    const server = app()
    const get = () =>
      server.inject({ method: 'GET', url: '/bots', headers: as('stale') })

    expect((await get()).statusCode).toBe(401)
    expect((await get()).statusCode).toBe(401)

    expect(deps.sso.usernameOf).toHaveBeenCalledTimes(2)
  })
})

describe('who calls', () => {
  it('answers the preflight of each route, for the browsers of any origin', async () => {
    for (const url of [
      '/bots',
      path(ALICE_BOT('x'), '/name'),
      path(ALICE_BOT('x'), '/agent'),
      path(ALICE_BOT('x'))
    ]) {
      const response = await app().inject({ method: 'OPTIONS', url })

      expect(response.statusCode).toBe(204)
      expect(response.headers['access-control-allow-origin']).toBe('*')
      expect(response.headers['access-control-allow-headers']).toBe(
        'authorization, content-type'
      )
    }
  })

  it('refuses a request without a bearer token', async () => {
    const response = await ask('GET', '/bots', undefined, {})

    expect([response.statusCode, errcode(response)]).toEqual([
      401,
      'M_MISSING_TOKEN'
    ])
  })

  it('refuses a token the SSO rejects', async () => {
    const response = await ask('GET', '/bots', undefined, as('stale'))

    expect([response.statusCode, errcode(response)]).toEqual([
      401,
      'M_UNKNOWN_TOKEN'
    ])
    expect(deps.directory.knows).not.toHaveBeenCalled()
  })

  it('refuses someone the directory does not know, or knows twice', async () => {
    const response = await ask('GET', '/bots', undefined, as('sso-nobody'))

    expect([response.statusCode, errcode(response)]).toEqual([
      403,
      'M_FORBIDDEN'
    ])
    expect(response.json<{ error: string }>().error).toBe(
      'The directory knows no such user'
    )
  })

  it('asks the directory for the username the SSO gives', async () => {
    await ask('GET', '/bots')

    expect(deps.directory.knows).toHaveBeenCalledWith('alice')
  })

  it('finds the owner by the SSO username, whatever email the SSO or the directory holds for them', async () => {
    const response = await ask(
      'POST',
      '/bots',
      { slug: 'dev', name: 'Dev' },
      as('sso-dev')
    )

    expect(response.statusCode).toBeLessThan(300)
    expect(deps.directory.knows).toHaveBeenCalledWith('cguyon')
    expect(JSON.stringify(response.json())).toContain(
      `@bot.cguyon.dev:${SERVER}`
    )
  })

  it('answers 502 when the SSO or the directory fails', async () => {
    deps.sso.usernameOf.mockRejectedValueOnce(new UpstreamError('sso', 'down'))
    expect((await ask('GET', '/bots')).statusCode).toBe(502)

    deps.directory.knows.mockRejectedValueOnce(
      new UpstreamError('directory', 'down')
    )
    expect((await ask('GET', '/bots')).statusCode).toBe(502)
  })

  it('tells in whole seconds, rounded up, how long before the owner may call again', async () => {
    let now = 0
    const limited = app({ rateLimit: new RateLimit(1, () => now) })
    const get = () =>
      limited.inject({ method: 'GET', url: '/bots', headers: HEADERS })
    await get()
    now = 1500
    const refused = await get()

    expect(refused.statusCode).toBe(429)
    expect(refused.headers['retry-after']).toBe('59')
    expect(refused.json<{ retry_after_ms: number }>().retry_after_ms).toBe(
      58_500
    )
  })

  it('limits the calls of each owner, with a Retry-After', async () => {
    const limited = app({ rateLimit: new RateLimit(2) })
    const get = () =>
      limited.inject({ method: 'GET', url: '/bots', headers: HEADERS })
    await get()
    await get()
    const third = await get()
    const bob = await limited.inject({
      method: 'GET',
      url: '/bots',
      headers: as('sso-bob')
    })

    expect([third.statusCode, errcode(third)]).toEqual([
      429,
      'M_LIMIT_EXCEEDED'
    ])
    expect(Number(third.headers['retry-after'])).toBeGreaterThan(0)
    expect(bob.statusCode).toBe(200)
  })
})

describe('POST /bots', () => {
  it('makes the bot of the caller and gives its supervision device', async () => {
    const response = await create('helper', '  Helper  ')

    expect(response.statusCode).toBe(201)
    expect(response.json()).toEqual({
      userId: ALICE_BOT('helper'),
      supervision: {
        accessToken: expect.stringMatching(/^syt_SUPERVISION/) as string,
        deviceId: 'SUPERVISION'
      }
    })
  })

  it('registers the account, names it in the control room, then logs in SUPERVISION, in that order', async () => {
    await create('helper', '  Helper  ')

    expect(log).toEqual([
      `register ${ALICE_BOT('helper')}`,
      `setName !control:example.org ${ALICE_BOT('helper')} Helper`,
      `login ${ALICE_BOT('helper')} SUPERVISION`
    ])
  })

  it('takes the server of the bot from the configuration, never from the client', async () => {
    const response = await ask(
      'POST',
      '/bots',
      {
        slug: 'helper',
        name: 'Helper',
        userId: '@bot.eve.x:evil.org',
        server: 'evil.org'
      },
      { ...HEADERS, 'x-matrix-server-name': 'evil.org' }
    )

    expect(response.json<{ userId: string }>().userId).toBe(ALICE_BOT('helper'))
    expect(deps.homeserver.register).toHaveBeenCalledWith(ALICE_BOT('helper'))
  })

  it('makes the control room once, for every bot', async () => {
    await create('one')
    await create('two')
    await ask('POST', '/bots', { slug: 'three', name: 'Three' }, as('sso-bob'))

    expect(deps.homeserver.createControlRoom).toHaveBeenCalledTimes(1)
  })

  it('lists it afterwards, for its owner alone', async () => {
    await create('helper', 'Helper')

    const mine = await ask('GET', '/bots')
    const bobs = await ask('GET', '/bots', undefined, as('sso-bob'))

    expect(mine.json()).toEqual([
      { userId: ALICE_BOT('helper'), name: 'Helper' }
    ])
    expect(bobs.json()).toEqual([])
  })

  it('refuses a slug that is not 2 to 32 of a to z, 0 to 9 and a dash, before asking anyone', async () => {
    for (const slug of [
      'a',
      'Helper',
      'he_lper',
      'he.lper',
      'x'.repeat(33),
      '',
      'héllo'
    ]) {
      const response = await create(slug)

      expect([slug, response.statusCode, errcode(response)]).toEqual([
        slug,
        400,
        'M_INVALID_PARAM'
      ])
    }
    expect((await create('ab')).statusCode).toBe(201)
    expect((await create('x'.repeat(32))).statusCode).toBe(201)
    expect(deps.homeserver.register).toHaveBeenCalledTimes(2)
  })

  it('refuses a name that is empty once trimmed, or longer than 48 characters', async () => {
    for (const name of ['', '   ', 'n'.repeat(49)]) {
      const response = await create('helper', name)

      expect([response.statusCode, errcode(response)]).toEqual([
        400,
        'M_INVALID_PARAM'
      ])
    }
    expect((await create('helper', 'n'.repeat(48))).statusCode).toBe(201)
    expect(deps.homeserver.register).toHaveBeenCalledTimes(1)
  })

  it('refuses the same slug of the same owner, without registering twice', async () => {
    await create('helper')
    const again = await create('helper')

    expect(again.statusCode).toBe(409)
    expect(deps.homeserver.register).toHaveBeenCalledTimes(1)
    expect((await ask('GET', '/bots')).json()).toHaveLength(1)
  })

  it('lets two owners use the same slug', async () => {
    await create('helper')
    const bob = await create('helper', 'Helper', as('sso-bob'))

    expect(bob.statusCode).toBe(201)
    expect(bob.json<{ userId: string }>().userId).toBe(BOB_BOT('helper'))
  })

  it('stops at 5 bots per owner with APP.TWAKE.BOT_QUOTA, and frees a place when one goes', async () => {
    for (const slug of ['aa', 'bb', 'cc', 'dd', 'ee']) {
      expect((await create(slug)).statusCode).toBe(201)
    }
    const sixth = await create('ff')

    expect([sixth.statusCode, errcode(sixth)]).toEqual([
      409,
      'APP.TWAKE.BOT_QUOTA'
    ])
    expect(deps.homeserver.register).toHaveBeenCalledTimes(5)
    expect((await create('ff', 'F', as('sso-bob'))).statusCode).toBe(201)

    await ask('DELETE', path(ALICE_BOT('aa')))
    expect((await create('ff')).statusCode).toBe(201)
  })

  it('answers 502 and keeps no bot when the homeserver refuses the account, so that a retry works', async () => {
    deps.homeserver.register.mockRejectedValueOnce(
      new UpstreamError('homeserver', 'down')
    )

    expect((await create('helper')).statusCode).toBe(502)
    expect((await ask('GET', '/bots')).json()).toEqual([])
    expect((await create('helper')).statusCode).toBe(201)
  })
})

describe('POST /bots, rollback', () => {
  it('removes the row when the homeserver refuses the account, though the deactivation of an account never made fails, and answers the original error', async () => {
    deps.homeserver.register.mockRejectedValueOnce(
      new UpstreamError('homeserver', 'register down')
    )
    deps.homeserver.deactivate.mockRejectedValue(
      new UpstreamError('homeserver', 'no such user')
    )
    const remove = vi.spyOn(store, 'remove')

    const response = await create('helper')

    expect(response.statusCode).toBe(502)
    expect(remove).toHaveBeenCalledWith(ALICE_BOT('helper'))
    expect((await ask('GET', '/bots')).json()).toEqual([])
  })

  it('deactivates, then removes the row, when a later step fails', async () => {
    for (const step of ['setName', 'login'] as const) {
      deps = fakes()
      deps.homeserver[step].mockRejectedValueOnce(
        new UpstreamError('homeserver', `${step} down`)
      )
      const remove = vi.spyOn(store, 'remove')
      remove.mockClear()

      const response = await create('helper')

      expect([step, response.statusCode]).toEqual([step, 502])
      expect(deps.homeserver.deactivate).toHaveBeenCalledWith(
        ALICE_BOT('helper')
      )
      expect(remove).toHaveBeenCalledWith(ALICE_BOT('helper'))
      expect(
        deps.homeserver.deactivate.mock.invocationCallOrder[0]
      ).toBeLessThan(remove.mock.invocationCallOrder[0] ?? 0)
      expect((await ask('GET', '/bots')).json()).toEqual([])
      remove.mockRestore()
    }
  })

  it('answers the original upstream error when the removal of the row fails too', async () => {
    deps.homeserver.setName.mockRejectedValueOnce(
      new UpstreamError('homeserver', 'setName down')
    )
    const remove = vi
      .spyOn(store, 'remove')
      .mockRejectedValueOnce(new Error('db down'))

    const response = await create('helper')

    expect([response.statusCode, errcode(response)]).toEqual([502, 'M_UNKNOWN'])
    remove.mockRestore()
  })

  it('logs a failed rollback under the key err', async () => {
    const lines: string[] = []
    const server = createServer({
      logger: pino(
        { level: 'warn' },
        { write: chunk => void lines.push(chunk) }
      ),
      isReady: () => Promise.resolve(true)
    })
    registerBots(server, deps)
    deps.homeserver.register.mockRejectedValueOnce(
      new UpstreamError('homeserver', 'register down')
    )
    vi.spyOn(store, 'remove').mockRejectedValueOnce(new Error('db down'))

    await server.inject({
      method: 'POST',
      url: '/bots',
      headers: HEADERS,
      payload: { slug: 'helper', name: 'Helper' }
    })

    const logged = lines
      .map(line => JSON.parse(line) as Record<string, unknown>)
      .find(entry => entry.msg === 'bot not taken back')
    expect(logged).toHaveProperty('err')
    expect(logged).not.toHaveProperty('failure')
  })
})

describe('POST /bots, the id of a deleted bot', () => {
  it('answers 409 M_USER_IN_USE saying the name was used by a deleted bot, and keeps no row', async () => {
    const synapse = new BotsHomeserver({
      url: 'http://synapse:8008',
      asToken: 'as',
      senderLocalpart: '_twake_bots',
      serverName: SERVER,
      fetch: () =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              errcode: 'M_USER_IN_USE',
              error: 'User ID already taken.'
            }),
            { status: 400, headers: { 'content-type': 'application/json' } }
          )
        )
    })
    deps.homeserver.register.mockImplementation(id => synapse.register(id))

    const response = await create('helper')

    expect([response.statusCode, errcode(response)]).toEqual([
      409,
      'M_USER_IN_USE'
    ])
    expect(response.body).toMatch(/deleted/i)
    expect(response.body).toMatch(/another|different|other/i)
    expect((await ask('GET', '/bots')).json()).toEqual([])
  })
})

describe('POST /bots/:userId/agent, malformed body', () => {
  it('answers 400 before any check of the bot, suspending nothing', async () => {
    await create('helper')
    const url = path(ALICE_BOT('helper'), '/agent')
    expect((await ask('POST', url, { identityReady: true })).statusCode).toBe(
      201
    )
    deps.homeserver.masterKey.mockClear()
    deps.homeserver.devices.mockClear()
    deps.homeserver.backupVersion.mockClear()
    deps.homeserver.masterKey.mockResolvedValue('OTHER')

    const response = await ask('POST', url, { identityReady: 'yes' })

    expect(response.statusCode).toBe(400)
    expect(deps.homeserver.masterKey).not.toHaveBeenCalled()
    expect(deps.homeserver.devices).not.toHaveBeenCalled()
    expect((await store.find(ALICE_BOT('helper')))?.status).toBe('active')
  })
})

describe('POST /_twake/bots/owner-deactivated, one failure', () => {
  it('tries every bot, logs each failure under err, and answers an error after all', async () => {
    await create('one')
    await create('two')
    await create('three')
    deps.homeserver.deactivate.mockImplementation(userId => {
      log.push(`deactivate ${userId}`)
      return userId === ALICE_BOT('one')
        ? Promise.reject(new UpstreamError('homeserver', 'down'))
        : Promise.resolve()
    })
    const lines: string[] = []
    const server = createServer({
      logger: pino(
        { level: 'warn' },
        { write: chunk => void lines.push(chunk) }
      ),
      isReady: () => Promise.resolve(true)
    })
    registerBots(server, deps)

    const response = await server.inject({
      method: 'POST',
      url: '/_twake/bots/owner-deactivated',
      headers: as(HS_TOKEN),
      payload: { owner: `@alice:${SERVER}` }
    })

    expect(response.statusCode).toBe(502)
    expect(
      (await ask('GET', '/bots'))
        .json<{ userId: string }[]>()
        .map(b => b.userId)
    ).toEqual([ALICE_BOT('one')])
    const failures = lines
      .map(line => JSON.parse(line) as Record<string, unknown>)
      .filter(entry => 'err' in entry)
    expect(failures.length).toBeGreaterThanOrEqual(1)
    expect(lines.join('')).not.toContain('"failure"')
  })
})

describe('DELETE /bots/:userId, account already gone', () => {
  it('drops the row and answers 204 when the homeserver knows no such account', async () => {
    await create('helper')
    deps.homeserver.devices.mockResolvedValue([])

    const response = await ask('DELETE', path(ALICE_BOT('helper')))

    expect(response.statusCode).toBe(204)
    expect((await ask('GET', '/bots')).json()).toEqual([])
  })
})

describe('PUT /bots/:userId/name', () => {
  it('sends the new naming state and lists the new name', async () => {
    await create('helper', 'Helper')
    log.length = 0

    const response = await ask('PUT', path(ALICE_BOT('helper'), '/name'), {
      name: '  Buddy '
    })

    expect([response.statusCode, response.body]).toEqual([204, ''])
    expect(log).toEqual([
      `setName !control:example.org ${ALICE_BOT('helper')} Buddy`
    ])
    expect((await ask('GET', '/bots')).json()).toEqual([
      { userId: ALICE_BOT('helper'), name: 'Buddy' }
    ])
  })

  it('refuses a name that is empty or longer than 48 characters', async () => {
    await create('helper')
    for (const name of ['  ', 'n'.repeat(49)]) {
      const response = await ask('PUT', path(ALICE_BOT('helper'), '/name'), {
        name
      })

      expect(response.statusCode).toBe(400)
    }
  })
})

describe('POST /bots/:userId/agent', () => {
  beforeEach(async () => {
    await create('helper')
    log.length = 0
  })

  it('refuses until the owner says the encryption identity is ready', async () => {
    for (const body of [undefined, {}, { identityReady: false }]) {
      const response = await ask(
        'POST',
        path(ALICE_BOT('helper'), '/agent'),
        body
      )

      expect([response.statusCode, errcode(response)]).toEqual([
        409,
        'APP.TWAKE.BOT_IDENTITY_NOT_READY'
      ])
    }
    expect(log).toEqual([])
  })

  it('deletes any AGENT device, then logs in a new one and hands over its token', async () => {
    const response = await ask('POST', path(ALICE_BOT('helper'), '/agent'), {
      identityReady: true
    })

    expect(response.statusCode).toBe(201)
    expect(response.json()).toEqual({
      accessToken: expect.stringMatching(/^syt_AGENT/) as string,
      deviceId: 'AGENT'
    })
    expect(log).toEqual([
      `deleteDevice ${ALICE_BOT('helper')} AGENT`,
      `login ${ALICE_BOT('helper')} AGENT`
    ])
  })

  it('gives a new token on each call, the old device being deleted first', async () => {
    const first = await ask('POST', path(ALICE_BOT('helper'), '/agent'), {
      identityReady: true
    })
    const second = await ask('POST', path(ALICE_BOT('helper'), '/agent'), {
      identityReady: true
    })

    expect(second.json<{ accessToken: string }>().accessToken).not.toBe(
      first.json<{ accessToken: string }>().accessToken
    )
    expect(log.filter(line => line.startsWith('deleteDevice'))).toHaveLength(2)
  })

  it('stores no token', async () => {
    const response = await ask('POST', path(ALICE_BOT('helper'), '/agent'), {
      identityReady: true
    })
    const token = response.json<{ accessToken: string }>().accessToken
    const dump = JSON.stringify(
      await pool`select row_to_json(t) from (select * from bots) t`
    )

    expect(dump).not.toContain(token)
  })
})

describe('DELETE /bots/:userId/agent', () => {
  it('suspends the bot by deleting its AGENT device', async () => {
    await create('helper')
    log.length = 0

    const response = await ask('DELETE', path(ALICE_BOT('helper'), '/agent'))

    expect([response.statusCode, response.body]).toEqual([204, ''])
    expect(log).toEqual([`deleteDevice ${ALICE_BOT('helper')} AGENT`])
    expect((await ask('GET', '/bots')).json()).toHaveLength(1)
  })
})

describe('POST /bots/:userId/agent, a bot that drifted', () => {
  const issue = () =>
    ask('POST', path(ALICE_BOT('helper'), '/agent'), { identityReady: true })

  beforeEach(async () => {
    await create('helper')
    expect((await issue()).statusCode).toBe(201)
    log.length = 0
  })

  it.each([
    ['masterKey', 'identity_changed'],
    ['backupVersion', 'backup_changed'],
    ['devices', 'unknown_device']
  ] as const)(
    'suspends it and refuses 409 APP.TWAKE.BOT_SUSPENDED, with no token, when %s changed',
    async (what, reason) => {
      if (what === 'masterKey') {
        deps.homeserver.masterKey.mockResolvedValue('OTHER')
      }
      if (what === 'backupVersion') {
        deps.homeserver.backupVersion.mockResolvedValue('v2')
      }
      if (what === 'devices') {
        deps.homeserver.devices.mockResolvedValue([
          'SUPERVISION',
          'AGENT',
          'EVIL'
        ])
      }

      const response = await issue()

      expect([response.statusCode, errcode(response)]).toEqual([
        409,
        'APP.TWAKE.BOT_SUSPENDED'
      ])
      expect(response.body).toContain(reason)
      expect(response.body).not.toContain('syt_')
      expect(log.some(line => line.startsWith('login'))).toBe(false)
      expect(await store.find(ALICE_BOT('helper'))).toMatchObject({
        status: 'suspended',
        suspendedReason: reason
      })
    }
  )

  it('lets a suspended bot have a new token, as before', async () => {
    deps.homeserver.masterKey.mockResolvedValue('OTHER')
    expect((await issue()).statusCode).toBe(409)

    const response = await issue()

    expect(response.statusCode).toBe(201)
    expect(await store.find(ALICE_BOT('helper'))).toMatchObject({
      status: 'active',
      expected: { masterKey: 'OTHER' }
    })
  })
})

describe('DELETE /bots/:userId', () => {
  it('deletes every device, deactivates the account and drops the bot', async () => {
    await create('helper')
    log.length = 0

    const response = await ask('DELETE', path(ALICE_BOT('helper')))

    expect([response.statusCode, response.body]).toEqual([204, ''])
    expect(log).toEqual([
      `deleteDevice ${ALICE_BOT('helper')} SUPERVISION`,
      `deleteDevice ${ALICE_BOT('helper')} AGENT`,
      `deactivate ${ALICE_BOT('helper')}`
    ])
    expect((await ask('GET', '/bots')).json()).toEqual([])
  })

  it('keeps the bot, for a retry, when the homeserver fails midway', async () => {
    await create('helper')
    deps.homeserver.deactivate.mockRejectedValueOnce(
      new UpstreamError('homeserver', 'down')
    )

    expect((await ask('DELETE', path(ALICE_BOT('helper')))).statusCode).toBe(
      502
    )
    expect((await ask('GET', '/bots')).json()).toHaveLength(1)
    expect((await ask('DELETE', path(ALICE_BOT('helper')))).statusCode).toBe(
      204
    )
  })
})

describe('the bot of someone else', () => {
  it('is a 404 on every :userId route, as one that does not exist, and nothing is done', async () => {
    await create('mine', 'Mine', as('sso-bob'))
    log.length = 0
    const theirs = BOB_BOT('mine')
    const calls: [Method, string, unknown?][] = [
      ['PUT', path(theirs, '/name'), { name: 'Mine now' }],
      ['POST', path(theirs, '/agent'), { identityReady: true }],
      ['DELETE', path(theirs, '/agent')],
      ['DELETE', path(theirs)]
    ]
    for (const [method, url, body] of calls) {
      const response = await ask(method, url, body)
      const missing = await ask(method, url.replace('mine', 'none'), body)

      expect([url, response.statusCode, errcode(response)]).toEqual([
        url,
        404,
        'M_NOT_FOUND'
      ])
      expect(response.json()).toEqual(missing.json())
    }
    expect(log).toEqual([])
    expect(
      (await ask('GET', '/bots', undefined, as('sso-bob'))).json()
    ).toHaveLength(1)
  })
})

describe('POST /_twake/bots/owner-deactivated', () => {
  const hook = (owner: unknown, headers: Record<string, string>) =>
    ask('POST', '/_twake/bots/owner-deactivated', { owner }, headers)

  beforeEach(async () => {
    await create('one')
    await create('two')
    await create('mine', 'Mine', as('sso-bob'))
    log.length = 0
  })

  it('deletes every bot of the owner Synapse names, with the hs_token', async () => {
    const response = await hook(`@alice:${SERVER}`, as(HS_TOKEN))

    expect([response.statusCode, response.body]).toEqual([204, ''])
    expect(log.filter(line => line.startsWith('deactivate')).sort()).toEqual([
      `deactivate ${ALICE_BOT('one')}`,
      `deactivate ${ALICE_BOT('two')}`
    ])
    expect((await ask('GET', '/bots')).json()).toEqual([])
    expect(
      (await ask('GET', '/bots', undefined, as('sso-bob'))).json()
    ).toHaveLength(1)
  })

  it('refuses any other token, the SSO token of the owner included, and a request without one', async () => {
    for (const headers of [as('wrong'), HEADERS, {}]) {
      const response = await hook(`@alice:${SERVER}`, headers)

      expect(response.statusCode).toBe(403)
    }
    expect(log).toEqual([])
    expect((await ask('GET', '/bots')).json()).toHaveLength(2)
  })

  it('refuses a body without an owner', async () => {
    const response = await hook(undefined, as(HS_TOKEN))

    expect(response.statusCode).toBe(400)
  })

  it('is not limited by the rate limit of the owners', async () => {
    const limited = app({ rateLimit: new RateLimit(1) })
    for (let n = 0; n < 3; n++) {
      const response = await limited.inject({
        method: 'POST',
        url: '/_twake/bots/owner-deactivated',
        headers: as(HS_TOKEN),
        payload: { owner: `@nobody:${SERVER}` }
      })

      expect(response.statusCode).toBe(204)
    }
  })
})

describe('POST /_twake/bots/scope-changed', () => {
  const A = '!a:example.org'
  const B = '!b:example.org'
  const C = '!c:example.org'
  const hook = (
    body: unknown,
    headers: Record<string, string> = as(HS_TOKEN)
  ) => ask('POST', '/_twake/bots/scope-changed', body, headers)
  const left = () => log.filter(line => line.startsWith('leave')).sort()

  beforeEach(async () => {
    await create('one')
    await create('two')
    await create('mine', 'Mine', as('sso-bob'))
    joined.set(ALICE_BOT('one'), [A, B, C])
    joined.set(ALICE_BOT('two'), [A, B])
    joined.set(BOB_BOT('mine'), [A, B])
    log.length = 0
  })

  it('makes a bot leave every room outside its list, stores the list, answers 204', async () => {
    const response = await hook({
      owner: `@alice:${SERVER}`,
      scopes: { [ALICE_BOT('one')]: { rooms: [A] } }
    })

    expect([response.statusCode, response.body]).toEqual([204, ''])
    expect(left()).toEqual([
      `leave ${ALICE_BOT('one')} ${B}`,
      `leave ${ALICE_BOT('one')} ${C}`
    ])
    expect((await store.find(ALICE_BOT('one')))?.scope).toEqual([A])
  })

  it('makes a bot limited to nowhere leave every room', async () => {
    await hook({
      owner: `@alice:${SERVER}`,
      scopes: { [ALICE_BOT('two')]: { rooms: [] } }
    })

    expect(left()).toEqual([
      `leave ${ALICE_BOT('two')} ${A}`,
      `leave ${ALICE_BOT('two')} ${B}`
    ])
    expect((await store.find(ALICE_BOT('two')))?.scope).toEqual([])
  })

  it('leaves alone a bot without an entry and lifts its stored limit', async () => {
    await store.setScope(ALICE_BOT('two'), [A])

    await hook({
      owner: `@alice:${SERVER}`,
      scopes: { [ALICE_BOT('one')]: { rooms: [A] } }
    })

    expect(left().some(line => line.includes(ALICE_BOT('two')))).toBe(false)
    expect((await store.find(ALICE_BOT('two')))?.scope).toBeNull()
  })

  it('lifts every limit when the owner has no entry left', async () => {
    await store.setScope(ALICE_BOT('one'), [A])

    const response = await hook({ owner: `@alice:${SERVER}`, scopes: {} })

    expect(response.statusCode).toBe(204)
    expect(left()).toEqual([])
    expect((await store.find(ALICE_BOT('one')))?.scope).toBeNull()
  })

  it('ignores a bot of another owner, one it does not know, and what is not a bot id', async () => {
    const response = await hook({
      owner: `@alice:${SERVER}`,
      scopes: {
        [BOB_BOT('mine')]: { rooms: [] },
        [ALICE_BOT('ghost')]: { rooms: [] },
        '@carol:example.org': { rooms: [] }
      }
    })

    expect(response.statusCode).toBe(204)
    expect(left()).toEqual([])
    expect((await store.find(BOB_BOT('mine')))?.scope).toBeNull()
    expect(await store.find(ALICE_BOT('ghost'))).toBeNull()
  })

  it('goes on with the other rooms and bots when one leave fails', async () => {
    deps.homeserver.leave.mockImplementation((userId, roomId) => {
      if (roomId === B) {
        return Promise.reject(new UpstreamError('homeserver', 'down'))
      }
      log.push(`leave ${userId} ${roomId}`)
      return Promise.resolve()
    })

    await hook({
      owner: `@alice:${SERVER}`,
      scopes: {
        [ALICE_BOT('one')]: { rooms: [] },
        [ALICE_BOT('two')]: { rooms: [] }
      }
    })

    expect(left()).toEqual([
      `leave ${ALICE_BOT('one')} ${A}`,
      `leave ${ALICE_BOT('one')} ${C}`,
      `leave ${ALICE_BOT('two')} ${A}`
    ])
  })

  it('refuses any other token, the SSO token of the owner included, and a request without one', async () => {
    for (const headers of [as('wrong'), HEADERS, {}]) {
      const response = await hook(
        {
          owner: `@alice:${SERVER}`,
          scopes: { [ALICE_BOT('one')]: { rooms: [] } }
        },
        headers
      )

      expect(response.statusCode).toBe(403)
    }
    expect(left()).toEqual([])
    expect((await store.find(ALICE_BOT('one')))?.scope).toBeNull()
  })

  it('refuses a body that is not an owner of this server and scopes of room lists', async () => {
    const bodies = [
      undefined,
      { scopes: {} },
      { owner: `@alice:${SERVER}` },
      { owner: '@alice:elsewhere.org', scopes: {} },
      { owner: 'alice', scopes: {} },
      { owner: `@alice:${SERVER}`, scopes: [] },
      { owner: `@alice:${SERVER}`, scopes: { [ALICE_BOT('one')]: {} } },
      {
        owner: `@alice:${SERVER}`,
        scopes: { [ALICE_BOT('one')]: { rooms: 'all' } }
      },
      {
        owner: `@alice:${SERVER}`,
        scopes: { [ALICE_BOT('one')]: { rooms: [1] } }
      }
    ]
    for (const body of bodies) {
      const response = await hook(body)

      expect([body, response.statusCode]).toEqual([body, 400])
    }
    expect(left()).toEqual([])
  })

  it('refuses a list of rooms or a map of bots without bounds', async () => {
    const rooms = Array.from({ length: 5001 }, (_, n) => `!r${String(n)}:x.org`)
    const scopes = Object.fromEntries(
      Array.from({ length: 201 }, (_, n) => [
        `@bot.alice.b${String(n)}:${SERVER}`,
        { rooms: [] }
      ])
    )

    expect(
      (
        await hook({
          owner: `@alice:${SERVER}`,
          scopes: { [ALICE_BOT('one')]: { rooms } }
        })
      ).statusCode
    ).toBe(400)
    expect((await hook({ owner: `@alice:${SERVER}`, scopes })).statusCode).toBe(
      400
    )
  })

  it('is not limited by the rate limit of the owners', async () => {
    const limited = app({ rateLimit: new RateLimit(1) })
    for (let n = 0; n < 3; n++) {
      const response = await limited.inject({
        method: 'POST',
        url: '/_twake/bots/scope-changed',
        headers: as(HS_TOKEN),
        payload: { owner: `@alice:${SERVER}`, scopes: {} }
      })

      expect(response.statusCode).toBe(204)
    }
  })

  it('answers 404 when the deployment serves no bots', async () => {
    const response = await app({ homeserver: null, hsToken: null }).inject({
      method: 'POST',
      url: '/_twake/bots/scope-changed',
      headers: as(HS_TOKEN),
      payload: { owner: `@alice:${SERVER}`, scopes: {} }
    })

    expect(response.statusCode).toBe(404)
  })
})

describe('the state of the bot an agent token records', () => {
  const issue = () =>
    ask('POST', path(ALICE_BOT('helper'), '/agent'), { identityReady: true })

  beforeEach(async () => {
    await create('helper')
    log.length = 0
  })

  it('records the key backup version, the master key and the AGENT device before handing the token over', async () => {
    deps.homeserver.backupVersion.mockResolvedValue('v7')
    deps.homeserver.masterKey.mockResolvedValue('MASTERPUB')

    expect((await issue()).statusCode).toBe(201)

    expect(deps.homeserver.backupVersion).toHaveBeenCalledWith(
      ALICE_BOT('helper')
    )
    expect(deps.homeserver.masterKey).toHaveBeenCalledWith(ALICE_BOT('helper'))
    expect((await store.find(ALICE_BOT('helper')))?.expected).toEqual({
      backupVersion: 'v7',
      masterKey: 'MASTERPUB',
      agentDeviceId: 'AGENT'
    })
  })

  it('refuses with APP.TWAKE.BOT_IDENTITY_NOT_READY, and hands over no token, while the bot has no key backup', async () => {
    deps.homeserver.backupVersion.mockResolvedValue(null)

    const response = await issue()

    expect([response.statusCode, errcode(response)]).toEqual([
      409,
      'APP.TWAKE.BOT_IDENTITY_NOT_READY'
    ])
    expect(response.body).not.toContain('syt_')
    expect(log).toEqual([])
    expect((await store.find(ALICE_BOT('helper')))?.expected).toBeNull()
  })

  it('refuses with APP.TWAKE.BOT_IDENTITY_NOT_READY while the bot has no master key', async () => {
    deps.homeserver.masterKey.mockResolvedValue(null)

    const response = await issue()

    expect([response.statusCode, errcode(response)]).toEqual([
      409,
      'APP.TWAKE.BOT_IDENTITY_NOT_READY'
    ])
    expect(log).toEqual([])
  })

  it('answers 502 when the homeserver cannot say, and hands over no token', async () => {
    deps.homeserver.backupVersion.mockRejectedValue(
      new UpstreamError('homeserver', 'down')
    )

    expect((await issue()).statusCode).toBe(502)
    expect(log).toEqual([])
  })

  it('shows a suspended bot with its status and reason, an active one as before', async () => {
    await create('other', 'Other')
    await issue()
    await store.suspend(
      ALICE_BOT('helper'),
      'unknown_device',
      (await store.find(ALICE_BOT('helper')))?.expected as Expected
    )

    expect((await ask('GET', '/bots')).json()).toEqual([
      {
        userId: ALICE_BOT('helper'),
        name: 'Helper',
        status: 'suspended',
        suspendedReason: 'unknown_device'
      },
      { userId: ALICE_BOT('other'), name: 'Other' }
    ])
  })

  it('makes a suspended bot active again with a new agent token and a fresh snapshot', async () => {
    await issue()
    await store.suspend(
      ALICE_BOT('helper'),
      'identity_changed',
      (await store.find(ALICE_BOT('helper')))?.expected as Expected
    )
    deps.homeserver.backupVersion.mockResolvedValue('v2')
    deps.homeserver.masterKey.mockResolvedValue('NEWPUB')

    expect((await issue()).statusCode).toBe(201)

    expect((await ask('GET', '/bots')).json()).toEqual([
      { userId: ALICE_BOT('helper'), name: 'Helper' }
    ])
    expect((await store.find(ALICE_BOT('helper')))?.expected).toEqual({
      backupVersion: 'v2',
      masterKey: 'NEWPUB',
      agentDeviceId: 'AGENT'
    })
  })

  it('keeps a suspended bot suspended when the new token is refused', async () => {
    await issue()
    await store.suspend(
      ALICE_BOT('helper'),
      'backup_changed',
      (await store.find(ALICE_BOT('helper')))?.expected as Expected
    )
    deps.homeserver.backupVersion.mockResolvedValue(null)

    expect((await issue()).statusCode).toBe(409)

    expect(await store.find(ALICE_BOT('helper'))).toMatchObject({
      status: 'suspended',
      suspendedReason: 'backup_changed'
    })
  })
})

describe('POST /bots/:userId/supervision', () => {
  const issue = (headers = HEADERS) =>
    ask('POST', path(ALICE_BOT('helper'), '/supervision'), undefined, headers)
  const logins = () => log.filter(line => line.startsWith('login'))
  const issued = () => logins().map(line => line.split(' ')[2] as string)

  beforeEach(async () => {
    await create('helper')
    log.length = 0
  })

  it('logs in a new SUPERVISION_ device and hands over its token, as the agent route does', async () => {
    const response = await issue()

    expect(response.statusCode).toBe(201)
    expect(response.json()).toEqual({
      accessToken: expect.stringMatching(/^syt_SUPERVISION_/) as string,
      deviceId: expect.stringMatching(/^SUPERVISION_[A-Z0-9]{8}$/) as string
    })
    const { deviceId } = response.json<{ deviceId: string }>()
    expect(log).toEqual([`login ${ALICE_BOT('helper')} ${deviceId}`])
  })

  it('gives another device on each call, and records each one', async () => {
    const first = await issue()
    const second = await issue()

    expect(first.json<{ deviceId: string }>().deviceId).not.toBe(
      second.json<{ deviceId: string }>().deviceId
    )
    expect((await store.find(ALICE_BOT('helper')))?.supervisionDevices).toEqual(
      issued()
    )
  })

  it('stores no token', async () => {
    const response = await issue()
    expect(response.statusCode).toBe(201)
    const token = response.json<{ accessToken: string }>().accessToken

    expect(
      JSON.stringify(
        await pool`select row_to_json(t) from (select * from bots) t`
      )
    ).not.toContain(token)
  })

  it('deletes the oldest device from the homeserver at the sixth, and never SUPERVISION', async () => {
    for (let n = 0; n < 5; n++) expect((await issue()).statusCode).toBe(201)
    expect(log.some(line => line.startsWith('deleteDevice'))).toBe(false)
    const [oldest, ...rest] = issued()

    expect((await issue()).statusCode).toBe(201)

    expect(log.filter(line => line.startsWith('deleteDevice'))).toEqual([
      `deleteDevice ${ALICE_BOT('helper')} ${oldest as string}`
    ])
    const recorded = (await store.find(ALICE_BOT('helper')))?.supervisionDevices
    expect(recorded).toEqual([...rest, issued()[5] as string])
  })

  it('answers 502 and gives no token when the oldest device cannot be deleted at the sixth call, keeping the five recorded', async () => {
    for (let n = 0; n < 5; n++) expect((await issue()).statusCode).toBe(201)
    const recorded = issued()
    log.length = 0
    deps.homeserver.deleteDevice.mockRejectedValueOnce(
      new UpstreamError('homeserver', 'down')
    )

    const response = await issue()

    expect(response.statusCode).toBe(502)
    expect(response.body).not.toContain('syt_')
    expect(logins()).toEqual([])
    expect((await store.find(ALICE_BOT('helper')))?.supervisionDevices).toEqual(
      recorded
    )
  })

  it('works for a suspended bot, which the owner needs it for', async () => {
    await ask('POST', path(ALICE_BOT('helper'), '/agent'), {
      identityReady: true
    })
    deps.homeserver.masterKey.mockResolvedValue('OTHER')
    expect(
      (
        await ask('POST', path(ALICE_BOT('helper'), '/agent'), {
          identityReady: true
        })
      ).statusCode
    ).toBe(409)
    expect((await store.find(ALICE_BOT('helper')))?.status).toBe('suspended')

    expect((await issue()).statusCode).toBe(201)
  })

  it('answers the preflight, and 404 when the deployment serves no bots', async () => {
    const url = path(ALICE_BOT('helper'), '/supervision')

    const preflight = await app().inject({ method: 'OPTIONS', url })
    const off = await app({ homeserver: null, hsToken: null }).inject({
      method: 'POST',
      url,
      headers: HEADERS
    })

    expect(preflight.statusCode).toBe(204)
    expect(preflight.headers['access-control-allow-origin']).toBe('*')
    expect(off.statusCode).toBe(404)
  })

  it('refuses a missing or unknown SSO token, and a user the directory does not know', async () => {
    expect((await issue({ authorization: '' })).statusCode).toBe(401)
    expect((await issue(as('sso-unknown'))).statusCode).toBe(401)
    expect((await issue(as('sso-nobody'))).statusCode).toBe(403)
    expect(log).toEqual([])
  })

  it('answers 404 M_NOT_FOUND, as for a bot that does not exist, for the bot of someone else, and does nothing', async () => {
    const theirs = await ask(
      'POST',
      path(BOB_BOT('mine'), '/supervision'),
      undefined,
      HEADERS
    )
    await create('mine', 'Mine', as('sso-bob'))
    log.length = 0

    const other = await ask('POST', path(BOB_BOT('mine'), '/supervision'))

    expect([other.statusCode, errcode(other)]).toEqual([404, 'M_NOT_FOUND'])
    expect(other.json()).toEqual(theirs.json())
    expect(log).toEqual([])
  })

  it('is limited like the other owner routes', async () => {
    const limited = {
      rateLimit: new RateLimit(1)
    }
    const call = () =>
      app(limited).inject({
        method: 'POST',
        url: path(ALICE_BOT('helper'), '/supervision'),
        headers: HEADERS
      })

    expect((await call()).statusCode).toBe(201)
    expect((await call()).statusCode).toBe(429)
  })

  it('leaves the deletion of the bot as it was: every device goes, the issued ones too', async () => {
    await issue()
    const [id] = issued() as [string]
    deps.homeserver.devices.mockResolvedValue(['SUPERVISION', 'AGENT', id])
    log.length = 0

    const response = await ask('DELETE', path(ALICE_BOT('helper')))

    expect(response.statusCode).toBe(204)
    expect(log).toEqual([
      `deleteDevice ${ALICE_BOT('helper')} SUPERVISION`,
      `deleteDevice ${ALICE_BOT('helper')} AGENT`,
      `deleteDevice ${ALICE_BOT('helper')} ${id}`,
      `deactivate ${ALICE_BOT('helper')}`
    ])
    expect(await store.find(ALICE_BOT('helper'))).toBeNull()
  })
})
