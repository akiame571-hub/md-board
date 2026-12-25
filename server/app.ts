import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import express, { type ErrorRequestHandler, type Request } from 'express'
import { nanoid } from 'nanoid'
import {
  DEFAULT_GC_INTERVAL_MS,
  DEFAULT_MAX_DB_BYTES,
  DEFAULT_VIEW_FLUSH_MS,
  openDatabase,
  type EvictionPolicy,
} from './db.js'
import { createRateLimiter } from './rateLimit.js'
import { roomRoutes } from './roomRoutes.js'
import {
  clampCodePoints,
  extractSummary,
  injectMetaIntoHtml,
  MAX_CONTENT_BYTES,
  MAX_MODEL_TAG_CHARS,
  normalizeTitle,
} from './utils.js'

const tooLarge = { error: '内容大小不能超过 500KB' }
const notFound = '未找到该分享内容'
const DEFAULT_FRAME_ANCESTORS = "'self' https: http://localhost:* http://127.0.0.1:*"

export interface AppOptions {
  dbPath?: string
  distDir?: string
  publicBaseUrl?: string
  trustProxy?: boolean | number | string
  rateLimitWindowMs?: number
  rateLimitMaxPosts?: number
  maxDbBytes?: number
  pasteTtlDays?: number
  evictionPolicy?: EvictionPolicy
  cspFrameAncestors?: string
  viewFlushIntervalMs?: number
  gcIntervalMs?: number
  now?: () => number
  onError?: (error: unknown) => void
}

export function resolvePublicBaseUrl(raw?: string): string | undefined {
  const configured = raw?.trim()
  if (!configured || /[\s<>]/.test(configured)) return undefined
  const base = URL.parse(configured)
  if (base && (base.protocol === 'https:' || base.protocol === 'http:')) return base.origin
  return undefined
}

function parseTrustProxy(raw: AppOptions['trustProxy']): boolean | number | string {
  if (typeof raw === 'boolean' || typeof raw === 'number') return raw
  const value = (raw ?? process.env.TRUST_PROXY)?.trim()
  if (!value || /^(false|0|no|off)$/i.test(value)) return false
  if (/^(true|yes|on)$/i.test(value)) return true
  if (/^\d+$/.test(value)) return Number(value)
  return value
}

function parseNonNegativeInt(value: number | undefined, envKey: string, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return Math.floor(value)
  const raw = process.env[envKey]?.trim()
  if (raw !== undefined && raw !== '' && /^\d+$/.test(raw)) return Number(raw)
  return fallback
}

function parseNonNegativeNumber(value: number | undefined, envKey: string, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value
  const raw = process.env[envKey]?.trim()
  if (raw !== undefined && raw !== '') {
    const parsed = Number(raw)
    if (Number.isFinite(parsed) && parsed >= 0) return parsed
  }
  return fallback
}

function parseEvictionPolicy(value: EvictionPolicy | undefined): EvictionPolicy {
  const raw = (value ?? process.env.EVICTION_POLICY)?.trim().toLowerCase()
  return raw === 'reject' ? 'reject' : 'lru'
}

function sanitizeFrameAncestors(raw: string | undefined): string {
  const candidate = (raw ?? process.env.CSP_FRAME_ANCESTORS)?.trim()
  if (!candidate || /[\r\n;]/.test(candidate)) return DEFAULT_FRAME_ANCESTORS
  return candidate
}

function buildAppCsp(indexHtml: string | null, frameAncestors: string): string {
  const scriptMatch = indexHtml?.match(/<script\b[^>]*\bid=["']init-theme["'][^>]*>([\s\S]*?)<\/script>/i)
  const scriptSrc = scriptMatch
    ? `'self' 'sha256-${createHash('sha256').update(scriptMatch[1], 'utf8').digest('base64')}'`
    : `'self'`
  return [
    "default-src 'self'",
    `script-src ${scriptSrc}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    `frame-ancestors ${frameAncestors}`,
  ].join('; ')
}

function publicOrigin(req: Request, configuredOrigin: string | undefined, trustProxyEnabled: boolean): string {
  if (configuredOrigin) return configuredOrigin

  const rawProto = trustProxyEnabled
    ? req.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase() ?? req.protocol
    : req.protocol
  const protocol = rawProto === 'https' ? 'https' : 'http'
  const candidates = trustProxyEnabled
    ? [req.get('x-forwarded-host')?.split(',')[0]?.trim(), req.get('host')]
    : [req.get('host')]

  for (const host of candidates) {
    // Accept a host and optional port only, never credentials, paths or query strings.
    if (!host || /[\s<>"'@\\/?,#]/.test(host)) continue
    const url = URL.parse(`${protocol}://${host}`)
    if (url && (url.protocol === 'https:' || url.protocol === 'http:') && url.origin !== 'null') return url.origin
  }
  return `${protocol}://localhost`
}

export function createApp(options: AppOptions = {}) {
  const app = express()
  app.disable('x-powered-by')

  const trustProxy = parseTrustProxy(options.trustProxy)
  app.set('trust proxy', trustProxy)
  const trustProxyEnabled = trustProxy !== false

  const configuredOrigin = resolvePublicBaseUrl(options.publicBaseUrl ?? process.env.PUBLIC_BASE_URL)
  const db = openDatabase({
    dbPath: options.dbPath,
    maxDbBytes: parseNonNegativeInt(options.maxDbBytes, 'MAX_DB_BYTES', DEFAULT_MAX_DB_BYTES),
    pasteTtlDays: parseNonNegativeNumber(options.pasteTtlDays, 'PASTE_TTL_DAYS', 0),
    evictionPolicy: parseEvictionPolicy(options.evictionPolicy),
    viewFlushIntervalMs: options.viewFlushIntervalMs ?? DEFAULT_VIEW_FLUSH_MS,
    gcIntervalMs: options.gcIntervalMs ?? DEFAULT_GC_INTERVAL_MS,
    now: options.now,
  })

  const rateOptions = {
    windowMs: parseNonNegativeInt(options.rateLimitWindowMs, 'RATE_LIMIT_WINDOW_MS', 60_000),
    maxRequests: parseNonNegativeInt(options.rateLimitMaxPosts, 'RATE_LIMIT_MAX_POSTS', 20),
    now: options.now,
  }
  const postLimiter = createRateLimiter(rateOptions)

  const distDir = resolve(options.distDir ?? 'dist')
  const indexPath = join(distDir, 'index.html')
  const cachedIndexHtml = existsSync(indexPath) ? readFileSync(indexPath, 'utf8') : null
  const appCsp = buildAppCsp(cachedIndexHtml, sanitizeFrameAncestors(options.cspFrameAncestors))

  // Global security headers on every response
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin')
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()')
    next()
  })

  app.use('/api/rooms', (_req, res, next) => {
    res.set('Cache-Control', 'no-store')
    next()
  })
  app.use(express.json({ limit: '1mb' }))
  app.use('/api/rooms', roomRoutes(db, rateOptions))

  app.get('/api/health', (_req, res) => {
    res.json({ status: 'ok' })
  })

  app.post('/api/pastes', (req, res) => {
    const clientIp = req.ip || req.socket.remoteAddress || 'unknown'
    const limit = postLimiter.check(clientIp)
    if (!limit.allowed) {
      res.set('Retry-After', String(limit.retryAfterSeconds))
      res.status(429).json({ error: '发布过于频繁，请稍后再试' })
      return
    }

    const { content, title, model_tag } = req.body ?? {}
    if (typeof content !== 'string' || !content.trim()) {
      res.status(400).json({ error: '内容不能为空' })
      return
    }
    const sizeBytes = Buffer.byteLength(content, 'utf8')
    if (sizeBytes > MAX_CONTENT_BYTES) {
      res.status(413).json(tooLarge)
      return
    }

    const tag = typeof model_tag === 'string' ? model_tag.trim() : ''
    const nowMs = options.now ? options.now() : Date.now()
    const metadata = {
      title: normalizeTitle(title, content),
      model_tag: clampCodePoints(tag, MAX_MODEL_TAG_CHARS),
      created_at: new Date(nowMs).toISOString(),
    }
    const summary = extractSummary(content)

    for (let attempt = 0; attempt < 10; attempt++) {
      const id = nanoid(8)
      const outcome = db.createPaste({
        id,
        content,
        summary,
        size_bytes: sizeBytes,
        ...metadata,
      })
      if (outcome === 'created') {
        res.status(201).json({ id, url: `/s/${id}`, ...metadata })
        return
      }
      if (outcome === 'quota_exceeded') {
        res.status(507).json({ error: '存储空间已满，请稍后再试' })
        return
      }
    }
    res.status(500).json({ error: '生成短链接失败，请重试' })
  })

  // Explicit read-only HEAD routes so probes never increment views or acquire write locks
  app.head('/api/pastes/:id', (req, res) => {
    res.status(db.pasteExists(req.params.id) ? 200 : 404).end()
  })

  app.get('/api/pastes/:id', (req, res) => {
    const paste = db.getPasteAndRecordView(req.params.id)
    if (!paste) {
      res.status(404).json({ error: notFound })
      return
    }
    res.json(paste)
  })

  app.head('/raw/:id', (req, res) => {
    res
      .set('Content-Security-Policy', "default-src 'none'; sandbox")
      .type('text/markdown')
      .status(db.pasteExists(req.params.id) ? 200 : 404)
      .end()
  })

  app.get('/raw/:id', (req, res) => {
    const paste = db.getPasteById(req.params.id)
    if (!paste) {
      res.status(404).type('text/plain').send(notFound)
      return
    }
    res
      .set('Content-Security-Policy', "default-src 'none'; sandbox")
      .type('text/markdown')
      .send(paste.content)
  })

  if (cachedIndexHtml !== null) {
    app.head('/r/:id', (req, res) => {
      res.set('Content-Security-Policy', appCsp).type('html').status(db.roomExists(req.params.id) ? 200 : 404).end()
    })
    app.get('/r/:id', (req, res) => {
      const room = db.getRoomById(req.params.id)
      const origin = publicOrigin(req, configuredOrigin, trustProxyEnabled)
      const meta = {
        title: room?.title ?? '协作房不存在',
        description: room ? room.topic || 'AI Agent 多轮协作对话房' : '协作房不存在或已过期',
        url: `${origin}/r/${encodeURIComponent(req.params.id)}`,
        image: `${origin}/og-card.png`,
      }
      res.set('Content-Security-Policy', appCsp).status(room ? 200 : 404).type('html')
        .send(injectMetaIntoHtml(cachedIndexHtml, meta))
    })

    app.head('/s/:id', (req, res) => {
      res
        .set('Content-Security-Policy', appCsp)
        .type('html')
        .status(db.pasteExists(req.params.id) ? 200 : 404)
        .end()
    })

    app.get('/s/:id', (req, res) => {
      const paste = db.getPasteMetaById(req.params.id)
      const origin = publicOrigin(req, configuredOrigin, trustProxyEnabled)
      const meta = {
        title: paste?.title ?? '内容不存在',
        description: paste ? paste.summary : notFound,
        url: `${origin}/s/${encodeURIComponent(req.params.id)}`,
        image: `${origin}/og-card.png`,
      }
      res
        .set('Content-Security-Policy', appCsp)
        .status(paste ? 200 : 404)
        .type('html')
        .send(injectMetaIntoHtml(cachedIndexHtml, meta))
    })

    // Reserve both namespaces even when an API or raw path is unrecognized.
    app.use('/api', (_req, res) => {
      res.status(404).json({ error: '接口不存在' })
    })
    app.use('/raw', (_req, res) => {
      res.status(404).type('text/plain').send(notFound)
    })
    app.use(express.static(distDir, { index: false }))
    app.get('/{*path}', (_req, res) => {
      res.set('Content-Security-Policy', appCsp).type('html').send(cachedIndexHtml)
    })
  } else {
    app.use('/api', (_req, res) => {
      res.status(404).json({ error: '接口不存在' })
    })
  }

  // Unified terminal error handler: always return structured JSON (never leak stack traces)
  const terminalErrorHandler: ErrorRequestHandler = (error, req, res, next) => {
    if (res.headersSent) {
      next(error)
      return
    }
    const err = error as { type?: string; status?: number; statusCode?: number } | null
    if (err?.type === 'entity.too.large') {
      res.status(413).json(req.path.startsWith('/api/rooms') ? { error: '请求体过大' } : tooLarge)
      return
    }
    if (err?.type === 'entity.parse.failed') {
      res.status(400).json({ error: 'JSON 格式不正确' })
      return
    }
    const status = typeof err?.status === 'number' ? err.status : typeof err?.statusCode === 'number' ? err.statusCode : 500
    if (status >= 500) {
      if (options.onError) options.onError(error)
      else console.error(error)
    }
    if (req.path.startsWith('/raw/')) {
      res.status(status >= 400 && status < 600 ? status : 500).type('text/plain').send('服务器内部错误，请稍后重试')
      return
    }
    res.status(status >= 400 && status < 600 ? status : 500).json({ error: '服务器内部错误，请稍后重试' })
  }
  app.use(terminalErrorHandler)

  return { app, db, postLimiter, roomHub: db.roomHub }
}
