import { timingSafeEqual } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import Database from 'better-sqlite3'
import { createRoomHub } from './roomHub.js'
import type { MessageDraft, PublicRoom, RoomMessage, RoomPageData, RoomStatus } from './roomTypes.js'
import { extractSummary } from './utils.js'

export interface Paste {
  id: string
  title: string
  model_tag: string
  content: string
  created_at: string
  views: number
}

export interface PasteMeta {
  id: string
  title: string
  summary: string
}

export interface NewPasteInput {
  id: string
  title: string
  model_tag: string
  content: string
  summary: string
  size_bytes: number
  created_at: string
}

export type EvictionPolicy = 'lru' | 'reject'

export interface DatabaseOptions {
  dbPath?: string
  maxDbBytes?: number
  pasteTtlDays?: number
  evictionPolicy?: EvictionPolicy
  viewFlushIntervalMs?: number
  gcIntervalMs?: number
  now?: () => number
}

export type CreatePasteOutcome = 'created' | 'conflict' | 'quota_exceeded'

export interface NewRoomInput {
  id: string
  title: string
  topic: string
  write_token_hash: string
  admin_token_hash: string
  max_messages: number
  next_actor: string
  ttl_days: number
}

type RoomConflict = 'revision_conflict' | 'room_not_open' | 'max_messages_reached' | 'idempotency_conflict'
type PostResult =
  | { outcome: 'not_found' | 'unauthorized' | 'invalid_reply_to' | 'quota_exceeded' }
  | { outcome: RoomConflict; room: PublicRoom }
  | { outcome: 'created' | 'replayed'; room: PublicRoom; message: RoomMessage }
type StatusResult =
  | { outcome: 'not_found' | 'unauthorized' }
  | { outcome: 'revision_conflict' | 'closed_terminal' | 'updated'; room: PublicRoom }

interface WriteEffects {
  deletedRoomIds: string[]
  flushedViews: boolean
}

export const MAX_PAGE_BYTES = 512 * 1024
const quotaExceeded = Symbol('quota_exceeded')

function matchesHash(hash: string, storedHash: string) {
  const given = Buffer.from(hash, 'hex')
  const expected = Buffer.from(storedHash, 'hex')
  return given.length === 32 && expected.length === 32 && timingSafeEqual(given, expected)
}

export const DEFAULT_MAX_DB_BYTES = 512 * 1024 * 1024 // 512 MiB
export const DEFAULT_VIEW_FLUSH_MS = 2_000
export const DEFAULT_GC_INTERVAL_MS = 10 * 60 * 1000 // 10 minutes
const VIEW_FLUSH_BATCH_THRESHOLD = 50
const MAX_PENDING_VIEW_KEYS = 5_000

interface PasteRow extends Paste {
  summary: string
  size_bytes: number
  last_accessed_at: string
  expires_at: string | null
}

function isLockError(error: unknown): boolean {
  const code = (error as { code?: string } | null)?.code
  return code === 'SQLITE_BUSY' || code === 'SQLITE_LOCKED'
}

export function openDatabase(dbPathOrOptions: string | DatabaseOptions = {}) {
  const opts: DatabaseOptions =
    typeof dbPathOrOptions === 'string' ? { dbPath: dbPathOrOptions } : dbPathOrOptions

  const dbPath = opts.dbPath || process.env.DB_PATH || resolve('data/md-board.db')
  const maxDbBytes = opts.maxDbBytes ?? DEFAULT_MAX_DB_BYTES
  const pasteTtlMs = Math.max(0, opts.pasteTtlDays ?? 0) * 24 * 60 * 60 * 1000
  const evictionPolicy: EvictionPolicy = opts.evictionPolicy ?? 'lru'
  const viewFlushIntervalMs = opts.viewFlushIntervalMs ?? DEFAULT_VIEW_FLUSH_MS
  const gcIntervalMs = opts.gcIntervalMs ?? DEFAULT_GC_INTERVAL_MS
  const now = opts.now ?? (() => Date.now())

  if (dbPath !== ':memory:') {
    mkdirSync(dirname(dbPath), { recursive: true })
  }
  const sqlite = new Database(dbPath)
  sqlite.pragma('foreign_keys = ON')
  if (sqlite.pragma('foreign_keys', { simple: true }) !== 1) {
    sqlite.close()
    throw new Error('SQLite foreign key enforcement is required')
  }
  const roomHub = createRoomHub()
  sqlite.pragma('journal_mode = WAL')
  sqlite.pragma('busy_timeout = 5000')
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS pastes (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      model_tag TEXT NOT NULL DEFAULT '',
      content TEXT NOT NULL,
      summary TEXT NOT NULL DEFAULT '',
      size_bytes INTEGER NOT NULL DEFAULT 0,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      last_accessed_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      expires_at DATETIME,
      views INTEGER NOT NULL DEFAULT 0
    )
  `)

  // Safe incremental schema migration for existing v1.0.0 databases
  const columns = new Set(
    (sqlite.prepare('PRAGMA table_info(pastes)').all() as Array<{ name: string }>).map((c) => c.name),
  )
  if (!columns.has('summary')) {
    sqlite.exec(`ALTER TABLE pastes ADD COLUMN summary TEXT NOT NULL DEFAULT ''`)
  }
  if (!columns.has('size_bytes')) {
    sqlite.exec(`ALTER TABLE pastes ADD COLUMN size_bytes INTEGER NOT NULL DEFAULT 0`)
  }
  if (!columns.has('last_accessed_at')) {
    sqlite.exec(`ALTER TABLE pastes ADD COLUMN last_accessed_at DATETIME NOT NULL DEFAULT ''`)
    sqlite.exec(`UPDATE pastes SET last_accessed_at = created_at WHERE last_accessed_at = ''`)
  }
  if (!columns.has('expires_at')) {
    sqlite.exec(`ALTER TABLE pastes ADD COLUMN expires_at DATETIME`)
  }

  sqlite.exec(`
    CREATE INDEX IF NOT EXISTS idx_pastes_expires_at ON pastes(expires_at) WHERE expires_at IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_pastes_last_accessed_at ON pastes(last_accessed_at);
    CREATE TABLE IF NOT EXISTS rooms (
      id TEXT PRIMARY KEY CHECK(length(id) = 8),
      title TEXT NOT NULL CHECK(length(title) <= 200),
      topic TEXT NOT NULL DEFAULT '' CHECK(length(topic) <= 500),
      write_token_hash TEXT NOT NULL,
      admin_token_hash TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open', 'paused', 'closed')),
      max_messages INTEGER NOT NULL DEFAULT 20 CHECK(max_messages BETWEEN 2 AND 200),
      message_count INTEGER NOT NULL DEFAULT 0,
      revision INTEGER NOT NULL DEFAULT 0,
      next_actor TEXT NOT NULL DEFAULT '' CHECK(length(next_actor) <= 50),
      size_bytes INTEGER NOT NULL DEFAULT 0,
      created_at DATETIME NOT NULL,
      last_activity_at DATETIME NOT NULL,
      expires_at DATETIME NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_rooms_expires_at ON rooms(expires_at);
    CREATE INDEX IF NOT EXISTS idx_rooms_last_activity_at ON rooms(last_activity_at);
    CREATE TABLE IF NOT EXISTS room_messages (
      room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
      seq INTEGER NOT NULL,
      sender TEXT NOT NULL CHECK(length(sender) <= 50),
      model_tag TEXT NOT NULL DEFAULT '' CHECK(length(model_tag) <= 50),
      kind TEXT NOT NULL CHECK(kind IN ('message', 'handoff', 'done', 'system')),
      reply_to_seq INTEGER,
      next_actor TEXT NOT NULL DEFAULT '' CHECK(length(next_actor) <= 50),
      idempotency_key TEXT CHECK(length(idempotency_key) <= 128),
      content TEXT NOT NULL CHECK(length(CAST(content AS BLOB)) <= 131072),
      size_bytes INTEGER NOT NULL,
      created_at DATETIME NOT NULL,
      PRIMARY KEY(room_id, seq)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_room_messages_idempotency
      ON room_messages(room_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
  `)

  // Backfill size_bytes & summary for any legacy rows migrated from v1.0.0
  sqlite.exec(`UPDATE pastes SET size_bytes = length(CAST(content AS BLOB)) WHERE size_bytes = 0 AND length(content) > 0`)
  const missingSummaries = sqlite
    .prepare<[], { id: string; content: string }>(`SELECT id, content FROM pastes WHERE summary = '' AND length(content) > 0`)
    .all()
  if (missingSummaries.length > 0) {
    const updateSummary = sqlite.prepare<[string, string]>('UPDATE pastes SET summary = ? WHERE id = ?')
    const backfill = sqlite.transaction((rows: Array<{ id: string; content: string }>) => {
      for (const row of rows) {
        updateSummary.run(extractSummary(row.content), row.id)
      }
    })
    backfill(missingSummaries)
  }

  const insertStmt = sqlite.prepare<{
    id: string
    title: string
    model_tag: string
    content: string
    summary: string
    size_bytes: number
    created_at: string
    last_accessed_at: string
    expires_at: string | null
  }>(`
    INSERT INTO pastes (id, title, model_tag, content, summary, size_bytes, created_at, last_accessed_at, expires_at)
    VALUES (@id, @title, @model_tag, @content, @summary, @size_bytes, @created_at, @last_accessed_at, @expires_at)
  `)

  const findFullStmt = sqlite.prepare<[string, string], Paste>(
    `SELECT id, title, model_tag, content, created_at, views
     FROM pastes
     WHERE id = ? AND (expires_at IS NULL OR expires_at > ?)`,
  )
  const findMetaStmt = sqlite.prepare<[string, string], PasteMeta>(
    `SELECT id, title, summary
     FROM pastes
     WHERE id = ? AND (expires_at IS NULL OR expires_at > ?)`,
  )
  const existsStmt = sqlite.prepare<[string, string], { ok: number }>(
    `SELECT 1 AS ok FROM pastes WHERE id = ? AND (expires_at IS NULL OR expires_at > ?)`,
  )
  const deleteExpiredStmt = sqlite.prepare<[string]>(
    `DELETE FROM pastes WHERE expires_at IS NOT NULL AND expires_at <= ?`,
  )
  const deleteExpiredRooms = sqlite.prepare<[string], { id: string }>(
    `DELETE FROM rooms WHERE expires_at <= ? RETURNING id`,
  )
  const totalBytesStmt = sqlite.prepare<[], { total: number }>(
    `SELECT (SELECT COALESCE(SUM(size_bytes), 0) FROM pastes)
          + (SELECT COALESCE(SUM(size_bytes), 0) FROM rooms) AS total`,
  )
  const oldestLruStmt = sqlite.prepare<[string | null], { kind: string; id: string; size_bytes: number }>(
    `SELECT 'paste' AS kind, id, size_bytes, last_accessed_at AS activity, created_at FROM pastes
     UNION ALL
     SELECT 'room', id, size_bytes, last_activity_at, created_at FROM rooms WHERE id IS NOT ?
     ORDER BY activity, created_at, id LIMIT 32`,
  )
  const deleteByIdStmt = sqlite.prepare<[string]>(`DELETE FROM pastes WHERE id = ?`)
  const deleteRoom = sqlite.prepare<[string]>(`DELETE FROM rooms WHERE id = ?`)
  const addViewsStmt = sqlite.prepare<[number, string, string]>(
    `UPDATE pastes SET views = views + ?, last_accessed_at = ? WHERE id = ?`,
  )

  const roomFields = `id, '/r/' || id AS url, title, topic, status, max_messages, message_count,
                      revision, next_actor, created_at, last_activity_at, expires_at`
  const messageFields = `room_id, seq, sender, model_tag, kind, reply_to_seq, next_actor, content, created_at`
  const insertRoom = sqlite.prepare(`
    INSERT INTO rooms (id, title, topic, write_token_hash, admin_token_hash, max_messages,
                       next_actor, size_bytes, created_at, last_activity_at, expires_at)
    VALUES (@id, @title, @topic, @write_token_hash, @admin_token_hash, @max_messages,
            @next_actor, @size_bytes, @created_at, @created_at, @expires_at)
  `)
  const findRoom = sqlite.prepare<[string, string], PublicRoom>(
    `SELECT ${roomFields} FROM rooms WHERE id = ? AND expires_at > ?`,
  )
  const roomExistsStmt = sqlite.prepare<[string, string]>(`SELECT 1 FROM rooms WHERE id = ? AND expires_at > ?`)
  const roomHashes = sqlite.prepare<[string], { write_token_hash: string; admin_token_hash: string }>(
    `SELECT write_token_hash, admin_token_hash FROM rooms WHERE id = ?`,
  )
  const listMessages = sqlite.prepare<[string, number, number], RoomMessage>(
    `SELECT ${messageFields} FROM room_messages WHERE room_id = ? AND seq > ? ORDER BY seq LIMIT ?`,
  )
  const replayMessage = sqlite.prepare<[string, string], RoomMessage>(
    `SELECT ${messageFields} FROM room_messages WHERE room_id = ? AND idempotency_key = ?`,
  )
  const insertMessage = sqlite.prepare(`
    INSERT INTO room_messages (${messageFields}, idempotency_key, size_bytes)
    VALUES (@room_id, @seq, @sender, @model_tag, @kind, @reply_to_seq, @next_actor, @content,
            @created_at, @idempotency_key, @size_bytes)
  `)
  const advanceRoom = sqlite.prepare<[number, number, string, string | null, RoomStatus, string], PublicRoom>(`
    UPDATE rooms SET message_count = ?, revision = revision + 1, size_bytes = size_bytes + ?,
      last_activity_at = ?, next_actor = COALESCE(?, next_actor), status = ?
    WHERE id = ? RETURNING ${roomFields}
  `)
  const setStatus = sqlite.prepare<[RoomStatus, string, string], PublicRoom>(`
    UPDATE rooms SET status = ?, revision = revision + 1, last_activity_at = ?
    WHERE id = ? RETURNING ${roomFields}
  `)

  const pendingViews = new Map<string, number>()
  let closed = false

  function isoNow(): string {
    return new Date(now()).toISOString()
  }

  const flushBatchTx = sqlite.transaction((entries: Array<[string, number]>, accessTime: string) => {
    for (const [id, delta] of entries) {
      addViewsStmt.run(delta, accessTime, id)
    }
  })

  function flushViews(): boolean {
    if (closed || pendingViews.size === 0) return true
    const batch = Array.from(pendingViews.entries())
    pendingViews.clear()
    try {
      flushBatchTx(batch, isoNow())
      return true
    } catch (error) {
      // Lock degradation: keep unflushed counts in memory and retry on the next cycle.
      if (isLockError(error)) {
        for (const [id, delta] of batch) {
          if (pendingViews.size < MAX_PENDING_VIEW_KEYS || pendingViews.has(id)) {
            pendingViews.set(id, (pendingViews.get(id) ?? 0) + delta)
          }
        }
        return false
      }
      throw error
    }
  }

  function deleteExpired(currentIso: string) {
    const pastes = deleteExpiredStmt.run(currentIso).changes
    const deletedRoomIds = deleteExpiredRooms.all(currentIso).map(row => row.id)
    return { deletedCount: pastes + deletedRoomIds.length, deletedRoomIds }
  }

  const purgeTx = sqlite.transaction(() => deleteExpired(isoNow()))

  function purgeExpired(): number
  function purgeExpired(options: { includeRoomIds: true }): ReturnType<typeof deleteExpired>
  function purgeExpired(options?: { includeRoomIds: true }) {
    const result = closed ? { deletedCount: 0, deletedRoomIds: [] } : purgeTx.immediate()
    for (const id of result.deletedRoomIds) roomHub.notifyRoom(id)
    return options?.includeRoomIds ? result : result.deletedCount
  }

  // Keep pending view counters and notifications outside the SQLite rollback boundary.
  function commitWrite<T>(work: (effects: WriteEffects) => T): T | 'quota_exceeded' {
    const effects: WriteEffects = { deletedRoomIds: [], flushedViews: false }
    let result: T
    try {
      result = sqlite.transaction(work).immediate(effects)
    } catch (error) {
      if (error === quotaExceeded) return 'quota_exceeded'
      throw error
    }
    if (effects.flushedViews) pendingViews.clear()
    for (const id of effects.deletedRoomIds) roomHub.notifyRoom(id)
    return result
  }

  function reserveBytes(incoming: number, currentIso: string, effects: WriteEffects, protectedRoomId?: string) {
    if (maxDbBytes > 0 && incoming > maxDbBytes) throw quotaExceeded
    effects.deletedRoomIds = deleteExpired(currentIso).deletedRoomIds
    if (maxDbBytes <= 0) return
    let excess = totalBytesStmt.get()!.total + incoming - maxDbBytes
    if (excess <= 0) return
    if (evictionPolicy === 'reject') throw quotaExceeded

    // Reflect buffered reads before selecting victims, retaining the buffer on rollback.
    for (const [id, delta] of pendingViews) addViewsStmt.run(delta, currentIso, id)
    effects.flushedViews = true
    while (excess > 0) {
      const victims = oldestLruStmt.all(protectedRoomId ?? null)
      if (!victims.length) throw quotaExceeded
      for (const victim of victims) {
        if (victim.kind === 'room') {
          deleteRoom.run(victim.id)
          effects.deletedRoomIds.push(victim.id)
        } else {
          deleteByIdStmt.run(victim.id)
        }
        excess -= victim.size_bytes
        if (excess <= 0) return
      }
    }
  }

  function createPaste(paste: NewPasteInput): CreatePasteOutcome {
    return commitWrite(effects => {
      const currentIso = isoNow()
      if (existsStmt.get(paste.id, currentIso)) return 'conflict'
      reserveBytes(paste.size_bytes, currentIso, effects)
      insertStmt.run({
        ...paste,
        last_accessed_at: paste.created_at,
        expires_at: pasteTtlMs > 0 ? new Date(now() + pasteTtlMs).toISOString() : null,
      })
      return 'created'
    })
  }

  function createRoom(input: NewRoomInput): 'created' | 'conflict' | 'quota_exceeded' {
    return commitWrite(effects => {
      const current = now()
      const currentIso = new Date(current).toISOString()
      if (roomExistsStmt.get(input.id, currentIso)) return 'conflict'
      const size = Buffer.byteLength(input.title + input.topic + input.next_actor)
      reserveBytes(size, currentIso, effects)
      insertRoom.run({
        ...input,
        size_bytes: size,
        created_at: currentIso,
        expires_at: new Date(current + input.ttl_days * 86_400_000).toISOString(),
      })
      return 'created'
    })
  }

  interface PageOptions { afterSeq: number; limit: number; maxPageBytes?: number }
  const getRoomMessages = sqlite.transaction((
    id: string, { afterSeq, limit, maxPageBytes = MAX_PAGE_BYTES }: PageOptions,
  ): Omit<RoomPageData, 'timed_out'> | undefined => {
    const room = findRoom.get(id, isoNow())
    if (!room) return undefined
    const messages: RoomMessage[] = []
    let next = afterSeq
    // Bound the encoded response, including JSON escapes. One message always makes progress.
    let bytes = Buffer.byteLength(JSON.stringify({
      room, messages, has_more: false, next_after_seq: room.message_count, timed_out: false,
    }))
    for (const message of listMessages.iterate(id, afterSeq, limit)) {
      bytes += Buffer.byteLength(JSON.stringify(message)) + (messages.length ? 1 : 0)
      if (messages.length && bytes > Math.min(maxPageBytes, MAX_PAGE_BYTES)) break
      messages.push(message)
      next = message.seq
    }
    return { room, messages, has_more: next < room.message_count, next_after_seq: next }
  })

  function postRoomMessage(id: string, tokenHash: string, input: MessageDraft): PostResult {
    const result = commitWrite<PostResult>(effects => {
      const currentIso = isoNow()
      const room = findRoom.get(id, currentIso)
      if (!room) return { outcome: 'not_found' }
      const hashes = roomHashes.get(id)!
      const writer = matchesHash(tokenHash, hashes.write_token_hash)
      const admin = matchesHash(tokenHash, hashes.admin_token_hash)
      if (!writer && !admin) return { outcome: 'unauthorized' }

      const message: RoomMessage = {
        room_id: id,
        seq: room.message_count + 1,
        sender: input.sender,
        model_tag: input.model_tag ?? '',
        kind: input.kind ?? 'message',
        reply_to_seq: input.reply_to_seq ?? null,
        next_actor: input.next_actor ?? '',
        content: input.content,
        created_at: currentIso,
      }
      if (input.idempotency_key !== undefined) {
        const previous = replayMessage.get(id, input.idempotency_key)
        if (previous) {
          const identical = previous.sender === message.sender && previous.model_tag === message.model_tag &&
            previous.kind === message.kind && previous.reply_to_seq === message.reply_to_seq &&
            previous.next_actor === message.next_actor && previous.content === message.content
          return identical
            ? { outcome: 'replayed', room, message: previous }
            : { outcome: 'idempotency_conflict', room }
        }
      }
      if (input.expected_revision !== undefined && input.expected_revision !== room.revision) {
        return { outcome: 'revision_conflict', room }
      }
      if (room.status !== 'open') return { outcome: 'room_not_open', room }
      if (room.message_count >= room.max_messages) return { outcome: 'max_messages_reached', room }
      const reply = message.reply_to_seq
      if (reply !== null && (!Number.isInteger(reply) || reply < 1 || reply > room.message_count)) {
        return { outcome: 'invalid_reply_to' }
      }

      const size = Buffer.byteLength(message.content)
      reserveBytes(size, currentIso, effects, id)
      insertMessage.run({ ...message, idempotency_key: input.idempotency_key ?? null, size_bytes: size })
      const status = message.kind === 'done' || message.seq === room.max_messages ? 'closed' : 'open'
      const updated = advanceRoom.get(message.seq, size, currentIso, input.next_actor ?? null, status, id)!
      return { outcome: 'created', room: updated, message }
    })
    return result === 'quota_exceeded' ? { outcome: result } : result
  }

  const statusTx = sqlite.transaction((
    id: string, adminTokenHash: string, { status, expectedRevision }: { status: RoomStatus; expectedRevision?: number },
  ): StatusResult => {
    const currentIso = isoNow()
    const room = findRoom.get(id, currentIso)
    if (!room) return { outcome: 'not_found' }
    if (!matchesHash(adminTokenHash, roomHashes.get(id)!.admin_token_hash)) return { outcome: 'unauthorized' }
    if (expectedRevision !== undefined && expectedRevision !== room.revision) {
      return { outcome: 'revision_conflict', room }
    }
    if (room.status === 'closed' && status !== 'closed') return { outcome: 'closed_terminal', room }
    return { outcome: 'updated', room: setStatus.get(status, currentIso, id)! }
  })

  const flushTimer =
    viewFlushIntervalMs > 0
      ? setInterval(() => {
          try {
            flushViews()
          } catch {
            // Best-effort background flush; never crash the process.
          }
        }, viewFlushIntervalMs)
      : null
  flushTimer?.unref()

  const gcTimer =
    gcIntervalMs > 0
      ? setInterval(() => {
          try {
            purgeExpired()
          } catch {
            // Best-effort background GC; never crash the process.
          }
        }, gcIntervalMs)
      : null
  gcTimer?.unref()

  function withPendingViews(paste: Paste | undefined): Paste | undefined {
    if (!paste) return undefined
    const delta = pendingViews.get(paste.id) ?? 0
    return delta > 0 ? { ...paste, views: paste.views + delta } : paste
  }

  return {
    roomHub,
    createPaste,
    createRoom,
    getRoomById(id: string): PublicRoom | undefined {
      return findRoom.get(id, isoNow())
    },
    roomExists(id: string): boolean {
      return Boolean(roomExistsStmt.get(id, isoNow()))
    },
    getRoomMessages,
    postRoomMessage,
    updateRoomStatus: statusTx.immediate,
    getPasteById(id: string): Paste | undefined {
      return withPendingViews(findFullStmt.get(id, isoNow()))
    },
    getPasteMetaById(id: string): PasteMeta | undefined {
      return findMetaStmt.get(id, isoNow())
    },
    pasteExists(id: string): boolean {
      return Boolean(existsStmt.get(id, isoNow()))
    },
    recordView(id: string): number {
      const next = (pendingViews.get(id) ?? 0) + 1
      if (pendingViews.size < MAX_PENDING_VIEW_KEYS || pendingViews.has(id)) {
        pendingViews.set(id, next)
      }
      if (pendingViews.size >= VIEW_FLUSH_BATCH_THRESHOLD) {
        queueMicrotask(() => {
          try {
            flushViews()
          } catch {
            // Handled via lock degradation
          }
        })
      }
      return next
    },
    getPasteAndRecordView(id: string): Paste | undefined {
      const paste = findFullStmt.get(id, isoNow())
      if (!paste) return undefined
      const delta = this.recordView(id)
      return { ...paste, views: paste.views + delta }
    },
    getTotalBytes(): number {
      return totalBytesStmt.get()?.total ?? 0
    },
    purgeExpired,
    flushViews,
    close() {
      if (closed) return
      roomHub.closeAll()
      if (flushTimer) clearInterval(flushTimer)
      if (gcTimer) clearInterval(gcTimer)
      try {
        flushViews()
      } catch {
        // Ignore lock failure during shutdown
      }
      closed = true
      sqlite.close()
    },
  }
}

export type PasteRowDebug = PasteRow
