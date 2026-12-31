import { describe, expect, it } from 'vitest'
import { loadConfig } from './config.ts'

const REQUIRED = {
  AS_TOKEN: 'as',
  MATRIX_HOMESERVER_URL: 'http://synapse:8008',
  MATRIX_SERVER_NAME: 'example.org',
  DATABASE_URL: 'postgres://db/visio',
  MEET_URL: 'https://meet.example.org',
  MEET_CLIENT_ID: 'chat',
  MEET_CLIENT_SECRET: 'meet-secret',
  MEET_SERVICE_ACCOUNT_EMAIL: 'calls@example.org',
  LDAP_URL: 'ldap://ldap',
  LDAP_BASE: 'ou=users,dc=example,dc=org'
}

describe('loadConfig', () => {
  it('reads the environment, with its defaults', () => {
    expect(loadConfig(REQUIRED)).toEqual({
      ...REQUIRED,
      LDAP_UID_ATTRIBUTE: 'uid',
      ACTIVITY_EXCHANGE: 'activity',
      ASSISTANTS_SCOPE: 'openid',
      ASSISTANTS_REQUESTS_PER_MINUTE: 60,
      ANALYTICS_BATCHES_PER_MINUTE: 60,
      BOTS_SENDER_LOCALPART: '_twake_bots',
      HTTP_HOST: '0.0.0.0',
      HTTP_PORT: 8080,
      TRUST_PROXY_HOPS: 0,
      LOG_LEVEL: 'info'
    })
  })

  it('reads the broker and the organization attribute, both optional', () => {
    expect(loadConfig(REQUIRED)).not.toHaveProperty('AMQP_URL')
    expect(
      loadConfig({
        ...REQUIRED,
        AMQP_URL: 'amqp://rabbitmq:5672',
        LDAP_ORG_ATTRIBUTE: 'twakeOrganization'
      })
    ).toMatchObject({
      AMQP_URL: 'amqp://rabbitmq:5672',
      LDAP_ORG_ATTRIBUTE: 'twakeOrganization'
    })
    expect(() => loadConfig({ ...REQUIRED, AMQP_URL: 'http://x' })).toThrow(
      'AMQP_URL'
    )
  })

  it('reads the token of the Synapse stats, optional', () => {
    expect(loadConfig(REQUIRED)).not.toHaveProperty('SERVER_STATS_TOKEN')
    expect(
      loadConfig({
        ...REQUIRED,
        SERVER_STATS_TOKEN: 's3cr3t-0f-the-phone-home'
      })
    ).toMatchObject({ SERVER_STATS_TOKEN: 's3cr3t-0f-the-phone-home' })
    expect(
      loadConfig({ ...REQUIRED, SERVER_STATS_TOKEN: '' })
    ).not.toHaveProperty('SERVER_STATS_TOKEN')
  })

  it('receives the events of Synapse with a broker only', () => {
    expect(
      loadConfig({
        ...REQUIRED,
        HS_TOKEN: 'hs',
        AMQP_URL: 'amqp://rabbitmq:5672',
        ACTIVITY_EXCHANGE: 'activity-test'
      })
    ).toMatchObject({ HS_TOKEN: 'hs', ACTIVITY_EXCHANGE: 'activity-test' })
    expect(() => loadConfig({ ...REQUIRED, HS_TOKEN: 'hs' })).toThrow(
      'AMQP_URL: required with HS_TOKEN'
    )
  })

  it('tells the people of one organization with the attribute that names it only', () => {
    expect(
      loadConfig({
        ...REQUIRED,
        ACTIVITY_ORGANIZATION: 'acme',
        LDAP_ORG_ATTRIBUTE: 'twakeOrganizationId'
      })
    ).toMatchObject({ ACTIVITY_ORGANIZATION: 'acme' })
    expect(() =>
      loadConfig({ ...REQUIRED, ACTIVITY_ORGANIZATION: 'acme' })
    ).toThrow('LDAP_ORG_ATTRIBUTE: required with ACTIVITY_ORGANIZATION')
  })

  it('takes an empty variable as unset', () => {
    expect(loadConfig({ ...REQUIRED, HTTP_PORT: '' }).HTTP_PORT).toBe(8080)
  })

  it('names every missing or invalid variable', () => {
    expect(() =>
      loadConfig({ ...REQUIRED, AS_TOKEN: '', DATABASE_URL: 'mysql://db' })
    ).toThrow(/AS_TOKEN.*DATABASE_URL|DATABASE_URL.*AS_TOKEN/)
  })

  it('wants the password of a bind DN', () => {
    expect(() =>
      loadConfig({ ...REQUIRED, LDAP_BIND_DN: 'cn=admin,dc=example,dc=org' })
    ).toThrow('LDAP_BIND_PASSWORD: required with LDAP_BIND_DN')
  })

  it('reads the broker of the billing messages, optional', () => {
    expect(loadConfig(REQUIRED)).not.toHaveProperty('BILLING_AMQP_URL')
    expect(
      loadConfig({ ...REQUIRED, BILLING_AMQP_URL: 'amqps://rabbitmq:5671' })
    ).toMatchObject({ BILLING_AMQP_URL: 'amqps://rabbitmq:5671' })
    expect(() =>
      loadConfig({ ...REQUIRED, BILLING_AMQP_URL: 'http://x' })
    ).toThrow('BILLING_AMQP_URL')
  })

  it('serves the assistants with the whole harness only', () => {
    const harness = {
      ASSISTANTS_URL: 'http://apisix/b2b/agents',
      ASSISTANTS_TOKEN_URL: 'https://auth.example.org/oauth2/token',
      ASSISTANTS_CLIENT_ID: 'chat-side-service',
      ASSISTANTS_CLIENT_SECRET: 'secret'
    }

    expect(loadConfig({ ...REQUIRED, ...harness })).toMatchObject(harness)
    expect(() =>
      loadConfig({ ...REQUIRED, ASSISTANTS_URL: harness.ASSISTANTS_URL })
    ).toThrow('ASSISTANTS_TOKEN_URL: required with the others')
  })

  it('serves the public pages with their address and the one of Chat only', () => {
    expect(() =>
      loadConfig({ ...REQUIRED, PUBLIC_PAGES_URL: 'https://pages.example.org' })
    ).toThrow('CHAT_URL: required with the others')
  })

  it('delivers what Meet produces with a shared secret, optional, never empty', () => {
    expect(loadConfig(REQUIRED)).not.toHaveProperty('MEET_DELIVERIES_SECRET')
    expect(
      loadConfig({ ...REQUIRED, MEET_DELIVERIES_SECRET: 'shared' })
    ).toMatchObject({ MEET_DELIVERIES_SECRET: 'shared' })
    // an empty variable counts as unset, so the route stays off
    expect(
      loadConfig({ ...REQUIRED, MEET_DELIVERIES_SECRET: '' })
    ).not.toHaveProperty('MEET_DELIVERIES_SECRET')
  })

  it('serves the bots with their two tokens, the SSO issuer, the client of the service and the clients allowed to call, only', () => {
    const bots = {
      BOTS_AS_TOKEN: 'bots-as',
      BOTS_HS_TOKEN: 'bots-hs',
      SSO_ISSUER_URL: 'https://sso.example.org',
      SSO_CLIENT_ID: 'side-service',
      SSO_CLIENT_SECRET: 'side-secret',
      SSO_BOT_CLIENT_IDS: 'chat,chat-dev'
    }

    expect(loadConfig(REQUIRED)).not.toHaveProperty('BOTS_AS_TOKEN')
    expect(loadConfig({ ...REQUIRED, ...bots })).toMatchObject({
      ...bots,
      BOTS_SENDER_LOCALPART: '_twake_bots'
    })
    expect(
      loadConfig({ ...REQUIRED, ...bots, BOTS_SENDER_LOCALPART: '_bots' })
    ).toMatchObject({ BOTS_SENDER_LOCALPART: '_bots' })
    for (const missing of Object.keys(bots) as (keyof typeof bots)[]) {
      const { [missing]: _left, ...rest } = bots
      expect(() => loadConfig({ ...REQUIRED, ...rest })).toThrow(
        `${missing}: required with the others`
      )
    }
  })

  it('refuses the bots where the directory matches by e-mail, whatever the case', () => {
    const bots = {
      BOTS_AS_TOKEN: 'bots-as',
      BOTS_HS_TOKEN: 'bots-hs',
      SSO_ISSUER_URL: 'https://sso.example.org',
      SSO_CLIENT_ID: 'side-service',
      SSO_CLIENT_SECRET: 'side-secret',
      SSO_BOT_CLIENT_IDS: 'chat'
    }

    expect(
      loadConfig({ ...REQUIRED, ...bots, LDAP_UID_ATTRIBUTE: 'uid' })
    ).toMatchObject(bots)
    expect(
      loadConfig({ ...REQUIRED, LDAP_UID_ATTRIBUTE: 'mail' })
    ).toMatchObject({ LDAP_UID_ATTRIBUTE: 'mail' })
    for (const mail of ['mail', 'Mail', 'MAIL']) {
      expect(() =>
        loadConfig({ ...REQUIRED, ...bots, LDAP_UID_ATTRIBUTE: mail })
      ).toThrow(/LDAP_UID_ATTRIBUTE: .*Matrix localpart/)
    }
  })

  it('trusts no proxy unless told how many hops there are, an integer', () => {
    expect(loadConfig(REQUIRED)).toMatchObject({ TRUST_PROXY_HOPS: 0 })
    expect(loadConfig({ ...REQUIRED, TRUST_PROXY_HOPS: '2' })).toMatchObject({
      TRUST_PROXY_HOPS: 2
    })
    for (const bad of ['-1', '1.5', 'many']) {
      expect(() => loadConfig({ ...REQUIRED, TRUST_PROXY_HOPS: bad })).toThrow(
        'TRUST_PROXY_HOPS'
      )
    }
  })
})
