import { Refusal } from './openid.ts'
import { call, readJson, UpstreamError } from './upstream.ts'

const DISCOVERY_PATH = '/.well-known/openid-configuration'
const LOCALPART = /^[a-z0-9._=\-/+]+$/

export interface SsoSettings {
  /** The OIDC client of this service, which the SSO lets introspect. */
  clientId: string
  clientSecret: string
  /** The clients whose tokens may call: Twake Chat's. None, none may. */
  botClientIds: string[]
}

/** The Twake SSO: who stands behind an access token it issued, and whom it was issued to. */
export class Sso {
  readonly #issuer: string
  readonly #fetch: typeof fetch
  readonly #settings: SsoSettings
  #endpoints: { userinfo: string; introspection: string } | undefined

  constructor(
    issuerUrl: string,
    fetcher: typeof fetch = fetch,
    settings: SsoSettings = { clientId: '', clientSecret: '', botClientIds: [] }
  ) {
    this.#issuer = issuerUrl.replace(/\/+$/, '')
    this.#fetch = fetcher
    this.#settings = settings
  }

  /**
   * The username of the token, the `preferred_username` Synapse maps to the
   * Matrix localpart; null when the SSO rejects it or it was issued to a client
   * that may not call.
   */
  async usernameOf(accessToken: string): Promise<string | null> {
    const { userinfo, introspection } = await this.#discover()
    if (!(await this.#mayCall(introspection, accessToken))) return null
    const response = await call(
      'sso',
      userinfo,
      { headers: { authorization: `Bearer ${accessToken}` } },
      undefined,
      this.#fetch
    )
    if (response.status === 401) return null
    const { preferred_username: username } = await readJson(
      'sso',
      'userinfo',
      response
    )
    const localpart = typeof username === 'string' ? username.toLowerCase() : ''
    if (!LOCALPART.test(localpart)) {
      throw new Refusal(403, 'M_FORBIDDEN', 'The SSO knows no username for you')
    }

    return localpart
  }

  /** RFC 7662: the token is active and was issued to, or for, a client allowed to call. */
  async #mayCall(endpoint: string, accessToken: string): Promise<boolean> {
    const { clientId, clientSecret, botClientIds } = this.#settings
    const response = await call(
      'sso',
      endpoint,
      {
        method: 'POST',
        headers: {
          authorization: `Basic ${btoa(`${clientId}:${clientSecret}`)}`,
          'content-type': 'application/x-www-form-urlencoded'
        },
        body: new URLSearchParams({
          token: accessToken,
          token_type_hint: 'access_token'
        })
      },
      undefined,
      this.#fetch
    )
    const {
      active,
      client_id: clientOf,
      aud
    } = await readJson('sso', 'introspection', response)
    if (active !== true) return false
    const audiences: unknown[] = Array.isArray(aud) ? aud : [aud]
    const named = [clientOf, ...audiences]
    return named.some(id => typeof id === 'string' && botClientIds.includes(id))
  }

  async #discover(): Promise<{ userinfo: string; introspection: string }> {
    if (this.#endpoints) return this.#endpoints
    const response = await call(
      'sso',
      `${this.#issuer}${DISCOVERY_PATH}`,
      {},
      undefined,
      this.#fetch
    )
    const {
      userinfo_endpoint: userinfo,
      introspection_endpoint: introspection
    } = await readJson('sso', DISCOVERY_PATH, response)
    if (typeof userinfo !== 'string' || typeof introspection !== 'string') {
      throw new UpstreamError(
        'sso',
        `${DISCOVERY_PATH} names no userinfo or introspection`
      )
    }
    this.#endpoints = { userinfo, introspection }

    return this.#endpoints
  }
}
