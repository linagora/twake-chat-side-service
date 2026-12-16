import { SUPERVISION, type BotsHomeserver } from './bots-homeserver.ts'
import type {
  Bots,
  Expected,
  SuspendedReason,
  WatchedBot
} from './bots-store.ts'

export interface WatchDeps {
  bots: Pick<Bots, 'suspend' | 'watched'>
  homeserver: Pick<
    BotsHomeserver,
    'devices' | 'deleteDevice' | 'backupVersion' | 'masterKey'
  >
  log?: { warn: (fields: object, message: string) => void }
}

function driftOf(
  expected: Expected,
  seen: {
    devices: string[]
    backupVersion: string | null
    masterKey: string | null
  }
): SuspendedReason | null {
  if (seen.masterKey !== expected.masterKey) return 'identity_changed'
  if (seen.backupVersion !== expected.backupVersion) return 'backup_changed'
  const unknown = seen.devices.some(
    id => id !== SUPERVISION && id !== expected.agentDeviceId
  )
  return unknown ? 'unknown_device' : null
}

/**
 * Compares the bot with the state recorded when its agent token was issued.
 * A change suspends it: the agent devices go, SUPERVISION stays, and only a new
 * token ends it. A call that fails suspends nothing, the next pass tries again.
 */
export async function checkBot(
  { bots, homeserver }: WatchDeps,
  bot: WatchedBot
): Promise<SuspendedReason | null> {
  const { expected } = bot
  if (!expected) return null
  if (bot.status === 'suspended') {
    await dropDevices(homeserver, bot.userId)
    return null
  }
  const [devices, backupVersion, masterKey] = await Promise.all([
    homeserver.devices(bot.userId),
    homeserver.backupVersion(bot.userId),
    homeserver.masterKey(bot.userId)
  ])
  const reason = driftOf(expected, { devices, backupVersion, masterKey })
  if (!reason) return null
  if (!(await bots.suspend(bot.userId, reason, expected))) return null
  await dropDevices(homeserver, bot.userId, devices)
  return reason
}

/** Every device but SUPERVISION; a suspended bot is watched on so that a failed deletion is tried again. */
async function dropDevices(
  homeserver: WatchDeps['homeserver'],
  userId: string,
  known?: string[]
): Promise<void> {
  for (const id of known ?? (await homeserver.devices(userId))) {
    if (id !== SUPERVISION) await homeserver.deleteDevice(userId, id)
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
      if (!stopped) timer = setTimeout(() => void pass(), deps.intervalMs)
    }
  }
  void pass()
  return () => {
    stopped = true
    clearTimeout(timer)
  }
}
