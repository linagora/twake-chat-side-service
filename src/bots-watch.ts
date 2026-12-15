import { SUPERVISION, type BotsHomeserver } from './bots-homeserver.ts'
import type { Bots, SuspendedReason, WatchedBot } from './bots-store.ts'

export interface WatchDeps {
  bots: Pick<Bots, 'suspend' | 'watched'>
  homeserver: Pick<
    BotsHomeserver,
    'devices' | 'deleteDevice' | 'backupVersion' | 'masterKey'
  >
  log?: { warn: (fields: object, message: string) => void }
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
  const unknown = devices.filter(
    id => id !== SUPERVISION && id !== expected.agentDeviceId
  )
  const reason: SuspendedReason | null =
    masterKey !== expected.masterKey
      ? 'identity_changed'
      : backupVersion !== expected.backupVersion
        ? 'backup_changed'
        : unknown.length > 0
          ? 'unknown_device'
          : null
  if (!reason) return null
  for (const id of devices.filter(id => id !== SUPERVISION)) {
    await homeserver.deleteDevice(bot.userId, id)
  }
  await bots.suspend(bot.userId, reason)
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
        await checkBot(deps, bot).catch((failure: unknown) => {
          deps.log?.warn({ userId: bot.userId, failure }, 'bot not checked')
        })
      }
    } catch (failure) {
      deps.log?.warn({ failure }, 'bots not listed')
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
