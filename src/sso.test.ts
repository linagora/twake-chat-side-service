import { describe, expect, it, vi } from 'vitest'
import { Refusal } from './openid.ts'
import { Sso } from './sso.ts'
import { UpstreamError } from './upstream.ts'

const ISSUER = 'https://sso.example.org'
const USERINFO = 'https://sso.example.org/oauth2/userinfo'
const INTROSPECT = 'https://sso.example.org/oauth2/introspect'

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' }
  })

const urlOf = (input: Parameters<typeof fetch>[0]) =>
  new URL(input instanceof Request ? input.url : input).href

function sso(
  userinfo: () => Response = () => json(200, { email: 'alice@example.org' }),
  introspection: () => Response = () =>
    json(200, { active: true, client_id: 'chat' }),
  discovery: Record<string, unknown> = {
    userinfo_endpoint: USERINFO,
    introspection_endpoint: INTROSPECT
  }
) {
  const fetcher = vi.fn<typeof fetch>((input, init) => {
    const url = urlOf(input)
    void init
    if (url === `${ISSUER}/.well-known/openid-configuration`) {
      return Promise.resolve(json(200, discovery))
    }
    if (url === USERINFO) return Promise.resolve(userinfo())
    if (url === INTROSPECT) return Promise.resolve(introspection())
    return Promise.resolve(json(404, {}))
  })
  return {
    sso: new Sso(`${ISSUER}/`, fetcher, {
      clientId: 'side-service',
      clientSecret: 's3cret',
      botClientIds: ['chat', 'chat-dev']
    }),
    fetcher
  }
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

  describe('the audience of the token', () => {
    const urls = (fetcher: ReturnType<typeof sso>['fetcher']) =>
      fetcher.mock.calls.map(([input]) => urlOf(input))

    it('introspects the token as the service, before it reads the userinfo', async () => {
      const { sso: client, fetcher } = sso()

      await client.emailOf('sso-token')

      const calls = urls(fetcher)
      expect(calls.indexOf(INTROSPECT)).toBeGreaterThan(-1)
      expect(calls.indexOf(INTROSPECT)).toBeLessThan(calls.indexOf(USERINFO))
      const [, init] =
        fetcher.mock.calls.find(([input]) => urlOf(input) === INTROSPECT) ?? []
      expect(init?.method).toBe('POST')
      expect(new Headers(init?.headers).get('authorization')).toBe(
        `Basic ${btoa('side-service:s3cret')}`
      )
      const body = init?.body
      expect(body).toBeDefined()
      expect(String(body as string | URLSearchParams)).toContain(
        'token=sso-token'
      )
    })

    it('answers null, and reads no userinfo, for a token that is not active', async () => {
      const { sso: client, fetcher } = sso(undefined, () =>
        json(200, { active: false })
      )

      expect(await client.emailOf('t')).toBeNull()
      expect(urls(fetcher)).not.toContain(USERINFO)
    })

    it('answers null for a token issued to a client that may not call', async () => {
      const { sso: client, fetcher } = sso(undefined, () =>
        json(200, { active: true, client_id: 'drive' })
      )

      expect(await client.emailOf('t')).toBeNull()
      expect(urls(fetcher)).not.toContain(USERINFO)
    })

    it('answers null for an active token that names no client and no audience', async () => {
      const { sso: client } = sso(undefined, () => json(200, { active: true }))

      expect(await client.emailOf('t')).toBeNull()
    })

    it('accepts any allowed client id, or an allowed audience, a string or a list', async () => {
      for (const body of [
        { active: true, client_id: 'chat-dev' },
        { active: true, client_id: 'drive', aud: ['drive', 'chat'] },
        { active: true, aud: 'chat' }
      ]) {
        const { sso: client } = sso(undefined, () => json(200, body))

        expect(await client.emailOf('t')).toBe('alice@example.org')
      }
    })

    it('fails as an upstream, never accepting, when the introspection is down or refuses the service', async () => {
      for (const status of [500, 401]) {
        const { sso: client, fetcher } = sso(undefined, () => json(status, {}))

        await expect(client.emailOf('t')).rejects.toBeInstanceOf(UpstreamError)
        expect(urls(fetcher)).not.toContain(USERINFO)
      }
    })

    it('fails as an upstream when the discovery names no introspection endpoint', async () => {
      const { sso: client } = sso(undefined, undefined, {
        userinfo_endpoint: USERINFO
      })

      await expect(client.emailOf('t')).rejects.toBeInstanceOf(UpstreamError)
    })
  })
})
