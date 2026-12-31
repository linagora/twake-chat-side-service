import { describe, expect, it, vi } from 'vitest'
import { brokerUserOf, publisherOn } from './broker.ts'

describe('publisherOn', () => {
  it('publishes each event under the broker user it connects as', async () => {
    const client = { publish: vi.fn().mockResolvedValue(undefined) }
    const event = { id: 'e1' }

    await publisherOn(client, 'activity', 'twake-chat-org-acme').publish(
      'com.twake.chat.message.created.v1',
      event,
      'e1'
    )

    expect(client.publish).toHaveBeenCalledWith(
      'activity',
      'com.twake.chat.message.created.v1',
      event,
      { messageId: 'e1', userId: 'twake-chat-org-acme' }
    )
  })
})

describe('brokerUserOf', () => {
  it('reads the user of the AMQP URL', () => {
    expect(
      brokerUserOf('amqp://twake-chat-org-acme:secret@rabbitmq:5672')
    ).toBe('twake-chat-org-acme')
    expect(brokerUserOf('amqps://a%40b:secret@rabbitmq/vhost')).toBe('a@b')
  })

  it('names no user for a URL without one', () => {
    expect(brokerUserOf('amqp://rabbitmq:5672')).toBe(null)
  })
})
