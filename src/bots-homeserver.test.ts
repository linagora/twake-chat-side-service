import { describe, expect, it, vi } from 'vitest'
import { BotsHomeserver } from './bots-homeserver.ts'
import { UpstreamError } from './upstream.ts'

const BOT = '@bot.alice.helper:example.org'
const AS_TOKEN = 'bots-as-token'
const HS_TOKEN = 'bots-hs-token'

interface Seen {
  method: string
  path: string
  query: Record<string, string>
  authorization: string | null
  body: unknown
}

function homeserver(
  answer: (seen: Seen) => { status?: number; body?: unknown } = () => ({})
) {
  const seen: Seen[] = []
  const urlOf = (input: Parameters<typeof fetch>[0]) =>
    new URL(input instanceof Request ? input.url : input)
  const fetcher = vi.fn<typeof fetch>((input, init) => {
    const url = urlOf(input)
    const entry: Seen = {
      method: init?.method ?? 'GET',
      path: decodeURIComponent(url.pathname),
      query: Object.fromEntries(url.searchParams),
      authorization: new Headers(init?.headers).get('authorization'),
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : null
    }
    seen.push(entry)
    const { status = 200, body = {} } = answer(entry)
    return Promise.resolve(
      new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' }
      })
    )
  })
  return {
    seen,
    client: new BotsHomeserver({
      url: 'http://synapse:8008/',
      asToken: AS_TOKEN,
      hsToken: HS_TOKEN,
      senderLocalpart: '_twake_bots',
      serverName: 'example.org',
      fetch: fetcher
    })
  }
}

describe('BotsHomeserver', () => {
  it('registers the account as an application service, without logging in', async () => {
    const { client, seen } = homeserver()

    await client.register(BOT)

    expect(seen).toEqual([
      {
        method: 'POST',
        path: '/_matrix/client/v3/register',
        query: {},
        authorization: `Bearer ${AS_TOKEN}`,
        body: {
          type: 'm.login.application_service',
          username: 'bot.alice.helper',
          inhibit_login: true
        }
      }
    ])
  })

  it('logs in a named device as the bot and gives its token', async () => {
    const { client, seen } = homeserver(() => ({
      body: { access_token: 'syt_bot', device_id: 'SUPERVISION' }
    }))

    const login = await client.login(BOT, 'SUPERVISION')

    expect(login).toEqual({ accessToken: 'syt_bot', deviceId: 'SUPERVISION' })
    expect(seen[0]).toMatchObject({
      method: 'POST',
      path: '/_matrix/client/v3/login',
      authorization: `Bearer ${AS_TOKEN}`,
      body: {
        type: 'm.login.application_service',
        identifier: { type: 'm.id.user', user: 'bot.alice.helper' },
        device_id: 'SUPERVISION'
      }
    })
  })

  it('deletes a device with the as_token alone, and takes one already gone for deleted', async () => {
    const { client, seen } = homeserver(() => ({
      status: 404,
      body: { errcode: 'M_NOT_FOUND' }
    }))

    await expect(client.deleteDevice(BOT, 'AGENT')).resolves.toBeUndefined()

    expect(seen[0]).toEqual({
      method: 'DELETE',
      path: '/_matrix/client/v3/devices/AGENT',
      query: { user_id: BOT },
      authorization: `Bearer ${AS_TOKEN}`,
      body: null
    })
  })

  it('lists the devices of the bot', async () => {
    const { client, seen } = homeserver(() => ({
      body: { devices: [{ device_id: 'SUPERVISION' }, { device_id: 'AGENT' }] }
    }))

    expect(await client.devices(BOT)).toEqual(['SUPERVISION', 'AGENT'])
    expect(seen[0]).toMatchObject({
      method: 'GET',
      path: '/_matrix/client/v3/devices',
      query: { user_id: BOT }
    })
  })

  it('deactivates the account and erases it', async () => {
    const { client, seen } = homeserver()

    await client.deactivate(BOT)

    expect(seen[0]).toMatchObject({
      method: 'POST',
      path: '/_matrix/client/v3/account/deactivate',
      query: { user_id: BOT },
      body: { erase: true }
    })
  })

  it('makes a private control room as the sender of the registration', async () => {
    const { client, seen } = homeserver(() => ({
      body: { room_id: '!control:example.org' }
    }))

    expect(await client.createControlRoom()).toBe('!control:example.org')
    expect(seen[0]).toMatchObject({
      method: 'POST',
      path: '/_matrix/client/v3/createRoom',
      authorization: `Bearer ${AS_TOKEN}`
    })
    expect(seen[0]?.query).toEqual({})
    expect(JSON.stringify(seen[0]?.body)).toMatch(/private/)
  })

  it('names a bot in the control room by a state event keyed by its localpart', async () => {
    const { client, seen } = homeserver()

    await client.setName('!control:example.org', BOT, 'Helper')

    expect(seen[0]).toMatchObject({
      method: 'PUT',
      path: '/_matrix/client/v3/rooms/!control:example.org/state/app.twake.bot.profile/bot.alice.helper',
      body: { name: 'Helper' }
    })
  })

  it('reads the version of the key backup of the bot, as the bot, and none when it has no backup', async () => {
    const { client, seen } = homeserver(() => ({
      body: {
        version: '7',
        algorithm: 'm.megolm_backup.v1.curve25519-aes-sha2'
      }
    }))

    expect(await client.backupVersion(BOT)).toBe('7')
    expect(seen[0]).toEqual({
      method: 'GET',
      path: '/_matrix/client/v3/room_keys/version',
      query: { user_id: BOT },
      authorization: `Bearer ${AS_TOKEN}`,
      body: null
    })

    const none = homeserver(() => ({
      status: 404,
      body: { errcode: 'M_NOT_FOUND', error: 'Unknown backup version' }
    }))
    expect(await none.client.backupVersion(BOT)).toBeNull()
  })

  it('reads the master cross-signing key of the bot, as the bot, and none when it has none', async () => {
    const { client, seen } = homeserver(() => ({
      body: {
        master_keys: {
          [BOT]: {
            user_id: BOT,
            usage: ['master'],
            keys: { 'ed25519:MASTERPUB': 'MASTERPUB' }
          }
        }
      }
    }))

    expect(await client.masterKey(BOT)).toBe('MASTERPUB')
    expect(seen[0]).toEqual({
      method: 'POST',
      path: '/_matrix/client/v3/keys/query',
      query: { user_id: BOT },
      authorization: `Bearer ${AS_TOKEN}`,
      body: { device_keys: { [BOT]: [] } }
    })

    const none = homeserver(() => ({ body: { master_keys: {} } }))
    expect(await none.client.masterKey(BOT)).toBeNull()
  })

  it('fails as an upstream when it cannot read the backup or the master key, and stays on the Matrix API', async () => {
    const { client, seen } = homeserver(() => ({
      status: 500,
      body: { errcode: 'M_UNKNOWN' }
    }))

    await expect(client.backupVersion(BOT)).rejects.toBeInstanceOf(
      UpstreamError
    )
    await expect(client.masterKey(BOT)).rejects.toBeInstanceOf(UpstreamError)
    expect(seen.every(call => !call.path.includes('_synapse'))).toBe(true)
  })

  it('fails as an upstream when the homeserver refuses, and never calls the Synapse admin API', async () => {
    const { client, seen } = homeserver(() => ({
      status: 500,
      body: { errcode: 'M_UNKNOWN' }
    }))

    await expect(client.register(BOT)).rejects.toBeInstanceOf(UpstreamError)
    await expect(client.login(BOT, 'AGENT')).rejects.toBeInstanceOf(
      UpstreamError
    )
    await expect(client.deactivate(BOT)).rejects.toBeInstanceOf(UpstreamError)
    expect(seen.every(call => !call.path.includes('_synapse'))).toBe(true)
  })

  it('lists no device for an account that does not exist (404 M_UNKNOWN)', async () => {
    const { client } = homeserver(() => ({
      status: 404,
      body: { errcode: 'M_UNKNOWN', error: 'Unknown user' }
    }))

    expect(await client.devices(BOT)).toEqual([])
  })

  it('deactivates an account that does not exist as done (404 M_UNKNOWN)', async () => {
    const { client } = homeserver(() => ({
      status: 404,
      body: { errcode: 'M_UNKNOWN', error: 'Unknown user' }
    }))

    await expect(client.deactivate(BOT)).resolves.toBeUndefined()
  })

  it.each([
    ['null JSON', 'null'],
    ['text', 'not json'],
    ['another errcode', '{"errcode":"M_NOT_FOUND"}']
  ])(
    'treats a 404 whose body is %s as a failure of the homeserver, not as an unknown account',
    async (_name, text) => {
      const client = new BotsHomeserver({
        url: 'http://synapse:8008',
        asToken: AS_TOKEN,
        senderLocalpart: '_twake_bots',
        serverName: 'example.org',
        fetch: () => Promise.resolve(new Response(text, { status: 404 }))
      })

      await expect(client.devices(BOT)).rejects.toBeInstanceOf(UpstreamError)
      await expect(client.deactivate(BOT)).rejects.toBeInstanceOf(UpstreamError)
    }
  )

  it('asks the module of the homeserver which owners are deactivated, with the hs_token', async () => {
    const { client, seen } = homeserver(() => ({
      body: { deactivated: ['@alice:example.org'] }
    }))

    expect(
      await client.deactivatedOwners(['@alice:example.org', '@bob:example.org'])
    ).toEqual(['@alice:example.org'])

    expect(seen).toEqual([
      {
        method: 'POST',
        path: '/_twake/bots/deactivated-owners',
        query: {},
        authorization: `Bearer ${HS_TOKEN}`,
        body: { owners: ['@alice:example.org', '@bob:example.org'] }
      }
    ])
  })

  it('fails as an upstream when the module refuses or answers no list', async () => {
    for (const answer of [{ status: 500 }, { body: { deactivated: 'all' } }]) {
      const { client } = homeserver(() => answer)

      await expect(
        client.deactivatedOwners(['@a:example.org'])
      ).rejects.toBeInstanceOf(UpstreamError)
    }
  })

  it('lists the rooms the bot is in, as the bot through the application service', async () => {
    const { client, seen } = homeserver(() => ({
      body: { joined_rooms: ['!a:example.org', '!b:example.org'] }
    }))

    expect(await client.joinedRooms(BOT)).toEqual([
      '!a:example.org',
      '!b:example.org'
    ])

    expect(seen).toEqual([
      {
        method: 'GET',
        path: '/_matrix/client/v3/joined_rooms',
        query: { user_id: BOT },
        authorization: `Bearer ${AS_TOKEN}`,
        body: null
      }
    ])
  })

  it('lists no room for an account the homeserver does not know, and fails as an upstream on no list', async () => {
    const unknown = homeserver(() => ({
      status: 404,
      body: { errcode: 'M_UNKNOWN' }
    }))
    expect(await unknown.client.joinedRooms(BOT)).toEqual([])

    for (const answer of [{ status: 500 }, { body: { joined_rooms: 'all' } }]) {
      const { client } = homeserver(() => answer)

      await expect(client.joinedRooms(BOT)).rejects.toBeInstanceOf(
        UpstreamError
      )
    }
  })

  it('makes the bot leave a room, as the bot through the application service', async () => {
    const { client, seen } = homeserver()

    await client.leave(BOT, '!a:example.org')

    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatchObject({
      method: 'POST',
      path: '/_matrix/client/v3/rooms/!a:example.org/leave',
      query: { user_id: BOT },
      authorization: `Bearer ${AS_TOKEN}`
    })
  })

  it('fails as an upstream when the homeserver refuses the leave', async () => {
    const { client } = homeserver(() => ({ status: 500 }))

    await expect(client.leave(BOT, '!a:example.org')).rejects.toBeInstanceOf(
      UpstreamError
    )
  })
})
