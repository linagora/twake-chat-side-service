import { describe, expect, it, vi } from 'vitest'
import { Refusal } from './openid.ts'
import { Sso } from './sso.ts'
import { UpstreamError } from './upstream.ts'

const ISSUER = 'https://sso.example.org'
const USERINFO = 'https://sso.example.org/oauth2/userinfo'

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' }
  })

const urlOf = (input: Parameters<typeof fetch>[0]) =>
  new URL(input instanceof Request ? input.url : input).href

function sso(
  userinfo: () => Response = () => json(200, { email: 'alice@example.org' })
) {
  const fetcher = vi.fn<typeof fetch>((input, init) => {
    const url = urlOf(input)
    void init
    if (url === `${ISSUER}/.well-known/openid-configuration`) {
      return Promise.resolve(json(200, { userinfo_endpoint: USERINFO }))
    }
    if (url === USERINFO) return Promise.resolve(userinfo())
    return Promise.resolve(json(404, {}))
  })
  return { sso: new Sso(`${ISSUER}/`, fetcher), fetcher }
}

describe('Sso', () => {
  it('reads the email of the Twake SSO access token at the userinfo endpoint its discovery names', async () => {
    const { sso: client, fetcher } = sso()

    expect(await client.emailOf('sso-token')).toBe('alice@example.org')

    const userinfo = fetcher.mock.calls.find(([url]) => urlOf(url) === USERINFO)
    expect(userinfo?.[1]?.headers).toMatchObject({
      authorization: 'Bearer sso-token'
    })
  })

  it('answers null when the SSO rejects the token', async () => {
    const { sso: client } = sso(() => json(401, { error: 'invalid_token' }))

    expect(await client.emailOf('stale')).toBeNull()
  })

  it('refuses a token whose userinfo holds no email', async () => {
    const { sso: client } = sso(() => json(200, { sub: 'x' }))

    await expect(client.emailOf('t')).rejects.toMatchObject({
      status: 403
    })
    await expect(client.emailOf('t')).rejects.toBeInstanceOf(Refusal)
  })

  it('refuses a userinfo whose email is not verified, as one with no email', async () => {
    const { sso: client } = sso(() =>
      json(200, { email: 'alice@example.org', email_verified: false })
    )

    await expect(client.emailOf('t')).rejects.toBeInstanceOf(Refusal)
    await expect(client.emailOf('t')).rejects.toMatchObject({ status: 403 })
  })

  it('accepts a verified email, and one whose verification the SSO does not state', async () => {
    const verified = sso(() =>
      json(200, { email: 'Alice@example.org', email_verified: true })
    )
    const silent = sso(() => json(200, { email: 'alice@example.org' }))

    expect(await verified.sso.emailOf('t')).toBe('alice@example.org')
    expect(await silent.sso.emailOf('t')).toBe('alice@example.org')
  })

  it('fails as an upstream when the SSO is down or has no discovery', async () => {
    const down = new Sso(
      ISSUER,
      vi.fn<typeof fetch>(() => Promise.resolve(json(500, {})))
    )

    await expect(down.emailOf('t')).rejects.toBeInstanceOf(UpstreamError)
  })
})
