import postgres from 'postgres'
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi
} from 'vitest'
import type { BotsHomeserver } from './bots-homeserver.ts'
import { Bots } from './bots-store.ts'
import { checkBot, watchBots } from './bots-watch.ts'
import { createTestDb, type TestDb } from './testing.ts'
import { UpstreamError } from './upstream.ts'

const ALICE = '@alice:example.org'
const HELPER = '@bot.alice.helper:example.org'
const OTHER = '@bot.alice.other:example.org'
const EXPECTED = {
  backupVersion: 'v1',
  masterKey: 'MASTER',
  agentDeviceId: 'AGENT'
}

type Homeserver = Pick<
  BotsHomeserver,
  | 'devices'
  | 'deleteDevice'
  | 'backupVersion'
  | 'masterKey'
  | 'deactivate'
  | 'deactivatedOwners'
  | 'joinedRooms'
  | 'leave'
>

let testDb: TestDb
let pool: postgres.Sql
let store: Bots
let deleted: string[]

/** A bot whose state is the snapshot, until a test changes it. */
function homeserver(): {
  [K in keyof Homeserver]: ReturnType<typeof vi.fn<Homeserver[K]>>
} {
  return {
    devices: vi.fn<Homeserver['devices']>(() =>
      Promise.resolve(['SUPERVISION', 'AGENT'])
    ),
    deleteDevice: vi.fn<Homeserver['deleteDevice']>((userId, deviceId) => {
      deleted.push(`${userId} ${deviceId}`)
      return Promise.resolve()
    }),
    backupVersion: vi.fn<Homeserver['backupVersion']>(() =>
      Promise.resolve('v1')
    ),
    masterKey: vi.fn<Homeserver['masterKey']>(() => Promise.resolve('MASTER')),
    deactivate: vi.fn<Homeserver['deactivate']>(() => Promise.resolve()),
    deactivatedOwners: vi.fn<Homeserver['deactivatedOwners']>(() =>
      Promise.resolve([])
    ),
    joinedRooms: vi.fn<Homeserver['joinedRooms']>(() => Promise.resolve([])),
    leave: vi.fn<Homeserver['leave']>(() => Promise.resolve())
  }
}

async function watchedBot(userId = HELPER) {
  const slug = userId.split('.')[2]?.split(':')[0] ?? 'x'
  await store.add({ userId, owner: ALICE, name: slug }, 5)
  await store.snapshot(userId, EXPECTED)
  const bot = await store.find(userId)
  if (!bot) throw new Error('bot not made')
  return bot
}

beforeAll(async () => {
  testDb = await createTestDb()
  pool = postgres(testDb.url)
  store = new Bots(pool)
  await store.migrate()
})

beforeEach(async () => {
  await pool`truncate bots, bots_control`
  deleted = []
})

afterAll(async () => {
  await pool.end()
  await testDb.drop()
})

describe('checkBot', () => {
  it('leaves a bot alone while it has the supervision and the agent devices, its backup and its master key', async () => {
    const hs = homeserver()
    const bot = await watchedBot()

    expect(await checkBot({ bots: store, homeserver: hs }, bot)).toBeNull()

    expect(hs.devices).toHaveBeenCalledWith(HELPER)
    expect(hs.backupVersion).toHaveBeenCalledWith(HELPER)
    expect(hs.masterKey).toHaveBeenCalledWith(HELPER)
    expect(deleted).toEqual([])
    expect((await store.find(HELPER))?.status).toBe('active')
  })

  it('leaves a bot alone when its agent device is not there, the owner having revoked it', async () => {
    const hs = homeserver()
    hs.devices.mockResolvedValue(['SUPERVISION'])

    expect(
      await checkBot({ bots: store, homeserver: hs }, await watchedBot())
    ).toBeNull()
    expect((await store.find(HELPER))?.status).toBe('active')
  })

  it('does not look at a bot that never had an agent token', async () => {
    const hs = homeserver()
    await store.add({ userId: HELPER, owner: ALICE, name: 'helper' }, 5)
    const bot = await store.find(HELPER)

    expect(
      await checkBot(
        { bots: store, homeserver: hs },
        bot as NonNullable<typeof bot>
      )
    ).toBeNull()

    expect(hs.devices).not.toHaveBeenCalled()
    expect((await store.find(HELPER))?.status).toBe('active')
  })

  it('suspends for an unknown device, deleting it and the AGENT device but not SUPERVISION', async () => {
    const hs = homeserver()
    hs.devices.mockResolvedValue(['SUPERVISION', 'AGENT', 'EVIL'])

    const reason = await checkBot(
      { bots: store, homeserver: hs },
      await watchedBot()
    )

    expect(reason).toBe('unknown_device')
    expect(deleted.sort()).toEqual([`${HELPER} AGENT`, `${HELPER} EVIL`])
    expect(await store.find(HELPER)).toMatchObject({
      status: 'suspended',
      suspendedReason: 'unknown_device'
    })
  })

  it('takes the AGENT name for unknown once the recorded agent device is another one', async () => {
    const hs = homeserver()
    const bot = await watchedBot()
    await store.snapshot(HELPER, { ...EXPECTED, agentDeviceId: 'AGENT2' })

    const reason = await checkBot(
      { bots: store, homeserver: hs },
      (await store.find(bot.userId)) as NonNullable<typeof bot>
    )

    expect(reason).toBe('unknown_device')
  })

  it('suspends when the key backup version changed, and deletes the agent devices', async () => {
    const hs = homeserver()
    hs.backupVersion.mockResolvedValue('v2')

    const reason = await checkBot(
      { bots: store, homeserver: hs },
      await watchedBot()
    )

    expect(reason).toBe('backup_changed')
    expect(deleted).toEqual([`${HELPER} AGENT`])
    expect(await store.find(HELPER)).toMatchObject({
      status: 'suspended',
      suspendedReason: 'backup_changed'
    })
  })

  it('suspends when the key backup is gone', async () => {
    const hs = homeserver()
    hs.backupVersion.mockResolvedValue(null)

    expect(
      await checkBot({ bots: store, homeserver: hs }, await watchedBot())
    ).toBe('backup_changed')
  })

  it('suspends when the master key changed', async () => {
    const hs = homeserver()
    hs.masterKey.mockResolvedValue('OTHERPUB')

    const reason = await checkBot(
      { bots: store, homeserver: hs },
      await watchedBot()
    )

    expect(reason).toBe('identity_changed')
    expect(deleted).toEqual([`${HELPER} AGENT`])
    expect(await store.find(HELPER)).toMatchObject({
      status: 'suspended',
      suspendedReason: 'identity_changed'
    })
  })

  it('suspends when the master key is gone', async () => {
    const hs = homeserver()
    hs.masterKey.mockResolvedValue(null)

    expect(
      await checkBot({ bots: store, homeserver: hs }, await watchedBot())
    ).toBe('identity_changed')
  })

  it('gives identity_changed when everything changed at once, then backup_changed before unknown_device', async () => {
    const all = homeserver()
    all.devices.mockResolvedValue(['SUPERVISION', 'AGENT', 'EVIL'])
    all.backupVersion.mockResolvedValue('v2')
    all.masterKey.mockResolvedValue('OTHERPUB')

    expect(
      await checkBot({ bots: store, homeserver: all }, await watchedBot())
    ).toBe('identity_changed')
    expect(deleted.sort()).toEqual([`${HELPER} AGENT`, `${HELPER} EVIL`])

    const two = homeserver()
    two.devices.mockResolvedValue(['SUPERVISION', 'AGENT', 'EVIL'])
    two.backupVersion.mockResolvedValue('v2')
    expect(
      await checkBot({ bots: store, homeserver: two }, await watchedBot(OTHER))
    ).toBe('backup_changed')
    expect(await store.find(OTHER)).toMatchObject({
      suspendedReason: 'backup_changed'
    })
  })

  it('deletes the devices a suspended bot still holds, other than SUPERVISION, and suspends nothing again', async () => {
    const hs = homeserver()
    hs.devices.mockResolvedValue(['SUPERVISION', 'AGENT', 'EVIL'])
    hs.deleteDevice.mockRejectedValueOnce(
      new UpstreamError('homeserver', 'down')
    )
    await checkBot({ bots: store, homeserver: hs }, await watchedBot()).catch(
      () => undefined
    )
    const suspended = await store.find(HELPER)
    const again = homeserver()
    again.devices.mockResolvedValue(['SUPERVISION', 'AGENT', 'EVIL'])
    again.backupVersion.mockResolvedValue('v9')
    deleted = []

    expect(
      await checkBot(
        { bots: store, homeserver: again },
        suspended as NonNullable<typeof suspended>
      )
    ).toBeNull()

    expect(deleted.sort()).toEqual([`${HELPER} AGENT`, `${HELPER} EVIL`])
    expect(await store.find(HELPER)).toMatchObject({
      status: 'suspended',
      suspendedReason: 'unknown_device'
    })
  })

  it('deletes nothing of a suspended bot that holds SUPERVISION alone', async () => {
    const hs = homeserver()
    hs.devices.mockResolvedValue(['SUPERVISION', 'EVIL'])
    await checkBot({ bots: store, homeserver: hs }, await watchedBot())
    const suspended = await store.find(HELPER)
    const again = homeserver()
    again.devices.mockResolvedValue(['SUPERVISION'])
    deleted = []

    await checkBot(
      { bots: store, homeserver: again },
      suspended as NonNullable<typeof suspended>
    )

    expect(deleted).toEqual([])
  })

  it('does not suspend on an answer it could not get, and says so', async () => {
    const hs = homeserver()
    hs.masterKey.mockRejectedValue(new UpstreamError('homeserver', 'down'))

    await expect(
      checkBot({ bots: store, homeserver: hs }, await watchedBot())
    ).rejects.toBeInstanceOf(UpstreamError)

    expect(deleted).toEqual([])
    expect((await store.find(HELPER))?.status).toBe('active')
  })
  it('suspends and deletes nothing when the owner re-issued the agent token during the pass', async () => {
    const hs = homeserver()
    const bot = await watchedBot()
    const reissued = { ...EXPECTED, masterKey: 'NEWPUB' }
    hs.devices.mockImplementation(async () => {
      await store.snapshot(HELPER, reissued)
      return ['SUPERVISION', 'AGENT', 'EVIL']
    })

    await checkBot({ bots: store, homeserver: hs }, bot)

    expect(deleted).toEqual([])
    expect(await store.find(HELPER)).toMatchObject({
      status: 'active',
      suspendedReason: null,
      expected: reissued
    })
  })

  it('suspends before it deletes devices, so that a failed deletion leaves the bot suspended', async () => {
    const hs = homeserver()
    hs.devices.mockResolvedValue(['SUPERVISION', 'AGENT', 'EVIL'])
    hs.deleteDevice.mockRejectedValue(new UpstreamError('homeserver', 'down'))

    await expect(
      checkBot({ bots: store, homeserver: hs }, await watchedBot())
    ).rejects.toBeInstanceOf(UpstreamError)

    expect(await store.find(HELPER)).toMatchObject({
      status: 'suspended',
      suspendedReason: 'unknown_device'
    })
  })
})

describe('watchBots logs', () => {
  let stop: (() => void) | undefined
  afterEach(() => {
    stop?.()
  })

  it('logs the failure of a check and of the listing under the key err', async () => {
    const hs = homeserver()
    await watchedBot(HELPER)
    hs.devices.mockRejectedValue(new UpstreamError('homeserver', 'down'))
    const warn = vi.fn<(fields: object, message: string) => void>()

    stop = watchBots({
      bots: store,
      homeserver: hs,
      intervalMs: 60_000,
      log: { warn }
    })

    await vi.waitFor(() => {
      expect(warn).toHaveBeenCalled()
    })
    for (const [fields] of warn.mock.calls) {
      expect(fields).toHaveProperty('err')
      expect(fields).not.toHaveProperty('failure')
    }
  })
})

describe('watchBots listing failure', () => {
  it('logs it under the key err', async () => {
    const warn = vi.fn<(fields: object, message: string) => void>()

    const stop = watchBots({
      bots: {
        suspend: store.suspend.bind(store),
        watched: () => Promise.reject(new Error('db down'))
      },
      homeserver: homeserver(),
      intervalMs: 60_000,
      log: { warn }
    })

    await vi.waitFor(() => {
      expect(warn).toHaveBeenCalled()
    })
    stop()
    expect(warn.mock.calls[0]?.[0]).toHaveProperty('err')
    expect(warn.mock.calls[0]?.[0]).not.toHaveProperty('failure')
  })
})

describe('watchBots', () => {
  let stop: (() => void) | undefined

  afterEach(() => {
    stop?.()
    stop = undefined
  })

  it('checks every active bot, over and over, at the interval', async () => {
    const hs = homeserver()
    await watchedBot(HELPER)
    await watchedBot(OTHER)

    stop = watchBots({ bots: store, homeserver: hs, intervalMs: 10 })

    await vi.waitFor(() => {
      expect(
        hs.masterKey.mock.calls.filter(([id]) => id === HELPER).length
      ).toBeGreaterThanOrEqual(2)
      expect(
        hs.masterKey.mock.calls.filter(([id]) => id === OTHER).length
      ).toBeGreaterThanOrEqual(2)
    })
  })

  it('checks at once, without waiting for the first interval, then every interval', async () => {
    const hs = homeserver()
    await watchedBot(HELPER)

    stop = watchBots({ bots: store, homeserver: hs, intervalMs: 60_000 })

    await vi.waitFor(() => {
      expect(hs.masterKey).toHaveBeenCalledWith(HELPER)
    })
  })

  it('suspends a bot that changed, then only clears what a failed deletion left', async () => {
    const hs = homeserver()
    await watchedBot(HELPER)
    hs.devices
      .mockResolvedValueOnce(['SUPERVISION', 'AGENT', 'EVIL'])
      .mockResolvedValue(['SUPERVISION'])

    stop = watchBots({ bots: store, homeserver: hs, intervalMs: 10 })

    await vi.waitFor(async () => {
      expect((await store.find(HELPER))?.status).toBe('suspended')
    })
    await new Promise(resolve => setTimeout(resolve, 80))
    expect(deleted.sort()).toEqual([`${HELPER} AGENT`, `${HELPER} EVIL`])
    expect((await store.find(HELPER))?.suspendedReason).toBe('unknown_device')
  })

  it('goes on with the other bots when the check of one fails', async () => {
    const hs = homeserver()
    await watchedBot(HELPER)
    await watchedBot(OTHER)
    hs.devices.mockImplementation(userId =>
      userId === HELPER
        ? Promise.reject(new UpstreamError('homeserver', 'down'))
        : Promise.resolve(['SUPERVISION', 'AGENT', 'EVIL'])
    )

    stop = watchBots({ bots: store, homeserver: hs, intervalMs: 10 })

    await vi.waitFor(async () => {
      expect((await store.find(OTHER))?.status).toBe('suspended')
    })
    expect((await store.find(HELPER))?.status).toBe('active')
  })

  it('checks one bot at a time, a slow sweep never overlapping the next', async () => {
    const hs = homeserver()
    await watchedBot(HELPER)
    await watchedBot(OTHER)
    let inFlight = 0
    let most = 0
    hs.devices.mockImplementation(async () => {
      inFlight += 1
      most = Math.max(most, inFlight)
      await new Promise(resolve => setTimeout(resolve, 40))
      inFlight -= 1
      return ['SUPERVISION', 'AGENT']
    })

    stop = watchBots({ bots: store, homeserver: hs, intervalMs: 5 })

    await vi.waitFor(() => {
      expect(hs.devices.mock.calls.length).toBeGreaterThanOrEqual(4)
    })
    expect(most).toBe(1)
  })

  it('stops when told to', async () => {
    const hs = homeserver()
    await watchedBot(HELPER)

    stop = watchBots({ bots: store, homeserver: hs, intervalMs: 10 })
    await vi.waitFor(() => {
      expect(hs.devices).toHaveBeenCalled()
    })
    stop()
    await new Promise(resolve => setTimeout(resolve, 40))
    const calls = hs.devices.mock.calls.length
    await new Promise(resolve => setTimeout(resolve, 80))

    expect(hs.devices.mock.calls.length).toBe(calls)
  })
})

describe('watchBots, the owners that were deactivated', () => {
  const BOB = '@bob:example.org'
  const BOBS = '@bot.bob.helper:example.org'
  let stop: (() => void) | undefined
  afterEach(() => {
    stop?.()
  })

  async function bobsBot() {
    await store.add({ userId: BOBS, owner: BOB, name: 'helper' }, 5)
  }
  const ids = async () =>
    (await pool<{ userId: string }[]>`select user_id as "userId" from bots`)
      .map(row => row.userId)
      .sort()

  it('sends each pass the distinct owners of the bots', async () => {
    const hs = homeserver()
    await watchedBot(HELPER)
    await store.add({ userId: OTHER, owner: ALICE, name: 'other' }, 5)
    await bobsBot()

    stop = watchBots({ bots: store, homeserver: hs, intervalMs: 60_000 })

    await vi.waitFor(() => {
      expect(hs.deactivatedOwners).toHaveBeenCalled()
    })
    expect([...(hs.deactivatedOwners.mock.calls[0]?.[0] ?? [])].sort()).toEqual(
      [ALICE, BOB]
    )
  })

  it('deletes every bot of each owner the homeserver names, and only theirs', async () => {
    const hs = homeserver()
    await watchedBot(HELPER)
    await store.add({ userId: OTHER, owner: ALICE, name: 'other' }, 5)
    await bobsBot()
    hs.deactivatedOwners.mockResolvedValue([ALICE])

    stop = watchBots({ bots: store, homeserver: hs, intervalMs: 60_000 })

    await vi.waitFor(async () => {
      expect(await ids()).toEqual([BOBS])
    })
    expect(hs.deactivate.mock.calls.map(([id]) => id).sort()).toEqual([
      HELPER,
      OTHER
    ])
    expect(deleted).toContain(`${HELPER} SUPERVISION`)
  })

  it('goes on with the other bots and owners when one deletion fails, and logs it under err', async () => {
    const hs = homeserver()
    const warn = vi.fn<(fields: object, message: string) => void>()
    await watchedBot(HELPER)
    await store.add({ userId: OTHER, owner: ALICE, name: 'other' }, 5)
    await bobsBot()
    hs.deactivatedOwners.mockResolvedValue([ALICE, BOB])
    hs.deactivate.mockImplementation(id =>
      id === HELPER
        ? Promise.reject(new UpstreamError('homeserver', 'down'))
        : Promise.resolve()
    )

    stop = watchBots({
      bots: store,
      homeserver: hs,
      intervalMs: 60_000,
      log: { warn }
    })

    await vi.waitFor(async () => {
      expect(await ids()).toEqual([HELPER])
    })
    const failure = warn.mock.calls.find(([fields]) => 'err' in fields)
    expect(failure).toBeDefined()
  })

  it('changes nothing, and logs under err, when the homeserver cannot say', async () => {
    const hs = homeserver()
    const warn = vi.fn<(fields: object, message: string) => void>()
    await watchedBot(HELPER)
    hs.deactivatedOwners.mockRejectedValue(
      new UpstreamError('homeserver', 'down')
    )

    stop = watchBots({
      bots: store,
      homeserver: hs,
      intervalMs: 60_000,
      log: { warn }
    })

    await vi.waitFor(() => {
      expect(warn.mock.calls.some(([fields]) => 'err' in fields)).toBe(true)
    })
    expect(await ids()).toEqual([HELPER])
    expect(hs.deactivate).not.toHaveBeenCalled()
  })
})

describe('watchBots, the rooms the owners limited the bots to', () => {
  const A = '!a:example.org'
  const B = '!b:example.org'
  let stop: (() => void) | undefined
  afterEach(() => {
    stop?.()
  })

  async function limited(userId: string, rooms: string[] | null) {
    await store.add({ userId, owner: ALICE, name: 'x' }, 5)
    await store.setScope(userId, rooms)
  }

  it('makes a limited bot leave the rooms outside its list, on each pass', async () => {
    const hs = homeserver()
    hs.joinedRooms.mockResolvedValue([A, B])
    await limited(HELPER, [A])

    stop = watchBots({ bots: store, homeserver: hs, intervalMs: 10 })

    await vi.waitFor(() => {
      expect(hs.leave.mock.calls.length).toBeGreaterThanOrEqual(2)
    })
    expect(hs.joinedRooms).toHaveBeenCalledWith(HELPER)
    expect(
      hs.leave.mock.calls.every(call => call[0] === HELPER && call[1] === B)
    ).toBe(true)
  })

  it('leaves a bot in the rooms of its list, and a bot with no limit anywhere', async () => {
    const hs = homeserver()
    hs.joinedRooms.mockResolvedValue([A, B])
    await limited(HELPER, [A, B])
    await limited(OTHER, null)

    stop = watchBots({ bots: store, homeserver: hs, intervalMs: 10 })

    await vi.waitFor(() => {
      expect(hs.joinedRooms).toHaveBeenCalled()
    })
    await new Promise(resolve => setTimeout(resolve, 40))
    expect(hs.leave).not.toHaveBeenCalled()
    expect(hs.joinedRooms.mock.calls.every(call => call[0] === HELPER)).toBe(
      true
    )
  })

  it('goes on with the other bots when one fails, and logs it under err', async () => {
    const hs = homeserver()
    const warn = vi.fn<(fields: object, message: string) => void>()
    hs.joinedRooms.mockImplementation(userId =>
      userId === HELPER
        ? Promise.reject(new UpstreamError('homeserver', 'down'))
        : Promise.resolve([A, B])
    )
    await limited(HELPER, [])
    await limited(OTHER, [])

    stop = watchBots({
      bots: store,
      homeserver: hs,
      intervalMs: 60_000,
      log: { warn }
    })

    await vi.waitFor(() => {
      expect(hs.leave).toHaveBeenCalledWith(OTHER, B)
    })
    expect(warn.mock.calls.some(([fields]) => 'err' in fields)).toBe(true)
  })
})

describe('checkBot, supervision devices issued from other browsers', () => {
  const ISSUED = 'SUPERVISION_AB12CD34'
  const HIDDEN = 'SUPERVISION_ZZ99ZZ99'

  it('takes a recorded one for a known device, and leaves the bot active', async () => {
    const hs = homeserver()
    const bot = await watchedBot()
    await store.addSupervisionDevice(HELPER, ISSUED)
    hs.devices.mockResolvedValue(['SUPERVISION', 'AGENT', ISSUED])

    const reason = await checkBot(
      { bots: store, homeserver: hs },
      (await store.find(bot.userId)) as NonNullable<typeof bot>
    )

    expect(reason).toBeNull()
    expect(deleted).toEqual([])
    expect((await store.find(HELPER))?.status).toBe('active')
  })

  it('suspends for a device under that prefix the store did not record, and deletes it', async () => {
    const hs = homeserver()
    hs.devices.mockResolvedValue(['SUPERVISION', 'AGENT', HIDDEN])

    const reason = await checkBot(
      { bots: store, homeserver: hs },
      await watchedBot()
    )

    expect(reason).toBe('unknown_device')
    expect(deleted.sort()).toEqual([`${HELPER} AGENT`, `${HELPER} ${HIDDEN}`])
  })

  it('keeps a recorded one when it suspends, deleting the agent and the others', async () => {
    const hs = homeserver()
    const bot = await watchedBot()
    await store.addSupervisionDevice(HELPER, ISSUED)
    hs.devices.mockResolvedValue(['SUPERVISION', 'AGENT', ISSUED, 'EVIL'])

    const reason = await checkBot(
      { bots: store, homeserver: hs },
      (await store.find(bot.userId)) as NonNullable<typeof bot>
    )

    expect(reason).toBe('unknown_device')
    expect(deleted.sort()).toEqual([`${HELPER} AGENT`, `${HELPER} EVIL`])
  })

  it('keeps a recorded one of a bot already suspended', async () => {
    const hs = homeserver()
    hs.devices.mockResolvedValue(['SUPERVISION', 'EVIL'])
    await checkBot({ bots: store, homeserver: hs }, await watchedBot())
    await store.addSupervisionDevice(HELPER, ISSUED)
    const suspended = await store.find(HELPER)
    const again = homeserver()
    again.devices.mockResolvedValue(['SUPERVISION', ISSUED, 'AGENT'])
    deleted = []

    await checkBot(
      { bots: store, homeserver: again },
      suspended as NonNullable<typeof suspended>
    )

    expect(deleted).toEqual([`${HELPER} AGENT`])
  })
})
