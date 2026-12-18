import type postgres from 'postgres'

export interface Bot {
  userId: string
  owner: string
  name: string
}

/** What the owner's agent was given: the bot is suspended when any of it changes. */
export interface Expected {
  backupVersion: string
  masterKey: string
  agentDeviceId: string
}

export type SuspendedReason =
  'identity_changed' | 'backup_changed' | 'unknown_device'

export interface WatchedBot extends Bot {
  status: 'active' | 'suspended'
  suspendedReason: SuspendedReason | null
  expected: Expected | null
  /** The rooms the owner limits the bot to, null for no limit. */
  scope: string[] | null
  /** The SUPERVISION_ devices the owner had issued from other browsers, oldest first. */
  supervisionDevices: string[]
}

export const MAX_SUPERVISION_DEVICES = 5

const WATCHED = `user_id as "userId", owner, name, status,
  suspended_reason as "suspendedReason", expected, scope,
  supervision_devices as "supervisionDevices"`

/** The bot accounts and who owns them, shared by every replica. */
export class Bots {
  readonly #sql: postgres.Sql

  constructor(sql: postgres.Sql) {
    this.#sql = sql
  }

  /** Creates the tables; replicas starting together wait for each other instead of racing on them. */
  async migrate(): Promise<void> {
    await this.#sql.begin(async sql => {
      await sql`select pg_advisory_xact_lock(hashtextextended('bots', 0))`
      await sql`create table if not exists bots (
        user_id text primary key,
        owner text not null,
        name text not null,
        created_at timestamptz not null default now()
      )`
      await sql`alter table bots
        add column if not exists status text not null default 'active',
        add column if not exists suspended_reason text,
        add column if not exists expected jsonb,
        add column if not exists scope jsonb,
        add column if not exists supervision_devices jsonb not null default '[]'`
      await sql`create index if not exists bots_owner on bots (owner)`
      await sql`create table if not exists bots_control (
        only_row boolean primary key default true check (only_row),
        room_id text not null
      )`
    })
  }

  /** Adds the bot unless it exists or its owner holds `quota` already; the lock per owner makes the count exact. */
  async add(bot: Bot, quota: number): Promise<'created' | 'exists' | 'quota'> {
    return this.#sql.begin(async sql => {
      await sql`select pg_advisory_xact_lock(hashtextextended(${bot.owner}, 0))`
      const [known] =
        await sql`select 1 from bots where user_id = ${bot.userId}`
      if (known) return 'exists'
      const [{ count }] = await sql<[{ count: number }]>`
        select count(*)::int as count from bots where owner = ${bot.owner}`
      if (count >= quota) return 'quota'
      await sql`insert into bots (user_id, owner, name)
        values (${bot.userId}, ${bot.owner}, ${bot.name})`
      return 'created'
    })
  }

  async list(owner: string): Promise<
    {
      userId: string
      name: string
      status?: 'suspended'
      suspendedReason?: SuspendedReason | null
    }[]
  > {
    const rows = await this.#sql<
      { userId: string; name: string; status: string; reason: string | null }[]
    >`
      select user_id as "userId", name, status, suspended_reason as reason
      from bots where owner = ${owner} order by created_at, user_id`
    return rows.map(({ userId, name, status, reason }) =>
      status === 'suspended'
        ? {
            userId,
            name,
            status,
            suspendedReason: reason as SuspendedReason | null
          }
        : { userId, name }
    )
  }

  async find(userId: string): Promise<WatchedBot | null> {
    const [row] = await this.#sql<WatchedBot[]>`
      select ${this.#sql.unsafe(WATCHED)} from bots where user_id = ${userId}`
    return row ?? null
  }

  /** Every owner of a bot, once. */
  async owners(): Promise<string[]> {
    const rows = await this.#sql<{ owner: string }[]>`
      select distinct owner from bots`
    return rows.map(row => row.owner)
  }

  /** The bots that were given a token, thus have a state to keep; a suspended one is still cleared of its devices. */
  async watched(): Promise<WatchedBot[]> {
    return this.#sql<WatchedBot[]>`
      select ${this.#sql.unsafe(WATCHED)} from bots
      where expected is not null order by created_at, user_id`
  }

  /** The bots whose owner limited them to some rooms. */
  async scoped(): Promise<{ userId: string; scope: string[] }[]> {
    return this.#sql<{ userId: string; scope: string[] }[]>`
      select user_id as "userId", scope from bots
      where scope is not null order by created_at, user_id`
  }

  /** The rooms the bot is limited to; null lifts the limit. */
  async setScope(userId: string, rooms: string[] | null): Promise<void> {
    await this.#sql`update bots
      set scope = ${rooms === null ? null : this.#sql.json(rooms)}
      where user_id = ${userId}`
  }

  /** Records an issued supervision device; the ids beyond `MAX_SUPERVISION_DEVICES` are forgotten, oldest first, and returned. */
  async addSupervisionDevice(
    userId: string,
    deviceId: string
  ): Promise<string[]> {
    return this.#sql.begin(async sql => {
      const [row] = await sql<{ devices: string[] }[]>`
        select supervision_devices as devices from bots
        where user_id = ${userId} for update`
      if (!row) return []
      const all = [...row.devices, deviceId]
      const dropped = all.slice(0, -MAX_SUPERVISION_DEVICES)
      await sql`update bots
        set supervision_devices = ${sql.json(all.slice(dropped.length))}
        where user_id = ${userId}`
      return dropped
    })
  }

  /** Records the state the bot must keep; a new one ends a suspension. */
  async snapshot(userId: string, expected: Expected): Promise<void> {
    await this
      .#sql`update bots set expected = ${this.#sql.json({ ...expected })},
      status = 'active', suspended_reason = null where user_id = ${userId}`
  }

  /** False when the bot is gone, already suspended, or holds a state other than `expected` (a token issued meanwhile): the first reason stays. */
  async suspend(
    userId: string,
    reason: SuspendedReason,
    expected: Expected
  ): Promise<boolean> {
    const rows = await this.#sql`update bots
      set status = 'suspended', suspended_reason = ${reason}
      where user_id = ${userId} and status = 'active'
        and expected = ${this.#sql.json({ ...expected })}::jsonb returning 1`
    return rows.length > 0
  }

  async rename(userId: string, name: string): Promise<void> {
    await this.#sql`update bots set name = ${name} where user_id = ${userId}`
  }

  async remove(userId: string): Promise<void> {
    await this.#sql`delete from bots where user_id = ${userId}`
  }

  /** The private room where the bots are named, made by `create` once for every replica. */
  async controlRoom(create: () => Promise<string>): Promise<string> {
    return this.#sql.begin(async sql => {
      await sql`select pg_advisory_xact_lock(hashtextextended('bots_control', 0))`
      const [row] = await sql<{ roomId: string }[]>`
        select room_id as "roomId" from bots_control`
      if (row) return row.roomId
      const roomId = await create()
      await sql`insert into bots_control (room_id) values (${roomId})`
      return roomId
    })
  }
}
