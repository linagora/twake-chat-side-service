import { pino } from 'pino'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createServer } from './http.ts'
import {
  registerMeetDeliveries,
  type MeetDeliveriesDeps
} from './meet-deliveries.ts'
import type { RoomEvent } from './room-reader.ts'
import { UpstreamError } from './upstream.ts'

const SECRET = 'shared-secret'
const MATRIX_ROOM = '!room:example.org'
const MEET_ROOM = 'meet-room-1'
const DELIVERY = {
  meet_room_id: MEET_ROOM,
  kind: 'recording',
  title: 'Weekly sync',
  url: 'https://meet.example.org/recordings/42'
}

const event = (
  id: string,
  content: Record<string, unknown>,
  ts: number
): RoomEvent => ({
  type: 'm.room.message',
  sender: '@alice:example.org',
  event_id: id,
  origin_server_ts: ts,
  content
})
const root = (id: string, ts: number) =>
  event(
    id,
    { msgtype: 'm.text', body: 'Call', 'app.twake.chat.call_thread': {} },
    ts
  )
const chatter = (id: string, ts: number) =>
  event(id, { msgtype: 'm.text', body: 'hello' }, ts)
const encryption: RoomEvent = {
  type: 'm.room.encryption',
  sender: '@alice:example.org',
  event_id: '$enc',
  origin_server_ts: 1,
  state_key: '',
  content: { algorithm: 'm.megolm.v1.aes-sha2' }
}

/** Messages as the reader gives them: newest first. */
function fakes(
  messages: RoomEvent[] = [root('$root', 10)],
  state: RoomEvent[] = []
) {
  return {
    secret: SECRET,
    callRooms: {
      matrixRoomOf: vi.fn((meetRoomId: string) =>
        Promise.resolve(meetRoomId === MEET_ROOM ? MATRIX_ROOM : null)
      )
    },
    reader: {
      state: vi.fn((_room: string) =>
        Promise.resolve<RoomEvent[] | null>(state)
      ),
      messages: vi.fn(
        (_room: string, enough: (events: RoomEvent[]) => boolean) => {
          enough(messages)
          return Promise.resolve(messages)
        }
      )
    },
    homeserver: {
      sendMessage: vi.fn(
        (_room: string, _txnId: string, _content: Record<string, unknown>) =>
          Promise.resolve('$sent')
      )
    }
  } satisfies MeetDeliveriesDeps
}

let deps = fakes()

function post(
  body: unknown,
  authorization: string | null = `Bearer ${SECRET}`
) {
  const server = createServer({
    logger: pino({ level: 'silent' }),
    isReady: () => Promise.resolve(true)
  })
  registerMeetDeliveries(server, deps)
  return server.inject({
    method: 'POST',
    url: '/meet/deliveries',
    headers: {
      'content-type': 'application/json',
      ...(authorization !== null && { authorization })
    },
    payload: JSON.stringify(body)
  })
}

const sent = () => deps.homeserver.sendMessage.mock.calls

function must<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('expected a value')
  return value
}

beforeEach(() => {
  deps = fakes()
})

describe('POST /meet/deliveries', () => {
  describe('who may deliver', () => {
    it('refuses a request without the secret, and posts nothing', async () => {
      const response = await post(DELIVERY, null)

      expect(response.statusCode).toBe(401)
      expect(deps.callRooms.matrixRoomOf).not.toHaveBeenCalled()
      expect(sent()).toEqual([])
    })

    it.each([
      'Bearer nope',
      'Bearer ',
      `Bearer ${SECRET}and-more`,
      SECRET,
      `Basic ${SECRET}`
    ])(
      'refuses the wrong secret %j with 401, never a crash on a length mismatch',
      async authorization => {
        const response = await post(DELIVERY, authorization)

        expect(response.statusCode).toBe(401)
        expect(sent()).toEqual([])
      }
    )

    it('refuses the secret before it reads the body: a bad body without secret is 401', async () => {
      expect((await post({ nonsense: true }, 'Bearer nope')).statusCode).toBe(
        401
      )
    })
  })

  describe('a bad body', () => {
    it.each([
      ['no meet_room_id', { ...DELIVERY, meet_room_id: undefined }],
      ['an empty meet_room_id', { ...DELIVERY, meet_room_id: '' }],
      ['an unknown kind', { ...DELIVERY, kind: 'video' }],
      ['no kind', { ...DELIVERY, kind: undefined }],
      ['an empty title', { ...DELIVERY, title: '' }],
      ['no title', { ...DELIVERY, title: undefined }],
      ['no url', { ...DELIVERY, url: undefined }],
      ['a url that is not a link', { ...DELIVERY, url: 'not a url' }],
      ['a javascript: link', { ...DELIVERY, url: 'javascript:alert(1)' }],
      ['a preview that is not text', { ...DELIVERY, preview: 12 }]
    ])('answers 400 for %s', async (_name, body) => {
      const response = await post(body)

      expect(response.statusCode).toBe(400)
      expect(sent()).toEqual([])
    })
  })

  describe('where it lands', () => {
    it.each(['recording', 'transcript', 'summary'])(
      'posts a %s as a notice in the thread of the latest call, as a fallback reply to its root',
      async kind => {
        deps = fakes([chatter('$later', 30), root('$root', 10)])

        const response = await post({ ...DELIVERY, kind })

        expect(response.statusCode).toBe(200)
        expect(response.json()).toEqual({ event_id: '$sent' })
        expect(deps.callRooms.matrixRoomOf).toHaveBeenCalledWith(MEET_ROOM)
        expect(sent()).toHaveLength(1)
        const [room, , content] = must(sent()[0])
        expect(room).toBe(MATRIX_ROOM)
        expect(content).toMatchObject({
          msgtype: 'm.notice',
          'm.relates_to': {
            rel_type: 'm.thread',
            event_id: '$root',
            is_falling_back: true,
            'm.in_reply_to': { event_id: '$root' }
          }
        })
        expect(String(content.body).toLowerCase()).toContain(kind)
      }
    )

    it('picks the latest call thread root when the room holds several', async () => {
      // newest first, as the reader gives them
      deps = fakes([root('$new', 50), chatter('$x', 40), root('$old', 10)])

      await post(DELIVERY)

      expect(must(sent()[0])[2]).toMatchObject({
        'm.relates_to': { event_id: '$new' }
      })
    })

    it('ignores a message that merely mentions a call: only the marker of Chat makes a root', async () => {
      deps = fakes([chatter('$call-in-words', 30), root('$root', 10)])

      await post(DELIVERY)

      expect(must(sent()[0])[2]).toMatchObject({
        'm.relates_to': { event_id: '$root' }
      })
    })

    it('ignores a reply that carries the marker: a root is not itself inside a thread', async () => {
      const reply = event(
        '$reply',
        {
          msgtype: 'm.text',
          body: 'x',
          'app.twake.chat.call_thread': {},
          'm.relates_to': { rel_type: 'm.thread', event_id: '$root' }
        },
        30
      )
      deps = fakes([reply, root('$root', 10)])

      await post(DELIVERY)

      expect(must(sent()[0])[2]).toMatchObject({
        'm.relates_to': { event_id: '$root' }
      })
    })

    it('asks the reader for pages only until a root is found', async () => {
      await post(DELIVERY)

      const enough = must(deps.reader.messages.mock.calls[0])[1]
      expect(enough([chatter('$a', 1)])).toBe(false)
      expect(enough([chatter('$a', 1), root('$r', 2)])).toBe(true)
    })

    // Decision: Meet's delivery is never lost for want of a thread; the room still learns of it.
    it('posts in the main timeline, with no relation, when the room has no call thread', async () => {
      deps = fakes([chatter('$a', 20), chatter('$b', 10)])

      const response = await post(DELIVERY)

      expect(response.statusCode).toBe(200)
      expect(sent()).toHaveLength(1)
      const [room, , content] = must(sent()[0])
      expect(room).toBe(MATRIX_ROOM)
      expect(content.msgtype).toBe('m.notice')
      expect(content).not.toHaveProperty('m.relates_to')
    })

    it('has no age limit on the root: a summary may come long after the call', async () => {
      deps = fakes([root('$old', 1)])

      await post(DELIVERY)

      expect(must(sent()[0])[2]).toMatchObject({
        'm.relates_to': { event_id: '$old' }
      })
    })
  })

  describe('what the message says', () => {
    it('gives the kind, the title and the link in the body and in the formatted body', async () => {
      await post({ ...DELIVERY, kind: 'transcript' })

      const content = must(sent()[0])[2]
      expect(content.body).toContain('Weekly sync')
      expect(content.body).toContain(DELIVERY.url)
      expect(content.format).toBe('org.matrix.custom.html')
      expect(content.formatted_body).toContain(`href="${DELIVERY.url}"`)
      expect(content.formatted_body).toContain('Weekly sync')
      expect(String(content.body).toLowerCase()).toContain('transcript')
    })

    it('adds the preview when Meet gives one', async () => {
      await post({
        ...DELIVERY,
        kind: 'summary',
        preview: 'We agreed to ship on Friday.'
      })

      const content = must(sent()[0])[2]
      expect(content.body).toContain('We agreed to ship on Friday.')
      expect(content.formatted_body).toContain('We agreed to ship on Friday.')
    })

    it('escapes what Meet gives: a title is text, never markup, in the formatted body', async () => {
      await post({
        ...DELIVERY,
        title: '<img src=x onerror=alert(1)> & co',
        preview: '<script>alert(2)</script>'
      })

      const html = String(must(sent()[0])[2].formatted_body)
      expect(html).not.toContain('<img')
      expect(html).not.toContain('<script')
      expect(html).toContain('&lt;img')
      expect(html).toContain('&amp; co')
      // the plain body keeps the words as they are
      expect(must(sent()[0])[2].body).toContain(
        '<img src=x onerror=alert(1)> & co'
      )
    })

    it('escapes a quote of the link, so that it cannot leave the attribute', async () => {
      await post({
        ...DELIVERY,
        url: 'https://meet.example.org/r?a="onmouseover="x'
      })

      expect(String(must(sent()[0])[2].formatted_body)).not.toContain(
        '"onmouseover='
      )
    })
  })

  describe('rooms it does not post in', () => {
    it('answers 404 for a Meet room that no Matrix room owns, and posts nothing', async () => {
      const response = await post({ ...DELIVERY, meet_room_id: 'unknown' })

      expect(response.statusCode).toBe(404)
      expect(deps.reader.state).not.toHaveBeenCalled()
      expect(sent()).toEqual([])
    })

    it('posts nothing in an encrypted room, and answers 204 (D430: no recording there anyway)', async () => {
      deps = fakes([root('$root', 10)], [encryption])

      const response = await post(DELIVERY)

      expect(response.statusCode).toBe(204)
      expect(response.body).toBe('')
      expect(deps.reader.state).toHaveBeenCalledWith(MATRIX_ROOM)
      expect(sent()).toEqual([])
    })

    it('posts in a room whose state holds other things than encryption', async () => {
      deps = fakes(
        [root('$root', 10)],
        [{ ...encryption, type: 'm.room.name', content: { name: 'Team' } }]
      )

      expect((await post(DELIVERY)).statusCode).toBe(200)
      expect(sent()).toHaveLength(1)
    })
  })

  describe('delivered twice', () => {
    it('sends the same transaction id, so that the homeserver keeps one message', async () => {
      await post(DELIVERY)
      await post(DELIVERY)

      const [first, second] = sent()
      expect(must(first)[1]).toMatch(/^[\w-]+$/)
      expect(must(second)[1]).toBe(must(first)[1])
    })

    it.each([
      ['another Meet room', { meet_room_id: 'meet-room-2' }],
      ['another kind', { kind: 'transcript' }],
      ['another link', { url: 'https://meet.example.org/recordings/43' }]
    ])('sends another transaction id for %s', async (_name, change) => {
      deps.callRooms.matrixRoomOf.mockResolvedValue(MATRIX_ROOM)
      await post(DELIVERY)
      await post({ ...DELIVERY, ...change })

      const [first, second] = sent()
      expect(must(second)[1]).not.toBe(must(first)[1])
    })

    it('does not change the transaction id with the title or the preview Meet may reword', async () => {
      await post(DELIVERY)
      await post({ ...DELIVERY, title: 'Renamed', preview: 'new words' })

      const [first, second] = sent()
      expect(must(second)[1]).toBe(must(first)[1])
    })
  })

  describe('when a service fails', () => {
    it('answers 502 when the homeserver refuses the post, so that Meet may log it', async () => {
      deps.homeserver.sendMessage.mockRejectedValue(
        new UpstreamError('homeserver', 'send answered 403')
      )

      expect((await post(DELIVERY)).statusCode).toBe(502)
    })

    it('answers 502 when the room cannot be read', async () => {
      deps.reader.messages.mockRejectedValue(
        new UpstreamError('homeserver', 'messages answered 500')
      )

      const response = await post(DELIVERY)

      expect(response.statusCode).toBe(502)
      expect(sent()).toEqual([])
    })

    it('answers 502 when the database fails', async () => {
      deps.callRooms.matrixRoomOf.mockRejectedValue(
        new UpstreamError('database', 'down')
      )

      expect((await post(DELIVERY)).statusCode).toBe(502)
    })
  })
})
