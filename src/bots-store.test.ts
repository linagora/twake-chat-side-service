import postgres from 'postgres'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { Bots } from './bots-store.ts'
import { createTestDb, type TestDb } from './testing.ts'

const ALICE = '@alice:example.org'
const BOB = '@bob:example.org'
const EXPECTED = {
  backupVersion: '3',
  masterKey: 'MASTERPUB',
  agentDeviceId: 'AGENT'
}
const bot = (owner: string, slug: string) => ({
  userId: `@bot.${owner.slice(1, owner.indexOf(':'))}.${slug}:example.org`,
  owner,
  name: slug
})

describe('Bots', () => {
  let testDb: TestDb
  let pool: postgres.Sql
  let bots: Bots

  beforeAll(async () => {
    testDb = await createTestDb()
    pool = postgres(testDb.url)
    bots = new Bots(pool)
    await bots.migrate()
  })

  beforeEach(async () => {
    await pool`truncate bots, bots_control`
  })

  afterAll(async () => {
    await pool.end()
    await testDb.drop()
  })

  it('migrates again, and from replicas starting together, without failing', async () => {
    const other = new Bots(postgres(testDb.url))

    await expect(
      Promise.all([bots.migrate(), other.migrate(), bots.migrate()])
    ).resolves.toBeDefined()
  })

  it('keeps the owner, the name and the creation date of a bot, in the table bots', async () => {
    expect(await bots.add(bot(ALICE, 'helper'), 5)).toBe('created')

    const [row] = await pool<
      { user_id: string; owner: string; name: string; created_at: Date }[]
    >`select user_id, owner, name, created_at from bots`
    expect(row).toMatchObject({
      user_id: '@bot.alice.helper:example.org',
      owner: ALICE,
      name: 'helper'
    })
    expect(row?.created_at).toBeInstanceOf(Date)
  })

  it('lists the bots of one owner only, and finds one by its id', async () => {
    await bots.add(bot(ALICE, 'one'), 5)
    await bots.add(bot(BOB, 'two'), 5)

    expect(await bots.list(ALICE)).toEqual([
      { userId: '@bot.alice.one:example.org', name: 'one' }
    ])
    expect(await bots.find('@bot.bob.two:example.org')).toMatchObject({
      owner: BOB
    })
    expect(await bots.find('@bot.bob.none:example.org')).toBeNull()
  })

  it('refuses the same bot twice', async () => {
    await bots.add(bot(ALICE, 'helper'), 5)

    expect(await bots.add(bot(ALICE, 'helper'), 5)).toBe('exists')
  })

  it('never holds more bots of an owner than the quota, even when asked together', async () => {
    const results = await Promise.all(
      Array.from({ length: 9 }, (_, n) =>
        bots.add(bot(ALICE, `bot-${String(n)}`), 5)
      )
    )

    expect(results.filter(r => r === 'created')).toHaveLength(5)
    expect(results.filter(r => r === 'quota')).toHaveLength(4)
    expect(await bots.add(bot(BOB, 'mine'), 5)).toBe('created')
  })

  it('renames and removes a bot', async () => {
    await bots.add(bot(ALICE, 'helper'), 5)

    await bots.rename('@bot.alice.helper:example.org', 'Better')
    expect(await bots.list(ALICE)).toEqual([
      { userId: '@bot.alice.helper:example.org', name: 'Better' }
    ])

    await bots.remove('@bot.alice.helper:example.org')
    expect(await bots.list(ALICE)).toEqual([])
    expect(await bots.add(bot(ALICE, 'helper'), 5)).toBe('created')
  })

  it('makes the control room once, whatever the replicas asking together', async () => {
    let made = 0
    const create = async () => {
      made += 1
      await new Promise(resolve => setTimeout(resolve, 30))
      return `!control-${String(made)}:example.org`
    }

    const rooms = await Promise.all([
      bots.controlRoom(create),
      new Bots(pool).controlRoom(create),
      bots.controlRoom(create)
    ])

    expect(made).toBe(1)
    expect(new Set(rooms)).toEqual(new Set(['!control-1:example.org']))
    expect(await bots.controlRoom(create)).toBe('!control-1:example.org')
  })
})

describe('Bots supervision', () => {
  let testDb: TestDb
  let pool: postgres.Sql
  let bots: Bots
  const HELPER = '@bot.alice.helper:example.org'

  beforeAll(async () => {
    testDb = await createTestDb()
    pool = postgres(testDb.url)
    bots = new Bots(pool)
    await bots.migrate()
  })

  beforeEach(async () => {
    await pool`truncate bots, bots_control`
    await bots.add(bot(ALICE, 'helper'), 5)
  })

  afterAll(async () => {
    await pool.end()
    await testDb.drop()
  })

  it('starts active and unwatched: nothing expected until an agent token is issued', async () => {
    expect(await bots.find(HELPER)).toMatchObject({
      status: 'active',
      suspendedReason: null,
      expected: null
    })
    expect(await bots.watched()).toEqual([])
  })

  it('records the state a bot is expected to keep, and watches it', async () => {
    await bots.snapshot(HELPER, EXPECTED)

    expect(await bots.find(HELPER)).toMatchObject({
      status: 'active',
      expected: EXPECTED
    })
    expect((await bots.watched()).map(b => b.userId)).toEqual([HELPER])
  })

  it('keeps the last snapshot only', async () => {
    await bots.snapshot(HELPER, EXPECTED)
    await bots.snapshot(HELPER, { ...EXPECTED, backupVersion: '4' })

    expect((await bots.find(HELPER))?.expected).toEqual({
      ...EXPECTED,
      backupVersion: '4'
    })
  })

  it('suspends with a reason once, and the second suspension changes nothing', async () => {
    await bots.snapshot(HELPER, EXPECTED)

    expect(await bots.suspend(HELPER, 'unknown_device', EXPECTED)).toBe(true)
    expect(await bots.suspend(HELPER, 'backup_changed', EXPECTED)).toBe(false)

    expect(await bots.find(HELPER)).toMatchObject({
      status: 'suspended',
      suspendedReason: 'unknown_device'
    })
  })

  it('keeps watching a suspended bot, to take the devices a failed deletion left', async () => {
    await bots.snapshot(HELPER, EXPECTED)
    await bots.suspend(HELPER, 'unknown_device', EXPECTED)

    expect(await bots.watched()).toMatchObject([
      { userId: HELPER, status: 'suspended' }
    ])
  })

  it('lists the distinct owners of its bots', async () => {
    await bots.add(bot(ALICE, 'one'), 5)
    await bots.add(bot(ALICE, 'two'), 5)
    await bots.add(bot(BOB, 'one'), 5)

    expect((await bots.owners()).sort()).toEqual([ALICE, BOB])
  })

  it('suspends only the state the pass compared: a token issued meanwhile makes it a no-op', async () => {
    await bots.snapshot(HELPER, EXPECTED)
    const reissued = { ...EXPECTED, masterKey: 'NEWPUB' }
    await bots.snapshot(HELPER, reissued)

    expect(await bots.suspend(HELPER, 'identity_changed', EXPECTED)).toBe(false)

    expect(await bots.find(HELPER)).toMatchObject({
      status: 'active',
      suspendedReason: null,
      expected: reissued
    })
    expect(await bots.suspend(HELPER, 'identity_changed', reissued)).toBe(true)
  })

  it('takes a new snapshot as the end of a suspension', async () => {
    await bots.snapshot(HELPER, EXPECTED)
    await bots.suspend(HELPER, 'identity_changed', EXPECTED)

    await bots.snapshot(HELPER, { ...EXPECTED, masterKey: 'NEWPUB' })

    expect(await bots.find(HELPER)).toMatchObject({
      status: 'active',
      suspendedReason: null,
      expected: { ...EXPECTED, masterKey: 'NEWPUB' }
    })
    expect((await bots.watched()).map(b => b.userId)).toEqual([HELPER])
  })

  it('lists an active bot as before and a suspended one with its status and reason', async () => {
    await bots.add(bot(ALICE, 'other'), 5)
    await bots.snapshot(HELPER, EXPECTED)
    await bots.suspend(HELPER, 'backup_changed', EXPECTED)

    expect(await bots.list(ALICE)).toEqual([
      {
        userId: HELPER,
        name: 'helper',
        status: 'suspended',
        suspendedReason: 'backup_changed'
      },
      { userId: '@bot.alice.other:example.org', name: 'other' }
    ])
  })

  it('suspends nothing for a bot that does not exist', async () => {
    expect(
      await bots.suspend(
        '@bot.alice.none:example.org',
        'unknown_device',
        EXPECTED
      )
    ).toBe(false)
  })

  describe('the rooms the owner limits a bot to', () => {
    const ROOMS = ['!a:example.org', '!b:example.org']

    it('has no limit by default', async () => {
      await bots.add(bot(ALICE, 'helper'), 5)

      expect((await bots.find(HELPER))?.scope).toBeNull()
      expect(await bots.scoped()).toEqual([])
    })

    it('keeps the rooms and reads them back, an empty list included', async () => {
      await bots.add(bot(ALICE, 'helper'), 5)

      await bots.setScope(HELPER, ROOMS)
      expect((await bots.find(HELPER))?.scope).toEqual(ROOMS)

      await bots.setScope(HELPER, [])
      expect((await bots.find(HELPER))?.scope).toEqual([])
    })

    it('lifts the limit with null', async () => {
      await bots.add(bot(ALICE, 'helper'), 5)
      await bots.setScope(HELPER, ROOMS)

      await bots.setScope(HELPER, null)

      expect((await bots.find(HELPER))?.scope).toBeNull()
      expect(await bots.scoped()).toEqual([])
    })

    it('lists the limited bots with their rooms, and only them', async () => {
      await bots.add(bot(ALICE, 'helper'), 5)
      await bots.add(bot(ALICE, 'other'), 5)
      await bots.add(bot(BOB, 'two'), 5)
      await bots.setScope(HELPER, ROOMS)
      await bots.setScope('@bot.bob.two:example.org', [])

      expect(
        (await bots.scoped()).sort((a, b) => a.userId.localeCompare(b.userId))
      ).toEqual([
        { userId: HELPER, scope: ROOMS },
        { userId: '@bot.bob.two:example.org', scope: [] }
      ])
    })

    it('changes nothing for a bot that does not exist', async () => {
      await bots.setScope('@bot.alice.none:example.org', ROOMS)

      expect(await bots.scoped()).toEqual([])
    })

    it('migrates a table made before the scopes, keeping its bots', async () => {
      await pool`drop table bots`
      await pool`create table bots (
        user_id text primary key,
        owner text not null,
        name text not null,
        created_at timestamptz not null default now()
      )`
      await pool`insert into bots (user_id, owner, name) values (${HELPER}, ${ALICE}, 'helper')`

      await bots.migrate()

      expect((await bots.find(HELPER))?.scope).toBeNull()
    })
  })

  it('migrates a table made before supervision, keeping its bots', async () => {
    await pool`drop table bots`
    await pool`create table bots (
      user_id text primary key,
      owner text not null,
      name text not null,
      created_at timestamptz not null default now()
    )`
    await pool`insert into bots (user_id, owner, name) values (${HELPER}, ${ALICE}, 'helper')`

    await bots.migrate()

    expect(await bots.list(ALICE)).toEqual([{ userId: HELPER, name: 'helper' }])
    await bots.snapshot(HELPER, EXPECTED)
    expect((await bots.find(HELPER))?.expected).toEqual(EXPECTED)
  })

  describe('supervision devices issued from other browsers', () => {
    const device = (n: number) => `SUPERVISION_${String(n).padStart(8, '0')}`

    beforeEach(async () => {
      await bots.add(bot(ALICE, 'helper'), 5)
    })

    it('has none on a new bot, watched or not', async () => {
      expect((await bots.find(HELPER))?.supervisionDevices).toEqual([])
      await bots.snapshot(HELPER, EXPECTED)
      expect((await bots.watched())[0]?.supervisionDevices).toEqual([])
    })

    it('records the devices in order, dropping none up to five', async () => {
      for (let n = 1; n <= 5; n++) {
        expect(await bots.addSupervisionDevice(HELPER, device(n))).toEqual([])
      }

      expect((await bots.find(HELPER))?.supervisionDevices).toEqual(
        [1, 2, 3, 4, 5].map(device)
      )
    })

    it('returns the oldest device to drop, and forgets it, when a sixth is recorded', async () => {
      for (let n = 1; n <= 5; n++) {
        await bots.addSupervisionDevice(HELPER, device(n))
      }

      expect(await bots.addSupervisionDevice(HELPER, device(6))).toEqual([
        device(1)
      ])

      expect((await bots.find(HELPER))?.supervisionDevices).toEqual(
        [2, 3, 4, 5, 6].map(device)
      )
    })

    it('keeps the devices of each bot apart', async () => {
      const other = '@bot.alice.other:example.org'
      await bots.add(bot(ALICE, 'other'), 5)

      await bots.addSupervisionDevice(HELPER, device(1))

      expect((await bots.find(other))?.supervisionDevices).toEqual([])
    })

    it('keeps them across a new agent token', async () => {
      await bots.addSupervisionDevice(HELPER, device(1))

      await bots.snapshot(HELPER, EXPECTED)

      expect((await bots.find(HELPER))?.supervisionDevices).toEqual([device(1)])
    })

    it('migrates a table made before them, with no device', async () => {
      await pool`alter table bots drop column if exists supervision_devices`

      await bots.migrate()

      expect((await bots.find(HELPER))?.supervisionDevices).toEqual([])
    })
  })
})
