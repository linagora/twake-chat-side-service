import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const yaml = readFileSync(
  new URL('../registration.bots.example.yaml', import.meta.url),
  'utf8'
)
  .split('\n')
  .filter(line => !line.trim().startsWith('#'))
  .join('\n')

describe('registration.bots.example.yaml', () => {
  it('is a registration of its own, with the sender of the bots', () => {
    expect(yaml).toMatch(/^id: twake-chat-side-service-bots$/m)
    expect(yaml).toMatch(/^sender_localpart: _twake_bots$/m)
    expect(yaml).toContain('<BOTS_AS_TOKEN>')
    expect(yaml).toContain('<BOTS_HS_TOKEN>')
  })

  it('owns the bot accounts exclusively', () => {
    expect(yaml).toMatch(/exclusive: true/)
    expect(yaml).toContain("regex: '@bot\\..*:example\\.org'")
    expect(yaml).not.toMatch(/exclusive: false/)
  })

  it('has no MSC4190 flag, which makes Synapse refuse the application service logins', () => {
    expect(yaml).not.toMatch(/msc4190/)
  })

  it('answers no events', () => {
    expect(yaml).toMatch(/^url: null$/m)
  })
})
