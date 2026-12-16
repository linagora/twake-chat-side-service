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
  if (bot.status !== 'active' || !expected) return null
  const [devices, backupVersion, masterKey] = await Promise.all([
    homeserver.devices(bot.userId),
    homeserver.backupVersion(bot.userId),
    homeserver.masterKey(bot.userId)
  ])
  const reason = driftOf(expected, { devices, backupVersion, masterKey })
  if (!reason) return null
  if (!(await bots.suspend(bot.userId, reason, expected))) return null
  for (const id of devices.filter(id => id !== SUPERVISION)) {
    await homeserver.deleteDevice(bot.userId, id)
  }
  return reason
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
