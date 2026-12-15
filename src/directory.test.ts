import type { EqualityFilter, SubstringFilter } from 'ldapts'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Directory, readEntry } from './directory.ts'

const ldap = vi.hoisted(() => ({
  entries: [] as Record<string, string>[],
  /** Every search the client received, to assert there is exactly one. */
  searches: [] as unknown[]
}))

vi.mock('ldapts', async importOriginal => ({
  ...(await importOriginal<typeof import('ldapts')>()),
  Client: class {
    unbind() {
      return Promise.resolve()
    }
    search(
      _base: string,
      { filter }: { filter: EqualityFilter | SubstringFilter }
    ) {
      ldap.searches.push(filter)
      const matches = (entry: Record<string, string>) => {
        const held = entry[filter.attribute]
        if ('value' in filter) {
          return held === filter.value
        }

        return held !== undefined && held.startsWith(filter.initial)
      }

      return Promise.resolve({ searchEntries: ldap.entries.filter(matches) })
    }
  }
}))

describe('Directory', () => {
  const settings = {
    url: 'ldap://ldap.example.org',
    base: 'ou=users,dc=example,dc=org',
    bindDn: null,
    bindPassword: ''
  }
  const byUid = new Directory({ ...settings, uidAttribute: 'uid' })
  const byMail = new Directory({ ...settings, uidAttribute: 'mail' })

  beforeEach(() => {
    ldap.entries = []
    ldap.searches = []
  })

  describe('when the localpart is the uid', () => {
    it('finds the entry whose uid is the localpart', async () => {
      ldap.entries = [{ uid: 'alice', mail: 'alice.martin@example.org' }]

      expect((await byUid.entry('alice')).email).toBe(
        'alice.martin@example.org'
      )
    })

    it('does not take another entry whose email local part is the localpart', async () => {
      ldap.entries = [
        { uid: 'bob', mail: 'alice@example.org' },
        { uid: 'alice', mail: 'alice.martin@example.org' }
      ]

      expect((await byUid.entry('alice')).email).toBe(
        'alice.martin@example.org'
      )
    })

    it('knows nobody when no uid is the localpart, even if an email local part is', async () => {
      ldap.entries = [{ uid: 'bob', mail: 'alice@example.org' }]

      expect((await byUid.entry('alice')).email).toBe(null)
    })

    it('knows nobody when several entries hold the uid', async () => {
      ldap.entries = [
        { uid: 'dave', mail: 'dave1@example.org' },
        { uid: 'dave', mail: 'dave2@example.org' }
      ]

      expect((await byUid.entry('dave')).email).toBe(null)
    })

    it('searches once, even when it finds nobody', async () => {
      await byUid.entry('carol')

      expect(ldap.searches).toHaveLength(1)
    })
  })

  describe('when the localpart is the local part of the email', () => {
    it('finds the entry by its email local part, whatever its uid', async () => {
      ldap.entries = [{ uid: 'edaniel', mail: 'elodie.daniel@any-domain.org' }]

      expect((await byMail.entry('elodie.daniel')).email).toBe(
        'elodie.daniel@any-domain.org'
      )
    })

    it('never matches on the uid', async () => {
      ldap.entries = [{ uid: 'alice', mail: 'alice.martin@x' }]

      expect((await byMail.entry('alice')).email).toBe(null)
    })

    it('knows nobody when two entries share the local part on two domains', async () => {
      ldap.entries = [
        { uid: 'a1', mail: 'sam@one.org' },
        { uid: 'a2', mail: 'sam@two.org' }
      ]

      expect((await byMail.entry('sam')).email).toBe(null)
    })

    it('does not match a longer local part that starts with the localpart', async () => {
      ldap.entries = [{ uid: 'a', mail: 'alice@x' }]

      expect((await byMail.entry('ali')).email).toBe(null)
    })

    it('searches once, whether it finds one entry or nobody', async () => {
      ldap.entries = [{ uid: 'a', mail: 'alice@x' }]
      await byMail.entry('alice')
      expect(ldap.searches).toHaveLength(1)

      await byMail.entry('nobody')
      expect(ldap.searches).toHaveLength(2)
    })
  })

  describe('the localpart of an email', () => {
    it('is the email local part when the localpart is the email local part', async () => {
      ldap.entries = [{ uid: 'edaniel', mail: 'elodie.daniel@any.org' }]

      expect(await byMail.localpartOfEmail('elodie.daniel@any.org')).toBe(
        'elodie.daniel'
      )
    })

    it('is the uid of the one entry with that email when the localpart is the uid', async () => {
      ldap.entries = [{ uid: 'edaniel', mail: 'elodie.daniel@any.org' }]

      expect(await byUid.localpartOfEmail('elodie.daniel@any.org')).toBe(
        'edaniel'
      )
    })

    it('is null when no entry holds the email', async () => {
      ldap.entries = [{ uid: 'bob', mail: 'bob@any.org' }]

      expect(await byUid.localpartOfEmail('alice@any.org')).toBeNull()
      expect(await byMail.localpartOfEmail('alice@any.org')).toBeNull()
    })

    it('is null when several entries hold the email', async () => {
      ldap.entries = [
        { uid: 'a1', mail: 'sam@any.org' },
        { uid: 'a2', mail: 'sam@any.org' }
      ]

      expect(await byUid.localpartOfEmail('sam@any.org')).toBeNull()
      expect(await byMail.localpartOfEmail('sam@any.org')).toBeNull()
    })

    it('searches once', async () => {
      await byUid.localpartOfEmail('x@any.org')

      expect(ldap.searches).toHaveLength(1)
    })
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
