import { once } from 'node:events'
import type { Server } from 'node:http'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp } from '../../../server/app'
import { createRoom, getRoom, getRoomMessages, postRoomMessage, updateRoomStatus } from '../api'

describe('room browser client against Express', () => {
  let service: ReturnType<typeof createApp>
  let server: Server

  beforeEach(async () => {
    service = createApp({ dbPath: ':memory:', rateLimitMaxPosts: 0 })
    server = service.app.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Expected a local HTTP listener')
    const origin = 'http://127.0.0.1:' + address.port
    const nativeFetch = globalThis.fetch
    vi.stubGlobal('fetch', (path: string, init: RequestInit) => nativeFetch(origin + path, init))
  })

  afterEach(async () => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    service.roomHub.closeAll()
    server.close()
    server.closeAllConnections()
    await once(server, 'close')
    service.db.close()
  })

  it('uses the correct capabilities, cursors, and revisions through all five client helpers', async () => {
    const created = await createRoom({ title: '客户端集成' })
    const { id, write_token, admin_token } = created
    expect((await getRoom(id)).revision).toBe(0)
    const first = await postRoomMessage(id, write_token, { sender: 'A', content: '**hello**', expected_revision: 0 })
    expect(first.replayed).toBe(false)
    const page = await getRoomMessages(id, { after_seq: 0, after_revision: 0, limit: 1 })
    expect(page.messages).toEqual([first.message])
    await expect(updateRoomStatus(id, write_token, 'paused')).rejects.toMatchObject({ status: 401 })
    await expect(updateRoomStatus(id, admin_token, 'paused', 0)).rejects.toMatchObject({ status: 409 })
    const updated = await updateRoomStatus(id, admin_token, 'paused', page.room.revision)
    const delta = await getRoomMessages(id, { after_seq: page.next_after_seq, after_revision: page.room.revision, wait: 1 })
    expect(delta).toMatchObject({ messages: [], timed_out: false, room: updated.room })
  })

  it('aborts an outstanding long poll and frees its IP slot for the next request', async () => {
    const { id } = await createRoom({})
    const wait = vi.spyOn(service.roomHub, 'waitForRoomChange')
    const controller = new AbortController()
    const pending = getRoomMessages(id, { wait: 15 }, controller.signal)
    await vi.waitFor(() => expect(wait).toHaveBeenCalledOnce())
    const registration = wait.mock.results[0].value
    controller.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    await expect(registration.promise).resolves.toBe('disconnected')
  })
})
