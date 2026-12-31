import { z } from 'zod'

const url = (protocol: RegExp) => z.url({ protocol })

/**
 * Features served once every variable of their group is set: the assistants with the
 * harness, the public pages with their address and the one of Chat, the bots with
 * their registration and the SSO that names their owners and the clients it lets call.
 */
const GROUPS = [
  [
    'ASSISTANTS_URL',
    'ASSISTANTS_TOKEN_URL',
    'ASSISTANTS_CLIENT_ID',
    'ASSISTANTS_CLIENT_SECRET'
  ],
  ['PUBLIC_PAGES_URL', 'CHAT_URL'],
  [
    'BOTS_AS_TOKEN',
    'BOTS_HS_TOKEN',
    'SSO_ISSUER_URL',
    'SSO_CLIENT_ID',
    'SSO_CLIENT_SECRET',
    'SSO_BOT_CLIENT_IDS'
  ]
] as const

const configSchema = z
  .object({
    AS_TOKEN: z.string().min(1),
    MATRIX_HOMESERVER_URL: url(/^https?$/),
    MATRIX_SERVER_NAME: z.string().min(1),
    DATABASE_URL: url(/^postgres(ql)?$/),
    MEET_URL: url(/^https?$/),
    MEET_CLIENT_ID: z.string().min(1),
    MEET_CLIENT_SECRET: z.string().min(1),
    MEET_SERVICE_ACCOUNT_EMAIL: z.email(),
    LDAP_URL: url(/^ldaps?$/),
    LDAP_BASE: z.string().min(1),
    LDAP_BIND_DN: z.string().min(1).optional(),
    LDAP_BIND_PASSWORD: z.string().min(1).optional(),
    LDAP_UID_ATTRIBUTE: z.string().min(1).default('uid'),
    LDAP_ORG_ATTRIBUTE: z.string().min(1).optional(),
    AMQP_URL: url(/^amqps?$/).optional(),
    HS_TOKEN: z.string().min(1).optional(),
    ACTIVITY_EXCHANGE: z.string().min(1).default('activity'),
    ACTIVITY_ORGANIZATION: z.string().min(1).optional(),
    BILLING_AMQP_URL: url(/^amqps?$/).optional(),
    ASSISTANTS_URL: url(/^https?$/).optional(),
    ASSISTANTS_TOKEN_URL: url(/^https?$/).optional(),
    ASSISTANTS_CLIENT_ID: z.string().min(1).optional(),
    ASSISTANTS_CLIENT_SECRET: z.string().min(1).optional(),
    ASSISTANTS_SCOPE: z.string().min(1).default('openid'),
    ASSISTANTS_REQUESTS_PER_MINUTE: z.coerce.number().int().min(1).default(60),
    ANALYTICS_BATCHES_PER_MINUTE: z.coerce.number().int().min(1).default(60),
    SERVER_STATS_TOKEN: z.string().min(1).optional(),
    PUBLIC_PAGES_URL: url(/^https?$/).optional(),
    CHAT_URL: url(/^https?$/).optional(),
    BOTS_AS_TOKEN: z.string().min(1).optional(),
    BOTS_HS_TOKEN: z.string().min(1).optional(),
    BOTS_SENDER_LOCALPART: z.string().min(1).default('_twake_bots'),
    SSO_ISSUER_URL: url(/^https?$/).optional(),
    SSO_CLIENT_ID: z.string().min(1).optional(),
    SSO_CLIENT_SECRET: z.string().min(1).optional(),
    SSO_BOT_CLIENT_IDS: z.string().min(1).optional(),
    TRUST_PROXY_HOPS: z.coerce.number().int().min(0).default(0),
    MEET_DELIVERIES_SECRET: z.string().min(1).optional(),
    HTTP_HOST: z.string().min(1).default('0.0.0.0'),
    HTTP_PORT: z.coerce.number().int().min(1).max(65535).default(8080),
    LOG_LEVEL: z
      .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace'])
      .default('info')
  })
  // A DN without a password binds anonymously, silently (RFC 4513)
  .refine(env => !env.LDAP_BIND_DN || env.LDAP_BIND_PASSWORD, {
    path: ['LDAP_BIND_PASSWORD'],
    message: 'required with LDAP_BIND_DN'
  })
  // The events Synapse sends have nowhere to go without a broker
  .refine(env => !env.HS_TOKEN || env.AMQP_URL, {
    path: ['AMQP_URL'],
    message: 'required with HS_TOKEN'
  })
  // Without it every entry has no organization, and none would be told
  .refine(env => !env.ACTIVITY_ORGANIZATION || env.LDAP_ORG_ATTRIBUTE, {
    path: ['LDAP_ORG_ATTRIBUTE'],
    message: 'required with ACTIVITY_ORGANIZATION'
  })
  // With mail, a username equal to another person's email local part would own that person's bots
  .refine(
    env =>
      !GROUPS[2].every(key => env[key] !== undefined) ||
      env.LDAP_UID_ATTRIBUTE.toLowerCase() !== 'mail',
    {
      path: ['LDAP_UID_ATTRIBUTE'],
      message:
        'bots need the attribute that holds the Matrix localpart, not mail'
    }
  )
  .superRefine((env, ctx) => {
    for (const group of GROUPS) {
      const missing = group.filter(key => env[key] === undefined)
      if (missing.length === group.length) continue
      for (const key of missing) {
        ctx.addIssue({
          code: 'custom',
          path: [key],
          message: 'required with the others'
        })
      }
    }
  })

export type Config = z.infer<typeof configSchema>

/** The configuration from the environment; an empty variable counts as unset. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const set = Object.fromEntries(
    Object.entries(env).filter(([, value]) => value !== '')
  )
  const parsed = configSchema.safeParse(set)
  if (!parsed.success) {
    const problems = parsed.error.issues.map(
      issue => `${issue.path.join('.')}: ${issue.message}`
    )
    throw new Error(`Invalid configuration: ${problems.join('; ')}`)
  }
  return parsed.data
}
