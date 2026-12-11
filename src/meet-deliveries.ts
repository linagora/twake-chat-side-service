import { createHash, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import type { CallRooms } from './call-rooms.ts'
import type { Homeserver } from './homeserver.ts'
import { type HttpServer, matrixError, sendFailure } from './http.ts'
import { Refusal } from './openid.ts'
import { escapeHtml } from './render.ts'
import type { RoomEvent, RoomReader } from './room-reader.ts'
import { UpstreamError } from './upstream.ts'

export const MEET_DELIVERIES_PATH = '/meet/deliveries'

export interface MeetDeliveriesDeps {
  /** The shared secret Meet sends as a bearer token. */
  secret: string
  callRooms: Pick<CallRooms, 'matrixRoomOf'>
  reader: Pick<RoomReader, 'state' | 'messages'>
  homeserver: Pick<Homeserver, 'sendMessage'>
}

/** What Chat marks the root of the thread of a call with. */
const CALL_THREAD_KEY = 'app.twake.chat.call_thread'

const KINDS = {
  recording: 'Recording',
  transcript: 'Transcript',
  summary: 'Summary'
}

const deliveryBody = z.object({
  meet_room_id: z.string().min(1),
  kind: z.enum(['recording', 'transcript', 'summary']),
  title: z.string().min(1),
  // A link the client opens: nothing but http(s)
  url: z.url({ protocol: /^https?$/ }),
  preview: z.string().optional()
})
type Delivery = z.infer<typeof deliveryBody>

function isSameSecret(given: string, expected: string): boolean {
  const a = Buffer.from(given)
  const b = Buffer.from(expected)
  return a.length === b.length && timingSafeEqual(a, b)
}

/** A root is the marked message of Chat, itself outside any thread. */
function isCallRoot(event: RoomEvent): boolean {
  const relation = event.content['m.relates_to'] as
    { rel_type?: unknown } | undefined
  return (
    event.type === 'm.room.message' &&
    CALL_THREAD_KEY in event.content &&
    relation?.rel_type !== 'm.thread'
  )
}

/** The same delivery, whatever Meet rewords in its title or preview, is the same event. */
const txnIdOf = ({ meet_room_id: room, kind, url }: Delivery) =>
  createHash('sha256')
    .update(JSON.stringify([room, kind, url]))
    .digest('hex')

function contentOf(delivery: Delivery, rootId: string | undefined) {
  const { kind, title, url, preview } = delivery
  const label = KINDS[kind]
  const body = [`${label}: ${title}`, url, preview].filter(Boolean).join('\n')
  const html = [
    `<p>${label}: <a href="${escapeHtml(url)}">${escapeHtml(title)}</a></p>`,
    preview && `<p>${escapeHtml(preview)}</p>`
  ]
    .filter(Boolean)
    .join('')
  return {
    msgtype: 'm.notice',
    body,
    format: 'org.matrix.custom.html',
    formatted_body: html,
    ...(rootId && {
      'm.relates_to': {
        rel_type: 'm.thread',
        event_id: rootId,
        is_falling_back: true,
        'm.in_reply_to': { event_id: rootId }
      }
    })
  }
}

/**
 * `POST /meet/deliveries`: what Meet produces after a call (recording, transcript,
 * summary), posted as a notice in the thread of the latest call of its Matrix room, or in
 * the room when it has none. Meet proves itself with a shared secret. An encrypted room
 * gets nothing (204: no recording there, D430). The service must be in the room: the
 * homeserver refusal is a 502, logged with the room.
 */
export function registerMeetDeliveries(
  app: HttpServer,
  deps: MeetDeliveriesDeps
): void {
  app.post(MEET_DELIVERIES_PATH, async (request, reply) => {
    const given = /^Bearer (\S+)$/.exec(
      request.headers.authorization ?? ''
    )?.[1]
    if (!given || !isSameSecret(given, deps.secret)) {
      request.log.info('delivery refused: wrong secret')
      return reply
        .code(401)
        .send(matrixError('M_UNKNOWN_TOKEN', 'Unknown secret'))
    }
    const body = deliveryBody.safeParse(request.body)
    if (!body.success) {
      const fields = body.error.issues.map(i => i.path.join('.') || 'body')
      request.log.info({ fields }, 'delivery refused: invalid request')
      return reply
        .code(400)
        .send(matrixError('M_INVALID_PARAM', `Invalid ${fields.join(', ')}`))
    }
    const context: { room?: string } = {}
    try {
      const eventId = await deliver(body.data, deps, context)
      if (eventId === null) return await reply.code(204).send()
      request.log.info({ ...context, kind: body.data.kind }, 'delivery posted')
      return { event_id: eventId }
    } catch (err) {
      return sendFailure(reply, err, {
        refused: 'delivery refused',
        fields: { ...context, meetRoom: body.data.meet_room_id }
      })
    }
  })
}

/** The event id posted, null in an encrypted room. */
async function deliver(
  delivery: Delivery,
  deps: MeetDeliveriesDeps,
  context: { room?: string }
): Promise<string | null> {
  const room = await deps.callRooms.matrixRoomOf(delivery.meet_room_id)
  if (!room) throw new Refusal(404, 'M_NOT_FOUND', 'No room for this Meet room')
  context.room = room
  const state = await deps.reader.state(room)
  if (!state) {
    throw new UpstreamError('homeserver', `the state of ${room} is unreadable`)
  }
  if (state.some(event => event.type === 'm.room.encryption')) return null
  // Newest first: the first root found is the latest call
  const messages = await deps.reader.messages(room, events =>
    events.some(isCallRoot)
  )
  const root = messages.find(isCallRoot)
  return deps.homeserver.sendMessage(
    room,
    txnIdOf(delivery),
    contentOf(delivery, root?.event_id)
  )
}
