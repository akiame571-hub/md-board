import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import express, { type ErrorRequestHandler, type Request } from 'express'
import { nanoid } from 'nanoid'
import { openDatabase } from './db.js'
import { extractSummary, extractTitle, injectMetaIntoHtml, MAX_CONTENT_BYTES } from './utils.js'

const tooLarge = { error: '内容大小不能超过 500KB' }
const notFound = '未找到该分享内容'

function publicOrigin(req: Request): string {
  const configured = process.env.PUBLIC_BASE_URL?.trim()
  if (configured && !/[\s<>]/.test(configured)) {
    const base = URL.parse(configured)
    if (base && (base.protocol === 'https:' || base.protocol === 'http:')) return base.origin
  }

  const proto = req.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase()
  const protocol = proto === 'http' || proto === 'https' ? proto : req.protocol
  const forwardedHost = req.get('x-forwarded-host')?.split(',')[0]?.trim()
  for (const host of [forwardedHost, req.get('host')]) {
    // Accept a host and optional port only, never credentials, paths or query strings.
    if (!host || /[\s<>"'@\\/?,#]/.test(host)) continue
    const url = URL.parse(`${protocol}://${host}`)
    if (url) return url.origin
  }
  return `${protocol}://localhost`
}

const handleJsonError: ErrorRequestHandler = (error, _req, res, next) => {
  if (error.type === 'entity.too.large') {
    res.status(413).json(tooLarge)
  } else if (error.type === 'entity.parse.failed') {
    res.status(400).json({ error: 'JSON 格式不正确' })
  } else {
    next(error)
  }
}

export function createApp(options: { dbPath?: string; distDir?: string } = {}) {
  const app = express()
  app.disable('x-powered-by')
  const db = openDatabase(options.dbPath)
  const distDir = resolve(options.distDir ?? 'dist')
  const indexPath = join(distDir, 'index.html')

  app.use(express.json({ limit: '1mb' }))
  app.use(handleJsonError)

  app.get('/api/health', (_req, res) => {
    res.json({ status: 'ok' })
  })

  app.post('/api/pastes', (req, res) => {
    const { content, title, model_tag } = req.body ?? {}
    if (typeof content !== 'string' || !content.trim()) {
      res.status(400).json({ error: '内容不能为空' })
      return
    }
    if (Buffer.byteLength(content, 'utf8') > MAX_CONTENT_BYTES) {
      res.status(413).json(tooLarge)
      return
    }

    const tag = typeof model_tag === 'string' ? model_tag.trim() : ''
    const metadata = {
      title: (typeof title === 'string' && title.trim()) || extractTitle(content),
      model_tag: Array.from(tag).slice(0, 50).join('').trimEnd(),
      created_at: new Date().toISOString(),
    }
    let id: string
    do {
      id = nanoid(8)
    } while (!db.createPaste({ id, content, ...metadata }))
    res.status(201).json({ id, url: `/s/${id}`, ...metadata })
  })

  app.get('/api/pastes/:id', (req, res) => {
    const paste = db.getPasteAndIncrementViews(req.params.id)
    if (!paste) {
      res.status(404).json({ error: notFound })
      return
    }
    res.json(paste)
  })

  app.get('/raw/:id', (req, res) => {
    const paste = db.getPasteById(req.params.id)
    if (!paste) {
      res.status(404).type('text/plain').send(notFound)
      return
    }
    res.set('X-Content-Type-Options', 'nosniff').type('text/markdown').send(paste.content)
  })

  if (existsSync(indexPath)) {
    app.get('/s/:id', async (req, res) => {
      const html = await readFile(indexPath, 'utf8')
      const paste = db.getPasteById(req.params.id)
      const origin = publicOrigin(req)
      const meta = {
        title: paste?.title ?? '内容不存在',
        description: paste ? extractSummary(paste.content) : notFound,
        url: `${origin}/s/${encodeURIComponent(req.params.id)}`,
        image: `${origin}/og-card.png`,
      }
      res.status(paste ? 200 : 404).type('html').send(injectMetaIntoHtml(html, meta))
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
      res.sendFile(indexPath)
    })
  }

  return { app, db }
}
