import {
  Client,
  EqualityFilter,
  SizeLimitExceededError,
  SubstringFilter
} from 'ldapts'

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

  #filter(localpart: string): EqualityFilter | SubstringFilter {
    const { uidAttribute } = this.#settings

    return uidAttribute === 'mail'
      ? new SubstringFilter({ attribute: 'mail', initial: `${localpart}@` })
      : new EqualityFilter({ attribute: uidAttribute, value: localpart })
  }

  async entry(localpart: string): Promise<DirectoryEntry> {
    const { orgAttribute } = this.#settings
    const found = await this.#search(this.#filter(localpart), [
      'mail',
      'twakeWorkspaceUrl',
      'workspaceUrl',
      'entryUUID',
      ...(orgAttribute ? [orgAttribute] : [])
    ])

    return readEntry(found.length === 1 ? found[0] : undefined, orgAttribute)
  }

  /**
   * Whether exactly one entry has that localpart. The owner of a bot is the
   * localpart Synapse maps from the `preferred_username` of the SSO, which
   * need not be, or match, any email of the entry.
   */
  async knows(localpart: string): Promise<boolean> {
    // '1.1' asks for no attribute (RFC 4511); two entries are enough to refuse
    return (
      (await this.#search(this.#filter(localpart), ['1.1'], 2)).length === 1
    )
  }

  async #search(
    filter: EqualityFilter | SubstringFilter,
    attributes: string[],
    sizeLimit = 0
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
        attributes,
        sizeLimit
      })

      return searchEntries
    } catch (err) {
      // More entries than the limit asked: not one entry
      if (err instanceof SizeLimitExceededError) return []
      throw new UpstreamError(
        'directory',
        err instanceof Error ? err.message : String(err)
      )
    } finally {
      await client.unbind().catch(() => null)
    }
  }
}
