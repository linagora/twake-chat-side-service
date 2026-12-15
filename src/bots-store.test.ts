import postgres from 'postgres'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { Bots } from './bots-store.ts'
import { createTestDb, type TestDb } from './testing.ts'

const ALICE = '@alice:example.org'
const BOB = '@bob:example.org'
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
