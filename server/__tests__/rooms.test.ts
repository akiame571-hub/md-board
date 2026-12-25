import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import Database from 'better-sqlite3'
import request from 'supertest'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, type AppOptions } from '../app.js'
import { createRoomHub } from '../roomHub.js'
import type { CreatedRoom } from '../roomTypes.js'

const day = 86_400_000
const message = { sender: '研究员', content: '  # 原文\n\n思路 A\n' }
const sha256 = (token: string) => createHash('sha256').update(token).digest('hex')
const path = (room: CreatedRoom) => '/api/rooms/' + room.id

describe('collaborative rooms', () => {
  let root: string
  let clock: number
  let server: ReturnType<typeof createApp>

  function start(options: AppOptions = {}) {
    server = createApp({
      dbPath: join(root, 'rooms.db'), distDir: resolve('.'), publicBaseUrl: 'https://md.example.com',
      rateLimitMaxPosts: 0, gcIntervalMs: 0, viewFlushIntervalMs: 0, now: () => clock, ...options,
    })
    return server
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'md-room-'))
    clock = Date.UTC(2026, 0, 1)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    server?.db.close()
    rmSync(root, { recursive: true, force: true })
  })

  async function create(body = {}): Promise<CreatedRoom> {
    const response = await request(server.app).post('/api/rooms').send(body)
      .expect('Cache-Control', 'no-store').expect(201)
    return response.body
  }

  function post(room: CreatedRoom, body = {}, token = room.write_token) {
    return request(server.app).post(path(room) + '/messages')
      .set('X-Room-Token', token).send({ ...message, ...body })
  }

  function patch(room: CreatedRoom, status: string, expected_revision?: number, token = room.admin_token) {
    return request(server.app).patch(path(room)).set('X-Room-Admin-Token', token).send({ status, expected_revision })
  }

  function paste(length: number) {
    return request(server.app).post('/api/pastes').send({ content: 'p'.repeat(length) })
  }

  function poll(room: CreatedRoom, after = 0, revision = 0) {
    return request(server.app).get(path(room) + '/messages')
      .query({ wait: 20, after_seq: after, after_revision: revision }).timeout(2500).then(response => response)
  }

  it('returns two fresh capabilities only at creation, persists hashes and exposes exact public fields', async () => {
    const { app, db } = start()
    const room = await create()
    const { admin_token, write_token, ...publicRoom } = room
    expect(write_token).toMatch(/^mdbw_[\w-]{43}$/)
    expect(admin_token).toMatch(/^mdba_[\w-]{43}$/)
    expect(publicRoom).toEqual({
      id: expect.stringMatching(/^[\w-]{8}$/), url: '/r/' + room.id, title: 'Agent 协作对话', topic: '',
      max_messages: 20, message_count: 0, revision: 0, status: 'open', next_actor: '',
      created_at: new Date(clock).toISOString(), last_activity_at: new Date(clock).toISOString(),
      expires_at: new Date(clock + 7 * day).toISOString(),
    })
    const second = await create()
    expect(second.write_token).not.toBe(write_token)
    expect(second.admin_token).not.toBe(admin_token)
    expect(db.getRoomById(room.id)).toEqual(publicRoom)
    const raw = new Database(join(root, 'rooms.db'), { readonly: true })
    try {
      const row = raw.prepare('SELECT * FROM rooms WHERE id = ?').get(room.id)
      expect(row).toMatchObject({ write_token_hash: sha256(write_token), admin_token_hash: sha256(admin_token) })
      expect(JSON.stringify(row)).not.toMatch(/mdb[wa]_/)
    } finally {
      raw.close()
    }
    const key = 'private-deduplication-key'
    const posted = await post(room, { idempotency_key: key }).expect(201)
    const metadata = await request(app).get(path(room)).expect('Cache-Control', 'no-store').expect(200)
    const page = await request(app).get(path(room) + '/messages').expect('Cache-Control', 'no-store')
      .expect('X-Accel-Buffering', 'no').expect(200)
    const html = await request(app).get(room.url).expect(200)
    expect(html.text).toContain('AI Agent 多轮协作对话房')
    expect(metadata.body).toEqual({ ...publicRoom, revision: 1, message_count: 1 })
    expect(page.body).toEqual({
      room: metadata.body, messages: [{
        room_id: room.id, seq: 1, ...message, model_tag: '', kind: 'message',
        reply_to_seq: null, next_actor: '', created_at: room.created_at,
      }], has_more: false, next_after_seq: 1, timed_out: false,
    })
    for (const response of [metadata, page, html, posted]) {
      for (const secret of [write_token, admin_token, sha256(write_token), sha256(admin_token), 'token_hash', key]) {
        expect(response.text).not.toContain(secret)
      }
    }
  })

  it('serves escaped OG metadata, exact theme CSP, and instant read-only HEAD probes', async () => {
    const { app, roomHub } = start()
    const room = await create({ title: '<T> & $1', topic: '主题 "X" <script>' })
    const html = await request(app).get(room.url).expect(200)
    expect(html.text).toContain('<title>&lt;T&gt; &amp; $1 - Markdown 小黑板</title>')
    expect(html.text).toContain('<meta property="og:description" content="主题 &quot;X&quot; &lt;script&gt;" />')
    expect(html.text).toContain('content="https://md.example.com' + room.url + '"')
    expect(html.text).toContain('content="https://md.example.com/og-card.png"')
    const script = readFileSync('index.html', 'utf8').match(/<script[^>]+id="init-theme"[^>]*>([\s\S]*?)<\/script>/)![1]
    const digest = createHash('sha256').update(script).digest('base64')
    const csp = html.headers['content-security-policy']
    expect(csp).toContain(`script-src 'self' 'sha256-${digest}'`)
    expect(csp).toContain("frame-ancestors 'self' https: http://localhost:* http://127.0.0.1:*")
    const wait = vi.spyOn(roomHub, 'waitForRoomChange')
    await request(app).head(room.url).expect('Content-Security-Policy', csp).expect(200)
    await request(app).head(path(room)).expect('Cache-Control', 'no-store').expect(200)
    await request(app).head(path(room) + '/messages?wait=20').expect('X-Accel-Buffering', 'no').expect(200)
    expect(wait).not.toHaveBeenCalled()
    for (const url of ['/r/missing', '/api/rooms/missing', '/api/rooms/missing/messages']) {
      await request(app).head(url).expect(404)
      await request(app).get(url).expect(404)
    }
  })

  it('rejects missing and incorrect tokens, keeps moderation admin-only and accepts both posting roles', async () => {
    const { app } = start()
    const room = await create()
    await request(app).post(path(room) + '/messages').send(message).expect(401)
    await post(room, {}, 'wrong').expect(401)
    await request(app).patch(path(room)).set('X-Room-Token', room.admin_token).send({ status: 'paused' }).expect(401)
    await patch(room, 'paused', 0, room.write_token).expect(401)
    await patch(room, 'paused', 0, 'wrong').expect(401)
    await post(room).expect(201)
    await post(room, { reply_to_seq: 1 }, room.admin_token).expect(201)
    await patch(room, 'paused', 2).expect(200)
    await patch(room, 'open', 3).expect(200)
    const other = await create()
    await post(other, {}, room.write_token).expect(401)
    await patch(other, 'paused', 0, room.admin_token).expect(401)
  })

  it.each(['done', 'capacity'])('replays identical requests before stale revision or closure by %s', async reason => {
    const { db, roomHub } = start()
    const room = await create({ max_messages: reason === 'done' ? 10 : 2, next_actor: 'A' })
    const notify = vi.spyOn(roomHub, 'notifyRoom')
    const first = await post(room, { kind: 'handoff', next_actor: 'B' }).expect(201)
    expect(first.body.room.next_actor).toBe('B')
    const final = {
      idempotency_key: 'turn-two', expected_revision: 1, kind: reason === 'done' ? 'done' : 'message',
      reply_to_seq: 1, model_tag: 'model', next_actor: 'C',
    }
    const response = await post(room, final).expect(201)
    expect(response.body.room).toMatchObject({ status: 'closed', revision: 2, message_count: 2, next_actor: 'C' })
    expect(response.body.replayed).toBe(false)
    const bytes = db.getTotalBytes()
    const replay = await post(room, final).expect(200)
    expect(replay.body).toEqual({ ...response.body, replayed: true })
    for (const delta of [
      { content: '改' }, { sender: message.sender + ' ' }, { model_tag: '' },
      { kind: 'handoff' }, { reply_to_seq: 9 }, { next_actor: '' },
    ]) {
      const conflict = await post(room, { ...final, ...delta }).expect(409)
      expect(conflict.body.code).toBe('idempotency_conflict')
    }
    expect(db.getTotalBytes()).toBe(bytes)
    expect(notify).toHaveBeenCalledTimes(2)
    await post(room).expect(409)
    await patch(room, 'open').expect(409)
    await patch(room, 'paused').expect(409)
  })

  it('serializes concurrent turns, checks revisions before status and enforces valid reply sequences', async () => {
    start()
    const room = await create({ next_actor: 'A' })
    const turns = await Promise.all([post(room, { expected_revision: 0 }), post(room, { expected_revision: 0 })])
    expect(turns.map(turn => turn.status).sort()).toEqual([201, 409])
    expect(turns.find(turn => turn.status === 409)?.body).toMatchObject({ code: 'revision_conflict', room: { revision: 1 } })
    for (const reply_to_seq of [-1, 0, 1.5, 2, '1']) await post(room, { reply_to_seq }).expect(400)
    await patch(room, 'paused', 0).expect(409)
    clock += 1000
    const paused = await patch(room, 'paused', 1).expect(200)
    expect(paused.body.room).toMatchObject({ revision: 2, next_actor: 'A', last_activity_at: new Date(clock).toISOString() })
    expect((await post(room, { expected_revision: 1 }).expect(409)).body.code).toBe('revision_conflict')
    expect((await post(room).expect(409)).body.code).toBe('room_not_open')
    await patch(room, 'open', 2).expect(200)
    await post(room, { reply_to_seq: 1, expected_revision: 3 }).expect(201)
  })

  it('rejects invalid room bounds, reserved kinds, malformed messages and bad polling parameters', async () => {
    const { app } = start()
    for (const draft of [
      { max_messages: 1 }, { max_messages: 201 }, { max_messages: 2.5 }, { ttl_days: 0 }, { ttl_days: 91 },
      { title: '标'.repeat(201) }, { topic: 'a'.repeat(501) }, { next_actor: 'a'.repeat(51) }, { topic: 12 },
    ]) await request(app).post('/api/rooms').send(draft).expect(400)
    const room = await create({ ttl_days: 90, max_messages: 200, title: '📚'.repeat(200) })
    for (const draft of [
      { sender: ' ' }, { content: '  ' }, { kind: 'system' }, { kind: 'unknown' }, { next_actor: 1 },
      { model_tag: 'a'.repeat(51) }, { idempotency_key: 'a'.repeat(129) }, { expected_revision: -1 },
    ]) await post(room, draft).expect(400)
    await patch(room, 'unknown').expect(400)
    await patch(room, 'open', 1.5).expect(400)
    for (const query of ['limit=0', 'limit=51', 'wait=21', 'wait=-1', 'after_seq=1.2', 'after_revision=-1', 'limit=2&limit=1']) {
      await request(app).get(path(room) + '/messages?' + query).expect(400)
    }
    await request(app).post('/api/rooms').type('json').send('{').expect('Cache-Control', 'no-store').expect(400)
    await post(room, { content: '📚'.repeat(32768) + 'a' }).expect(413)
    await post(room, { content: '📚'.repeat(32768) }).expect(201)
  })

  it('limits room creation and message posts per IP without consuming paste capacity', async () => {
    const { app } = start({ rateLimitMaxPosts: 2, trustProxy: 1 })
    const room = await create()
    await post(room).expect(201)
    await post(room).expect('Retry-After', '60').expect(429)
    await request(app).post('/api/rooms').send({}).expect(429)
    await request(app).post('/api/rooms').set('X-Forwarded-For', '192.0.2.1').send({}).expect(201)
    await paste(10).expect(201)
  })

  it.each(['message', 'paused', 'closed'])('wakes registered HTTP waiters immediately on %s', async change => {
    const { roomHub } = start()
    const room = await create()
    const wait = vi.spyOn(roomHub, 'waitForRoomChange')
    const pending = poll(room)
    await vi.waitFor(() => expect(wait).toHaveBeenCalledOnce())
    if (change === 'message') await post(room).expect(201)
    else await patch(room, change).expect(200)
    const response = await pending
    expect(response.status).toBe(200)
    expect(response.body).toMatchObject({ room: { revision: 1, status: change === 'message' ? 'open' : change }, timed_out: false })
    expect(response.body.messages).toHaveLength(change === 'message' ? 1 : 0)
    expect((await poll(room, response.body.next_after_seq, 0)).body.room.revision).toBe(1)
    expect(wait).toHaveBeenCalledOnce()
  })

  it('rechecks after subscribing and releases the waiter even when an earlier change had no listener', async () => {
    const { db, roomHub } = start()
    const room = await create()
    const register = roomHub.waitForRoomChange
    vi.spyOn(roomHub, 'waitForRoomChange').mockImplementationOnce((...args) => {
      db.updateRoomStatus(room.id, sha256(room.admin_token), { status: 'paused' })
      return register(...args)
    })
    const response = await poll(room)
    expect(response.body).toMatchObject({ room: { status: 'paused' }, timed_out: false })
  })

  it('rejects a fifth client-IP waiter with Retry-After and promptly drains existing polls on DB shutdown', async () => {
    const { db, roomHub } = start()
    const room = await create()
    const wait = vi.spyOn(roomHub, 'waitForRoomChange')
    const pending = Array.from({ length: 4 }, () => poll(room))
    await vi.waitFor(() => expect(wait).toHaveBeenCalledTimes(4))
    const rejected = await poll(room)
    expect(rejected.status).toBe(503)
    expect(rejected.headers['retry-after']).toBe('5')
    db.close()
    expect((await Promise.all(pending)).map(response => response.status)).toEqual([503, 503, 503, 503])
  })

  it('distinguishes a poll timeout from a non-blocking empty page', async () => {
    const { app } = start()
    const room = await create()
    const url = path(room) + '/messages'
    expect((await request(app).get(url).expect(200)).body.timed_out).toBe(false)
    expect((await request(app).get(url + '?wait=1').expect(200)).body.timed_out).toBe(true)
  })

  it('bounds encoded pages to 512 KiB, advances by sequence and always returns the first available message', async () => {
    const { db, app } = start()
    const room = await create()
    for (let n = 0; n < 6; n++) await post(room, { content: '字'.repeat(40000) }).expect(201)
    const url = path(room) + '/messages'
    const first = await request(app).get(url).expect(200)
    expect(Buffer.byteLength(first.text)).toBeLessThanOrEqual(512 * 1024)
    expect(first.body).toMatchObject({ has_more: true, next_after_seq: 4 })
    const second = await request(app).get(url + '?after_seq=4&limit=1').expect(200)
    expect(second.body).toMatchObject({ has_more: true, next_after_seq: 5, messages: [{ seq: 5 }] })
    expect(db.getRoomMessages(room.id, { afterSeq: 5, limit: 50, maxPageBytes: 1 })).toMatchObject({
      has_more: false, next_after_seq: 6, messages: [{ seq: 6 }],
    })
  })

  it('protects the destination while evicting across both tables and cascades message deletion after commit', async () => {
    const { db, roomHub } = start({ maxDbBytes: 100 })
    const room = await create({ title: 'R' })
    clock++
    const old = await paste(60).expect(201)
    clock++
    await post(room, { content: 'a'.repeat(60) }).expect(201)
    expect(db.pasteExists(old.body.id)).toBe(false)
    expect(db.getTotalBytes()).toBe(61)
    const raw = new Database(join(root, 'rooms.db'), { readonly: true })
    try {
      expect(raw.pragma('foreign_keys', { simple: true })).toBe(1)
      const count = raw.prepare('SELECT COUNT(*) FROM room_messages').pluck()
      expect(count.get()).toBe(1)
      const wait = vi.spyOn(roomHub, 'waitForRoomChange')
      const pending = poll(room, 1, 1)
      await vi.waitFor(() => expect(wait).toHaveBeenCalledOnce())
      clock++
      await paste(50).expect(201)
      expect((await pending).status).toBe(404)
      expect(count.get()).toBe(0)
      expect(db.roomExists(room.id)).toBe(false)
      expect(db.getTotalBytes()).toBe(50)
    } finally {
      raw.close()
    }
  })

  it('rolls back partial LRU evictions, buffered views and notifications when the destination alone cannot fit', async () => {
    const { db, roomHub } = start({ maxDbBytes: 100 })
    const dest = await create({ title: 'D' })
    await post(dest, { content: 'a'.repeat(50) }).expect(201)
    const other = await create({ title: 'other' })
    const existing = await paste(40).expect(201)
    db.getPasteAndRecordView(existing.body.id)
    const notify = vi.spyOn(roomHub, 'notifyRoom')
    await post(dest, { content: 'b'.repeat(50) }).expect(507)
    await paste(101).expect(507)
    expect(db.roomExists(other.id)).toBe(true)
    expect(db.getRoomById(dest.id)?.revision).toBe(1)
    expect(db.getPasteById(existing.body.id)?.views).toBe(1)
    db.flushViews()
    expect(db.getPasteById(existing.body.id)?.views).toBe(1)
    expect(db.getTotalBytes()).toBe(96)
    expect(notify).not.toHaveBeenCalled()
  })

  it('rolls back expired rows under reject quota and reports deleted IDs only after a successful purge', async () => {
    const { db, app, roomHub } = start({ maxDbBytes: 100, evictionPolicy: 'reject' })
    const expiring = await create({ title: 'X', ttl_days: 1 })
    const live = await create({ title: 'Y' })
    const existing = await paste(90).expect(201)
    const notify = vi.spyOn(roomHub, 'notifyRoom')
    clock += day
    await post(live, { content: 'b'.repeat(10) }).expect(507)
    await paste(10).expect(507)
    await request(app).post('/api/rooms').send({ title: 'a'.repeat(10) }).expect(507)
    expect(db.getTotalBytes()).toBe(92)
    expect(db.pasteExists(existing.body.id)).toBe(true)
    expect(notify).not.toHaveBeenCalled()
    expect(db.purgeExpired({ includeRoomIds: true })).toEqual({ deletedCount: 1, deletedRoomIds: [expiring.id] })
    expect(notify).toHaveBeenCalledWith(expiring.id)
    expect(db.getRoomById(live.id)?.revision).toBe(0)
  })

  it.each(['gc', 'write'])('hides expired rooms from every route and wakes polls on %s', async source => {
    const { app, db, roomHub } = start({ pasteTtlDays: 1 })
    const room = await create({ ttl_days: 1 })
    await paste(30).expect(201)
    const wait = vi.spyOn(roomHub, 'waitForRoomChange')
    const pending = poll(room)
    await vi.waitFor(() => expect(wait).toHaveBeenCalledOnce())
    clock += day
    expect(db.roomExists(room.id)).toBe(false)
    await request(app).get(room.url).expect(404)
    await request(app).get(path(room)).expect(404)
    await post(room).expect(404)
    await patch(room, 'paused').expect(404)
    if (source === 'gc') expect(db.purgeExpired({ includeRoomIds: true })).toEqual({ deletedCount: 2, deletedRoomIds: [room.id] })
    else await paste(1).expect(201)
    expect((await pending).status).toBe(404)
    expect(db.purgeExpired()).toBe(0)
  })
})

describe('room waiter registry', () => {
  it('enforces room, IP and global caps independently and recycles all slots after notification', async () => {
    const hub = createRoomHub()
    const wait = (room: string, ip: string) => hub.waitForRoomChange(room, ip, 20000, new EventEmitter())
    const rejected = { ok: false, retryAfterSeconds: 5 }
    const promises = []
    for (let n = 0; n < 200; n++) {
      const registration = wait(String(Math.floor(n / 16)), String(Math.floor(n / 4)))
      if (!registration.ok) throw new Error('valid waiter was rejected')
      promises.push(registration.promise)
      if (n === 3) expect(wait('other', '0')).toEqual(rejected)
      if (n === 15) expect(wait('0', 'other')).toEqual(rejected)
    }
    expect(wait('other', 'other')).toEqual(rejected)
    hub.notifyRoom('0')
    expect(await Promise.all(promises.slice(0, 16))).toEqual(Array(16).fill('change'))
    expect(wait('0', '0').ok).toBe(true)
    hub.closeAll()
    expect(await Promise.all(promises.slice(16))).toEqual(Array(184).fill('shutdown'))
  })

  it.each(['finish', 'close', 'timeout'])('removes both listeners and client slots after %s', async reason => {
    const hub = createRoomHub()
    const response = new EventEmitter()
    for (let n = 0; n < 6; n++) {
      const waiter = hub.waitForRoomChange('room', 'ip', 1, response)
      if (!waiter.ok) throw new Error('leaked waiter')
      if (reason !== 'timeout') response.emit(reason)
      expect(await waiter.promise).toBe(reason === 'timeout' ? 'timeout' : 'disconnected')
      waiter.cancel()
      expect(response.eventNames()).toEqual([])
    }
  })
})
