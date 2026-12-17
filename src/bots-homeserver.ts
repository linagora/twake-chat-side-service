import { call, readJson, UpstreamError } from './upstream.ts'

export interface BotsHomeserverSettings {
  url: string
  asToken: string
  senderLocalpart: string
  serverName: string
  /** The `hs_token` of the registration: what the module of Synapse accepts. */
  hsToken?: string
  fetch?: typeof fetch
}

export const SUPERVISION = 'SUPERVISION'
export const AGENT = 'AGENT'

const localpartOf = (userId: string) => userId.slice(1, userId.indexOf(':'))

/** What a bot is made of, asked of the homeserver with the `as_token` of the registration of the bots: the Matrix API only, never the admin one. */
export class BotsHomeserver {
  readonly #url: string
  readonly #asToken: string
  readonly #hsToken: string | undefined
  readonly #sender: string
  readonly #fetch: typeof fetch

  constructor(settings: BotsHomeserverSettings) {
    this.#url = settings.url.replace(/\/+$/, '')
    this.#asToken = settings.asToken
    this.#hsToken = settings.hsToken
    this.#sender = `@${settings.senderLocalpart}:${settings.serverName}`
    this.#fetch = settings.fetch ?? fetch
  }

  async register(userId: string): Promise<void> {
    const response = await this.#send('POST', '/register', {
      body: {
        type: 'm.login.application_service',
        username: localpartOf(userId),
        inhibit_login: true
      }
    })
    if (response.status === 400) {
      const body = (await response
        .clone()
        .json()
        .catch(() => null)) as {
        errcode?: unknown
      } | null
      if (body?.errcode === 'M_USER_IN_USE') throw new UserIdTakenError()
    }
    this.#check('/register', response)
  }

  async login(
    userId: string,
    deviceId: string
  ): Promise<{ accessToken: string; deviceId: string }> {
    const body = await this.#json('POST', '/login', {
      body: {
        type: 'm.login.application_service',
        identifier: { type: 'm.id.user', user: localpartOf(userId) },
        device_id: deviceId
      }
    })
    if (typeof body.access_token !== 'string') {
      throw new UpstreamError('homeserver', '/login answered no access token')
    }

    return { accessToken: body.access_token, deviceId }
  }

  /** A device already gone is deleted. */
  async deleteDevice(userId: string, deviceId: string): Promise<void> {
    const response = await this.#send(
      'DELETE',
      `/devices/${encodeURIComponent(deviceId)}`,
      { query: { user_id: userId } }
    )
    if (response.status !== 404) this.#check(`/devices/${deviceId}`, response)
  }

  async devices(userId: string): Promise<string[]> {
    const response = await this.#send('GET', '/devices', {
      query: { user_id: userId }
    })
    if (await isUnknownAccount(response)) return []
    const { devices } = await readJson('homeserver', '/devices', response)

    return Array.isArray(devices)
      ? devices.map(device =>
          String((device as { device_id: unknown }).device_id)
        )
      : []
  }

  /** The version of the key backup of the bot, none while it has no backup. */
  async backupVersion(userId: string): Promise<string | null> {
    const response = await this.#send('GET', '/room_keys/version', {
      query: { user_id: userId }
    })
    if (response.status === 404) return null
    const { version } = await readJson(
      'homeserver',
      '/room_keys/version',
      response
    )
    return typeof version === 'string' ? version : null
  }

  /** The public master cross-signing key of the bot, none while it has none. */
  async masterKey(userId: string): Promise<string | null> {
    const { master_keys: masters } = await this.#json('POST', '/keys/query', {
      query: { user_id: userId },
      body: { device_keys: { [userId]: [] } }
    })
    const keys = (
      masters as Record<string, { keys?: Record<string, string> }> | undefined
    )?.[userId]?.keys
    return Object.values(keys ?? {})[0] ?? null
  }

  /** The rooms the bot is in, none for an account the homeserver does not know. */
  async joinedRooms(userId: string): Promise<string[]> {
    const response = await this.#send('GET', '/joined_rooms', {
      query: { user_id: userId }
    })
    if (await isUnknownAccount(response)) return []
    const { joined_rooms: rooms } = await readJson(
      'homeserver',
      '/joined_rooms',
      response
    )
    if (!Array.isArray(rooms)) {
      throw new UpstreamError('homeserver', '/joined_rooms answered no list')
    }

    return rooms.map(String)
  }

  /** Makes the bot leave the room, as the bot. */
  async leave(userId: string, roomId: string): Promise<void> {
    await this.#ok('POST', `/rooms/${encodeURIComponent(roomId)}/leave`, {
      query: { user_id: userId }
    })
  }

  async deactivate(userId: string): Promise<void> {
    const response = await this.#send('POST', '/account/deactivate', {
      query: { user_id: userId },
      body: { erase: true }
    })
    if (!(await isUnknownAccount(response))) {
      this.#check('/account/deactivate', response)
    }
  }

  /** Which of these owners the homeserver has deactivated, asked of its module with the `hs_token`. */
  async deactivatedOwners(owners: string[]): Promise<string[]> {
    if (!this.#hsToken) {
      throw new UpstreamError('homeserver', 'no hs_token to ask with')
    }
    const response = await call(
      'homeserver',
      `${this.#url}/_twake/bots/deactivated-owners`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${this.#hsToken}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({ owners })
      },
      undefined,
      this.#fetch
    )
    const { deactivated } = await readJson(
      'homeserver',
      '/_twake/bots/deactivated-owners',
      response
    )
    if (!Array.isArray(deactivated)) {
      throw new UpstreamError(
        'homeserver',
        'deactivated-owners answered no list'
      )
    }

    return deactivated.map(String)
  }

  /** A private room of the sender alone, where the names of the bots are written. */
  async createControlRoom(): Promise<string> {
    const { room_id: roomId } = await this.#json('POST', '/createRoom', {
      body: { preset: 'private_chat', visibility: 'private', name: 'Bots' }
    })
    if (typeof roomId !== 'string') {
      throw new UpstreamError('homeserver', '/createRoom answered no room id')
    }

    return roomId
  }

  async setName(roomId: string, userId: string, name: string): Promise<void> {
    await this.#ok(
      'PUT',
      `/rooms/${encodeURIComponent(roomId)}/state/app.twake.bot.profile/${encodeURIComponent(localpartOf(userId))}`,
      { query: { user_id: this.#sender }, body: { name } }
    )
  }

  #check(path: string, response: Response): void {
    if (!response.ok) {
      throw new UpstreamError(
        'homeserver',
        `${path} answered ${String(response.status)}`
      )
    }
  }

  async #ok(method: string, path: string, options: Options): Promise<void> {
    this.#check(path, await this.#send(method, path, options))
  }

  async #json(
    method: string,
    path: string,
    options: Options
  ): Promise<Record<string, unknown>> {
    return readJson('homeserver', path, await this.#send(method, path, options))
  }

  #send(
    method: string,
    path: string,
    { query, body }: Options
  ): Promise<Response> {
    const search = query ? `?${new URLSearchParams(query).toString()}` : ''
    return call(
      'homeserver',
      `${this.#url}/_matrix/client/v3${path}${search}`,
      {
        method,
        headers: {
          authorization: `Bearer ${this.#asToken}`,
          ...(body && { 'content-type': 'application/json' })
        },
        ...(body && { body: JSON.stringify(body) })
      },
      undefined,
      this.#fetch
    )
  }
}

/** Synapse keeps the id of a deleted account reserved. */
export class UserIdTakenError extends Error {
  constructor() {
    super('The id is taken')
    this.name = 'UserIdTakenError'
  }
}

/** Synapse answers 404 M_UNKNOWN for an account that does not exist. */
async function isUnknownAccount(response: Response): Promise<boolean> {
  if (response.status !== 404) return false
  const body = (await response
    .clone()
    .json()
    .catch(() => null)) as {
    errcode?: unknown
  } | null
  return body?.errcode === 'M_UNKNOWN'
}

interface Options {
  query?: Record<string, string>
  body?: Record<string, unknown>
}
