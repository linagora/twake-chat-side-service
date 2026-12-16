import { Client, EqualityFilter, SubstringFilter } from 'ldapts'

import { UPSTREAM_TIMEOUT_MS, UpstreamError } from './upstream.ts'

export interface DirectorySettings {
  url: string
  base: string
  bindDn: string | null
  bindPassword: string
  uidAttribute: string
  /** The attribute that holds the id of the organization, when the directory has one. */
  orgAttribute?: string
}

/** What Meet needs of a user and the directory knows. */
export interface DirectoryEntry {
  /** Meet finds its user by email: the homeserver may hold none. */
  email: string | null
  /** The Twake Workplace instance of the user, where Meet saves the recordings. */
  twakeInstance: string | null
  /** The `entryUUID` of the entry, which product analytics call the actor id. */
  actorId: string | null
  /** The organization of the user, read from `orgAttribute`. */
  org: string | null
}

/** An attribute with one value, or none when it has several. */
function single(value: unknown): string | null {
  const values = Array.isArray(value) ? value : [value]

  return values.length === 1 && typeof values[0] === 'string' && values[0]
    ? values[0]
    : null
}

/** The entry, read whatever case the server writes the attribute names in. */
export function readEntry(
  entry: Record<string, unknown> | undefined,
  orgAttribute?: string
): DirectoryEntry {
  const attributes = new Map(
    Object.entries(entry ?? {}).map(([name, value]) => [
      name.toLowerCase(),
      value
    ])
  )
  const attribute = (name: string) => single(attributes.get(name))

  return {
    email: attribute('mail')?.toLowerCase() ?? null,
    // `workspaceUrl` is the older name of `twakeWorkspaceUrl`
    twakeInstance: attribute('twakeworkspaceurl') ?? attribute('workspaceurl'),
    actorId: attribute('entryuuid'),
    org: orgAttribute ? attribute(orgAttribute.toLowerCase()) : null
  }
}

/**
 * The LDAP directory of the Twake Workplace. A Matrix user is the one entry
 * whose `uidAttribute` gives its localpart: the local part of the email, at any
 * domain, when the attribute is `mail`. No other search is tried.
 */
export class Directory {
  #settings: DirectorySettings

  constructor(settings: DirectorySettings) {
    this.#settings = settings
  }

  async entry(localpart: string): Promise<DirectoryEntry> {
    const { uidAttribute, orgAttribute } = this.#settings
    const found = await this.#search(
      uidAttribute === 'mail'
        ? new SubstringFilter({ attribute: 'mail', initial: `${localpart}@` })
        : new EqualityFilter({ attribute: uidAttribute, value: localpart }),
      orgAttribute ? [orgAttribute] : []
    )

    return readEntry(found.length === 1 ? found[0] : undefined, orgAttribute)
  }

  /** The Matrix localpart of the one entry that holds the email, null when none or several do. */
  async localpartOfEmail(email: string): Promise<string | null> {
    const { uidAttribute } = this.#settings
    const found = await this.#search(
      new EqualityFilter({ attribute: 'mail', value: email }),
      [uidAttribute]
    )
    if (found.length !== 1) return null
    if (uidAttribute === 'mail') return email.split('@')[0] ?? null

    const uid = Object.entries(found[0] ?? {}).find(
      ([name]) => name.toLowerCase() === uidAttribute.toLowerCase()
    )

    return single(uid?.[1])
  }

  async #search(
    filter: EqualityFilter | SubstringFilter,
    extra: string[]
  ): Promise<Record<string, unknown>[]> {
    const { url, base, bindDn, bindPassword } = this.#settings
    const client = new Client({
      url,
      timeout: UPSTREAM_TIMEOUT_MS,
      connectTimeout: UPSTREAM_TIMEOUT_MS
    })
    try {
      if (bindDn) {
        await client.bind(bindDn, bindPassword)
      }
      const { searchEntries } = await client.search(base, {
        scope: 'sub',
        filter,
        attributes: [
          'mail',
          'twakeWorkspaceUrl',
          'workspaceUrl',
          'entryUUID',
          ...extra
        ]
      })

      return searchEntries
    } catch (err) {
      throw new UpstreamError(
        'directory',
        err instanceof Error ? err.message : String(err)
      )
    } finally {
      await client.unbind().catch(() => null)
    }
  }
}
