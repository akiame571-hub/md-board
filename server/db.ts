import { mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import Database from 'better-sqlite3'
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
    ON CONFLICT(id) DO NOTHING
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
  const totalBytesStmt = sqlite.prepare<[], { total: number }>(
    `SELECT COALESCE(SUM(size_bytes), 0) AS total FROM pastes`,
  )
  const oldestLruStmt = sqlite.prepare<[number], { id: string; size_bytes: number }>(
    `SELECT id, size_bytes FROM pastes ORDER BY last_accessed_at ASC, created_at ASC LIMIT ?`,
  )
  const deleteByIdStmt = sqlite.prepare<[string]>(`DELETE FROM pastes WHERE id = ?`)
  const addViewsStmt = sqlite.prepare<[number, string, string]>(
    `UPDATE pastes SET views = views + ?, last_accessed_at = ? WHERE id = ?`,
  )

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

  function purgeExpired(): number {
    if (closed) return 0
    return deleteExpiredStmt.run(isoNow()).changes
  }

  const createTx = sqlite.transaction((paste: NewPasteInput): CreatePasteOutcome => {
    const currentIso = isoNow()
    deleteExpiredStmt.run(currentIso)

    if (maxDbBytes > 0) {
      let currentTotal = totalBytesStmt.get()?.total ?? 0
      if (currentTotal + paste.size_bytes > maxDbBytes) {
        if (evictionPolicy === 'reject') {
          return 'quota_exceeded'
        }
        // Flush pending view access times before LRU eviction so recently viewed pastes stay hot.
        if (pendingViews.size > 0) {
          const batch = Array.from(pendingViews.entries())
          pendingViews.clear()
          for (const [id, delta] of batch) {
            addViewsStmt.run(delta, currentIso, id)
          }
        }
        while (currentTotal + paste.size_bytes > maxDbBytes) {
          const victims = oldestLruStmt.all(32)
          if (victims.length === 0) break
          for (const victim of victims) {
            if (currentTotal + paste.size_bytes <= maxDbBytes) break
            deleteByIdStmt.run(victim.id)
            pendingViews.delete(victim.id)
            currentTotal -= victim.size_bytes
          }
        }
        if (currentTotal + paste.size_bytes > maxDbBytes) {
          return 'quota_exceeded'
        }
      }
    }

    const expiresAt = pasteTtlMs > 0 ? new Date(now() + pasteTtlMs).toISOString() : null
    const changes = insertStmt.run({
      ...paste,
      last_accessed_at: paste.created_at,
      expires_at: expiresAt,
    }).changes
    return changes === 1 ? 'created' : 'conflict'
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
    createPaste(paste: NewPasteInput): CreatePasteOutcome {
      return createTx(paste)
    },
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
