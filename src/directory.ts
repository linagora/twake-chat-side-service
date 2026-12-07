import { Client, EqualityFilter } from 'ldapts'

import { UPSTREAM_TIMEOUT_MS, UpstreamError } from './upstream.ts'

export interface DirectorySettings {
  url: string
  base: string
  bindDn: string | null
  bindPassword: string
  uidAttribute: string
  /** The domain of the users' emails: the server name, since the homeserver names a user after its email. */
  mailDomain: string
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
 * The LDAP directory of the Twake Workplace. A Matrix user is the entry whose
 * email is its localpart at `mailDomain`, else the entry of its localpart.
 */
export class Directory {
  #settings: DirectorySettings

  constructor(settings: DirectorySettings) {
    this.#settings = settings
  }

  async entry(localpart: string): Promise<DirectoryEntry> {
    const {
      url,
      base,
      bindDn,
      bindPassword,
      uidAttribute,
      mailDomain,
      orgAttribute
    } = this.#settings
    const client = new Client({
      url,
      timeout: UPSTREAM_TIMEOUT_MS,
      connectTimeout: UPSTREAM_TIMEOUT_MS
    })
    try {
      if (bindDn) {
        await client.bind(bindDn, bindPassword)
      }
      const search = async (attribute: string, value: string) => {
        const { searchEntries } = await client.search(base, {
          scope: 'sub',
          filter: new EqualityFilter({ attribute, value }),
          attributes: [
            'mail',
            'twakeWorkspaceUrl',
            'workspaceUrl',
            'entryUUID',
            ...(orgAttribute ? [orgAttribute] : [])
          ]
        })

        return searchEntries
      }
      const byMail = await search('mail', `${localpart}@${mailDomain}`)
      // An email held by several entries names nobody, rather than whoever has the uid
      const entries = byMail.length
        ? byMail
        : await search(uidAttribute, localpart)

      return readEntry(
        entries.length === 1 ? entries[0] : undefined,
        orgAttribute
      )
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
