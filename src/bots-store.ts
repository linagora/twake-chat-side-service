import type postgres from 'postgres'

export interface Bot {
  userId: string
  owner: string
  name: string
}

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

  async list(owner: string): Promise<{ userId: string; name: string }[]> {
    return this.#sql<{ userId: string; name: string }[]>`
      select user_id as "userId", name from bots
      where owner = ${owner} order by created_at, user_id`
  }

  async find(userId: string): Promise<Bot | null> {
    const [row] = await this.#sql<Bot[]>`
      select user_id as "userId", owner, name from bots where user_id = ${userId}`
    return row ?? null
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
