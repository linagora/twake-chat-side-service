import type { EqualityFilter } from 'ldapts'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Directory, readEntry } from './directory.ts'

const ldap = vi.hoisted(() => ({
  entries: [] as Record<string, string>[]
}))

vi.mock('ldapts', async importOriginal => ({
  ...(await importOriginal<typeof import('ldapts')>()),
  Client: class {
    unbind() {
      return Promise.resolve()
    }
    search(_base: string, { filter }: { filter: EqualityFilter }) {
      return Promise.resolve({
        searchEntries: ldap.entries.filter(
          entry => entry[filter.attribute] === filter.value
        )
      })
    }
  }
}))

describe('Directory', () => {
  const directory = new Directory({
    url: 'ldap://ldap.example.org',
    base: 'ou=users,dc=example,dc=org',
    bindDn: null,
    bindPassword: '',
    uidAttribute: 'uid',
    mailDomain: 'example.org'
  })

  beforeEach(() => {
    ldap.entries = []
  })

  it('finds the user whose email is the localpart at the server name', async () => {
    ldap.entries = [{ uid: 'edaniel', mail: 'elodie.daniel@example.org' }]

    expect((await directory.entry('elodie.daniel')).email).toBe(
      'elodie.daniel@example.org'
    )
  })

  it('falls back on the uid when no email matches', async () => {
    ldap.entries = [{ uid: 'alice', mail: 'alice.martin@elsewhere.org' }]

    expect((await directory.entry('alice')).email).toBe(
      'alice.martin@elsewhere.org'
    )
  })

  it('knows nobody when neither the email nor the uid matches', async () => {
    ldap.entries = [{ uid: 'bob', mail: 'bob@example.org' }]

    expect((await directory.entry('carol')).email).toBe(null)
  })

  it('knows nobody when several entries hold the email', async () => {
    ldap.entries = [
      { uid: 'dave1', mail: 'dave@example.org' },
      { uid: 'dave2', mail: 'dave@example.org' },
      { uid: 'dave', mail: 'dave.other@example.org' }
    ]

    expect((await directory.entry('dave')).email).toBe(null)
  })
})

describe('readEntry', () => {
  it('reads the email in lower case and the Twake instance', () => {
    expect(
      readEntry(
        {
          dn: 'uid=alice,ou=users,dc=example,dc=org',
          mail: 'Alice@Example.org',
          twakeWorkspaceUrl: 'https://alice.example.org',
          entryUUID: '6f1c1b5e-0000-4000-8000-000000000001',
          twakeOrganization: 'acme123'
        },
        'twakeOrganization'
      )
    ).toEqual({
      email: 'alice@example.org',
      twakeInstance: 'https://alice.example.org',
      actorId: '6f1c1b5e-0000-4000-8000-000000000001',
      org: 'acme123'
    })
  })

  it('falls back on the older attribute, whatever case the server writes it in', () => {
    expect(
      readEntry({ mail: 'bob@example.org', workspaceUrl: 'https://bob.org' })
        .twakeInstance
    ).toBe('https://bob.org')
    expect(
      readEntry({ mail: 'bob@example.org', WORKSPACEURL: 'https://bob.org' })
        .twakeInstance
    ).toBe('https://bob.org')
  })

  it('knows no email when the entry has none, or several', () => {
    expect(readEntry(undefined)).toEqual({
      email: null,
      twakeInstance: null,
      actorId: null,
      org: null
    })
    expect(readEntry({ mail: ['a@example.org', 'b@example.org'] }).email).toBe(
      null
    )
    expect(readEntry({ mail: ['a@example.org'] }).email).toBe('a@example.org')
  })
})
