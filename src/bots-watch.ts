import { SUPERVISION, type BotsHomeserver } from './bots-homeserver.ts'
import type {
  Bots,
  Expected,
  SuspendedReason,
  WatchedBot
} from './bots-store.ts'

type Homeserver = Pick<
  BotsHomeserver,
  'devices' | 'deleteDevice' | 'backupVersion' | 'masterKey'
>

export interface WatchDeps {
  bots: Pick<Bots, 'suspend' | 'watched'> &
    Partial<Pick<Bots, 'owners' | 'list' | 'remove' | 'scoped'>>
  homeserver: Pick<
    BotsHomeserver,
    | 'devices'
    | 'deleteDevice'
    | 'backupVersion'
    | 'masterKey'
    | 'deactivate'
    | 'deactivatedOwners'
    | 'joinedRooms'
    | 'leave'
  >
  log?: { warn: (fields: object, message: string) => void }
}

function driftOf(
  expected: Expected,
  supervisionDevices: string[],
  seen: {
    devices: string[]
    backupVersion: string | null
    masterKey: string | null
  }
): SuspendedReason | null {
  if (seen.masterKey !== expected.masterKey) return 'identity_changed'
  if (seen.backupVersion !== expected.backupVersion) return 'backup_changed'
  const unknown = seen.devices.some(
    id =>
      id !== SUPERVISION &&
      id !== expected.agentDeviceId &&
      !supervisionDevices.includes(id)
  )
  return unknown ? 'unknown_device' : null
}

/**
 * Compares the bot with the state recorded when its agent token was issued.
 * A change suspends it: the agent devices go, SUPERVISION stays, and only a new
 * token ends it. A call that fails suspends nothing, the next pass tries again.
 */
export async function checkBot(
  { bots, homeserver }: { bots: Pick<Bots, 'suspend'>; homeserver: Homeserver },
  bot: WatchedBot
): Promise<SuspendedReason | null> {
  const { expected } = bot
  if (!expected) return null
  if (bot.status === 'suspended') {
    await dropDevices(homeserver, bot)
    return null
  }
  const [devices, backupVersion, masterKey] = await Promise.all([
    homeserver.devices(bot.userId),
    homeserver.backupVersion(bot.userId),
    homeserver.masterKey(bot.userId)
  ])
  const reason = driftOf(expected, bot.supervisionDevices, {
    devices,
    backupVersion,
    masterKey
  })
  if (!reason) return null
  if (!(await bots.suspend(bot.userId, reason, expected))) return null
  await dropDevices(homeserver, bot, devices)
  return reason
}

/** Every device but SUPERVISION and the recorded ones; a suspended bot is watched on so that a failed deletion is tried again. */
async function dropDevices(
  homeserver: Pick<BotsHomeserver, 'devices' | 'deleteDevice'>,
  { userId, supervisionDevices }: WatchedBot,
  known?: string[]
): Promise<void> {
  for (const id of known ?? (await homeserver.devices(userId))) {
    if (id !== SUPERVISION && !supervisionDevices.includes(id)) {
      await homeserver.deleteDevice(userId, id)
    }
  }
}

/** Takes the bot off the homeserver, then forgets it. */
export async function deleteBot(
  {
    bots,
    homeserver
  }: {
    bots: Pick<Bots, 'remove'>
    homeserver: Pick<BotsHomeserver, 'devices' | 'deleteDevice' | 'deactivate'>
  },
  userId: string
): Promise<void> {
  for (const deviceId of await homeserver.devices(userId)) {
    await homeserver.deleteDevice(userId, deviceId)
  }
  await homeserver.deactivate(userId)
  await bots.remove(userId)
}

/** Deletes every bot of the owner, each one though another failed; what failed, if anything. */
export async function deleteOwnerBots(
  deps: Parameters<typeof deleteBot>[0] & { bots: Pick<Bots, 'list'> },
  owner: string
): Promise<unknown[]> {
  const results = await Promise.allSettled(
    (await deps.bots.list(owner)).map(bot => deleteBot(deps, bot.userId))
  )
  return results.flatMap(r =>
    r.status === 'rejected' ? [r.reason as unknown] : []
  )
}

/** Makes the bot leave every room outside `rooms`, each one though another failed; what failed, if anything. */
export async function enforceScope(
  homeserver: Pick<BotsHomeserver, 'joinedRooms' | 'leave'>,
  userId: string,
  rooms: string[]
): Promise<unknown[]> {
  const allowed = new Set(rooms)
  const failures: unknown[] = []
  for (const room of await homeserver.joinedRooms(userId)) {
    if (allowed.has(room)) continue
    await homeserver.leave(userId, room).catch((err: unknown) => {
      failures.push(err)
    })
  }
  return failures
}

/** Applies the stored limits again: a leave that failed, or a room joined since, is caught on the next pass. */
async function sweepScopes({
  bots,
  homeserver,
  log
}: WatchDeps): Promise<void> {
  try {
    for (const { userId, scope } of (await bots.scoped?.()) ?? []) {
      try {
        for (const err of await enforceScope(homeserver, userId, scope)) {
          log?.warn({ userId, err }, 'bot not left a room')
        }
      } catch (err) {
        log?.warn({ userId, err }, 'bot scope not applied')
      }
    }
  } catch (err) {
    log?.warn({ err }, 'bot scopes not listed')
  }
}

const canSweep = (
  bots: WatchDeps['bots']
): bots is Required<WatchDeps['bots']> =>
  !!bots.owners && !!bots.list && !!bots.remove

async function sweep({ bots, homeserver, log }: WatchDeps): Promise<void> {
  if (!canSweep(bots)) return
  const owners = await bots.owners()
  if (owners.length === 0) return
  for (const owner of await homeserver.deactivatedOwners(owners)) {
    for (const err of await deleteOwnerBots({ bots, homeserver }, owner)) {
      log?.warn({ owner, err }, 'bot not deleted')
    }
  }
}

/** An owner Synapse deactivated has no bots left; a homeserver that cannot say changes nothing. */
async function sweepDeactivatedOwners(deps: WatchDeps): Promise<void> {
  try {
    await sweep(deps)
  } catch (err) {
    deps.log?.warn({ err }, 'deactivated owners not swept')
  }
}

/** Checks the bots one at a time, a pass starting when the last one ended `intervalMs` ago. Returns its stop. */
export function watchBots(
  deps: WatchDeps & { intervalMs: number }
): () => void {
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const pass = async () => {
    try {
      for (const bot of await deps.bots.watched()) {
        if (stopped) return
        await checkBot(deps, bot).catch((err: unknown) => {
          deps.log?.warn({ userId: bot.userId, err }, 'bot not checked')
        })
      }
    } catch (err) {
      deps.log?.warn({ err }, 'bots not listed')
    } finally {
      if (!stopped) await sweepDeactivatedOwners(deps)
      if (!stopped) await sweepScopes(deps)
      if (!stopped) timer = setTimeout(() => void pass(), deps.intervalMs)
    }
  }
  void pass()
  return () => {
    stopped = true
    clearTimeout(timer)
  }
}
