import { Refusal } from './openid.ts'
import { call, readJson, UpstreamError } from './upstream.ts'

const DISCOVERY_PATH = '/.well-known/openid-configuration'

/** The Twake SSO: who stands behind an access token it issued. */
export class Sso {
  readonly #issuer: string
  readonly #fetch: typeof fetch
  #userinfo: string | undefined

  constructor(issuerUrl: string, fetcher: typeof fetch = fetch) {
    this.#issuer = issuerUrl.replace(/\/+$/, '')
    this.#fetch = fetcher
  }

  /** The email of the token, null when the SSO rejects it. */
  async emailOf(accessToken: string): Promise<string | null> {
    const endpoint = await this.#endpoint()
    const response = await call(
      'sso',
      endpoint,
      { headers: { authorization: `Bearer ${accessToken}` } },
      undefined,
      this.#fetch
    )
    if (response.status === 401) return null
    const { email, email_verified: verified } = await readJson(
      'sso',
      'userinfo',
      response
    )
    if (typeof email !== 'string' || !email || verified === false) {
      throw new Refusal(403, 'M_FORBIDDEN', 'The SSO knows no email for you')
    }

    return email.toLowerCase()
  }

  async #endpoint(): Promise<string> {
    if (this.#userinfo) return this.#userinfo
    const response = await call(
      'sso',
      `${this.#issuer}${DISCOVERY_PATH}`,
      {},
      undefined,
      this.#fetch
    )
    const { userinfo_endpoint: endpoint } = await readJson(
      'sso',
      DISCOVERY_PATH,
      response
    )
    if (typeof endpoint !== 'string') {
      throw new UpstreamError('sso', `${DISCOVERY_PATH} names no userinfo`)
    }
    this.#userinfo = endpoint

    return endpoint
  }
}
