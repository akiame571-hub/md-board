import { createHash, randomBytes } from 'node:crypto'
import { Router, type Request, type Response } from 'express'
import { nanoid } from 'nanoid'
import { MAX_PAGE_BYTES, type openDatabase } from './db.js'
import { createRateLimiter, type RateLimitOptions } from './rateLimit.js'
import type { PublicRoom } from './roomTypes.js'
import { MAX_MODEL_TAG_CHARS, MAX_TITLE_CHARS } from './utils.js'

const errors = {
  not_found: [404, '协作房不存在或已过期'],
  unauthorized: [401, '口令无效或权限不足'],
  invalid_reply_to: [400, '回复的消息序号无效'],
  quota_exceeded: [507, '存储空间已满，请稍后再试'],
  revision_conflict: [409, '对话已更新，请查看最新内容后重试'],
  idempotency_conflict: [409, '这次请求使用的幂等键已对应其他内容'],
  room_not_open: [409, '协作房已暂停或结束'],
  max_messages_reached: [409, '已达到对话条数上限'],
  closed_terminal: [409, '已结束的协作房无法恢复'],
} as const

function fail(res: Response, code: keyof typeof errors, room?: PublicRoom) {
  const [status, error] = errors[code]
  res.status(status).json({ error, code, room })
}

function digest(token: string) {
  return createHash('sha256').update(token).digest('hex')
}

function clientIp(req: Request) {
  return req.ip || req.socket.remoteAddress || 'unknown'
}

function validText(value: unknown, max: number): value is string {
  return typeof value === 'string' && Array.from(value).length <= max
}

function validInt(value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max
}

function queryInt(raw: unknown, fallback: number) {
  if (raw === undefined) return fallback
  return typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : NaN
}

export function roomRoutes(db: ReturnType<typeof openDatabase>, rateOptions: RateLimitOptions) {
  const router = Router()
  const { roomHub } = db
  const limiter = createRateLimiter(rateOptions)
  router.use((req, res, next) => {
    if (req.method === 'POST') {
      const limit = limiter.check(clientIp(req))
      if (!limit.allowed) {
        res.set('Retry-After', String(limit.retryAfterSeconds)).status(429).json({ error: '发布过于频繁，请稍后再试' })
        return
      }
    }
    next()
  })

  router.post('/', (req, res) => {
    const { title = '', topic = '', max_messages = 20, ttl_days = 7, next_actor = '' } = req.body ?? {}
    if (Array.isArray(req.body) || !validText(title, MAX_TITLE_CHARS) || !validText(topic, 500) ||
        !validText(next_actor, 50) || !validInt(max_messages, 2, 200) || !validInt(ttl_days, 1, 90)) {
      res.status(400).json({ error: '请检查协作房信息、条数上限（2–200）和有效期（1–90 天）' })
      return
    }
    const write_token = 'mdbw_' + randomBytes(32).toString('base64url')
    const admin_token = 'mdba_' + randomBytes(32).toString('base64url')
    for (let attempt = 0; attempt < 10; attempt++) {
      const id = nanoid(8)
      const outcome = db.createRoom({
        id, title: title.trim() || 'Agent 协作对话', topic: topic.trim(), next_actor: next_actor.trim(),
        max_messages, ttl_days, write_token_hash: digest(write_token), admin_token_hash: digest(admin_token),
      })
      if (outcome === 'conflict') continue
      if (outcome === 'quota_exceeded') return fail(res, outcome)
      res.status(201).json({ ...db.getRoomById(id), write_token, admin_token })
      return
    }
    res.status(500).json({ error: '创建协作房失败，请重试' })
  })

  router.head('/:id', (req, res) => {
    res.status(db.roomExists(req.params.id) ? 200 : 404).end()
  })
  router.get('/:id', (req, res) => {
    const room = db.getRoomById(req.params.id)
    if (!room) return fail(res, 'not_found')
    res.json(room)
  })

  router.head('/:id/messages', (req, res) => {
    res.set('X-Accel-Buffering', 'no').status(db.roomExists(req.params.id) ? 200 : 404).end()
  })
  router.get('/:id/messages', async (req, res) => {
    res.set('X-Accel-Buffering', 'no')
    const { id } = req.params
    const afterSeq = queryInt(req.query.after_seq, 0)
    const afterRevision = req.query.after_revision === undefined ? undefined : queryInt(req.query.after_revision, 0)
    const limit = queryInt(req.query.limit, 20)
    const wait = queryInt(req.query.wait, 0)
    if (!validInt(afterSeq) || (afterRevision !== undefined && !validInt(afterRevision)) ||
        !validInt(limit, 1, 50) || !validInt(wait, 0, 20)) {
      res.status(400).json({ error: '消息游标、条数或等待时间无效' })
      return
    }
    const read = () => db.getRoomMessages(id, { afterSeq, limit, maxPageBytes: MAX_PAGE_BYTES })
    let page = read()
    if (!page) return fail(res, 'not_found')
    let timedOut = false
    const revision = afterRevision ?? page.room.revision
    const unchanged = () => page && !page.messages.length && page.room.revision === revision && page.room.status !== 'closed'
    if (wait && unchanged()) {
      const waiter = roomHub.waitForRoomChange(id, clientIp(req), wait * 1000, res)
      if (!waiter.ok) {
        res.set('Retry-After', String(waiter.retryAfterSeconds)).status(503).json({ error: '等待连接过多，请稍后重试' })
        return
      }
      try {
        // Recheck after registration to cover a commit between the first snapshot and subscription.
        page = read()
        if (unchanged()) {
          const reason = await waiter.promise
          if (reason === 'disconnected' || res.destroyed || res.writableEnded) return
          if (reason === 'shutdown') {
            res.status(503).set('Retry-After', '5').json({ error: '服务正在重启，请稍后重试' })
            return
          }
          page = read()
          timedOut = reason === 'timeout' && Boolean(unchanged())
        }
      } finally {
        waiter.cancel()
      }
    }
    if (!page) return fail(res, 'not_found')
    res.json({ ...page, timed_out: timedOut })
  })

  router.post('/:id/messages', (req, res) => {
    const { id } = req.params
    const token = req.get('X-Room-Token')
    if (!token) return fail(res, 'unauthorized')
    const {
      sender, model_tag = '', kind = 'message', reply_to_seq, next_actor, content, expected_revision, idempotency_key,
    } = req.body ?? {}
    if (!validText(sender, 50) || !sender.trim() || !validText(model_tag, MAX_MODEL_TAG_CHARS) ||
        !['message', 'handoff', 'done'].includes(kind) || typeof content !== 'string' || !content.trim() ||
        (next_actor !== undefined && !validText(next_actor, 50)) ||
        (expected_revision !== undefined && !validInt(expected_revision)) ||
        (idempotency_key !== undefined && (!validText(idempotency_key, 128) || !idempotency_key.trim()))) {
      res.status(400).json({ error: '请检查发言人、消息类型、正文和其他消息字段' })
      return
    }
    if (Buffer.byteLength(content) > 128 * 1024) {
      res.status(413).json({ error: '消息正文不能超过 128 KiB' })
      return
    }
    const result = db.postRoomMessage(id, digest(token), {
      sender, model_tag, kind, reply_to_seq, next_actor,
      content, expected_revision, idempotency_key,
    })
    if (!('message' in result)) return fail(res, result.outcome, 'room' in result ? result.room : undefined)
    const replayed = result.outcome === 'replayed'
    if (!replayed) roomHub.notifyRoom(id)
    res.status(replayed ? 200 : 201).json({ room: result.room, message: result.message, replayed })
  })

  router.patch('/:id', (req, res) => {
    const token = req.get('X-Room-Admin-Token')
    if (!token) return fail(res, 'unauthorized')
    const { status, expected_revision } = req.body ?? {}
    if (!['open', 'paused', 'closed'].includes(status) ||
        (expected_revision !== undefined && !validInt(expected_revision))) {
      res.status(400).json({ error: '协作房状态或版本号无效' })
      return
    }
    const { id } = req.params
    const result = db.updateRoomStatus(id, digest(token), { status, expectedRevision: expected_revision })
    if (result.outcome !== 'updated') return fail(res, result.outcome, 'room' in result ? result.room : undefined)
    roomHub.notifyRoom(id)
    res.json({ room: result.room })
  })
  return router
}
