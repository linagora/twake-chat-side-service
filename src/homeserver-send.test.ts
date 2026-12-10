import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { Homeserver } from './homeserver.ts'
import { startFake } from './testing.ts'
import { UpstreamError } from './upstream.ts'

const ROOM = '!room:example.org'
const CONTENT = { msgtype: 'm.notice', body: 'hello' }

let answer: { status: number; body: unknown }
const seen: {
  method: string
  path: string
  authorization: string | undefined
  body: unknown
}[] = []
let fake: Awaited<ReturnType<typeof startFake>>
let homeserver: Homeserver

beforeAll(async () => {
  fake = await startFake(app => {
    app.put('/*', (request, reply) => {
      seen.push({
        method: request.method,
        path: decodeURIComponent(new URL(request.url, 'http://fake').pathname),
        authorization: request.headers.authorization,
        body: request.body
      })
      return reply.code(answer.status).send(answer.body)
    })
  })
  homeserver = new Homeserver(fake.url, 'as-secret')
})

afterAll(() => fake.close())

beforeEach(() => {
  answer = { status: 200, body: { event_id: '$new' } }
  seen.length = 0
})

describe('Homeserver.sendMessage', () => {
  it('puts the content in the room under the transaction id, as the service, and gives the event id', async () => {
    const eventId = await homeserver.sendMessage(ROOM, 'txn-1', CONTENT)

    expect(eventId).toBe('$new')
    expect(seen).toEqual([
      {
        method: 'PUT',
        path: `/_matrix/client/v3/rooms/${ROOM}/send/m.room.message/txn-1`,
        authorization: 'Bearer as-secret',
        body: CONTENT
      }
    ])
  })

  it('refuses with an UpstreamError when the homeserver does, for the room the service is not in', async () => {
    answer = { status: 403, body: { errcode: 'M_FORBIDDEN' } }

    await expect(
      homeserver.sendMessage(ROOM, 'txn-1', CONTENT)
    ).rejects.toThrow(UpstreamError)
  })

  it('refuses with an UpstreamError when the answer holds no event id', async () => {
    answer = { status: 200, body: {} }

    await expect(
      homeserver.sendMessage(ROOM, 'txn-1', CONTENT)
    ).rejects.toThrow(UpstreamError)
  })
})
