import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import request from 'supertest'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, resolvePublicBaseUrl } from '../app.js'
import { escapeHtml, extractSummary, extractTitle, injectMetaIntoHtml, MAX_TITLE_CHARS } from '../utils.js'

const shell = readFileSync(new URL('../../index.html', import.meta.url), 'utf8')
const ogCard = readFileSync(new URL('../../public/og-card.png', import.meta.url))
const maxBytes = 500 * 1024

describe('MD-Board HTTP server', () => {
  let root: string
  let dbPath: string
  let distDir: string
  let app: ReturnType<typeof createApp>['app']
  let db: ReturnType<typeof createApp>['db']

  beforeEach(() => {
    vi.stubEnv('PUBLIC_BASE_URL', undefined)
    vi.stubEnv('TRUST_PROXY', undefined)
    vi.stubEnv('RATE_LIMIT_MAX_POSTS', undefined)
    vi.stubEnv('MAX_DB_BYTES', undefined)
    vi.stubEnv('PASTE_TTL_DAYS', undefined)
    vi.stubEnv('EVICTION_POLICY', undefined)
    vi.stubEnv('CSP_FRAME_ANCESTORS', undefined)
    root = mkdtempSync(join(tmpdir(), 'md-board-'))
    dbPath = join(root, 'nested', 'data', 'test.db')
    distDir = join(root, 'dist')
    mkdirSync(distDir)
    writeFileSync(join(distDir, 'index.html'), shell)
    writeFileSync(join(distDir, 'og-card.png'), ogCard)
    writeFileSync(join(distDir, 'app.css'), 'body { color: white }')
    const server = createApp({ dbPath, distDir, rateLimitMaxPosts: 0 })
    app = server.app
    db = server.db
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
    db.close()
    rmSync(root, { recursive: true, force: true })
  })

  async function create(content: string, fields: { title?: string; model_tag?: string } = {}) {
    const response = await request(app).post('/api/pastes').send({ content, ...fields }).expect(201)
    return response.body
  }

  it('reports health, global security headers, and initializes SQLite in WAL mode', async () => {
    await request(app)
      .get('/api/health')
      .expect(200, { status: 'ok' })
      .expect('X-Content-Type-Options', 'nosniff')
      .expect('Referrer-Policy', 'strict-origin-when-cross-origin')
      .expect('Permissions-Policy', /camera=\(\)/)
    const reader = new Database(dbPath, { readonly: true })
    try {
      expect(reader.pragma('journal_mode', { simple: true })).toBe('wal')
    } finally {
      reader.close()
    }
  })

  it('returns normalized metadata, URL-safe ID and ISO timestamp and persists the paste', async () => {
    const content = '  # Original\r\n\r\nMarkdown  \n'
    const result = await create(content, { title: '  My Title  ', model_tag: '  模型 v1  ' })
    expect(result).toEqual({
      id: expect.stringMatching(/^[\w-]{8}$/),
      url: `/s/${result.id}`,
      title: 'My Title',
      model_tag: '模型 v1',
      created_at: new Date(result.created_at).toISOString(),
    })
    const { url, ...metadata } = result
    expect(db.getPasteById(result.id)).toEqual({ ...metadata, content, views: 0 })
  })

  it('limits model tag to 50 and title to 200 Unicode code points', async () => {
    const result = await create('hello', {
      title: '  ' + '标'.repeat(MAX_TITLE_CHARS + 25) + '  ',
      model_tag: '  ' + '📚'.repeat(51) + '  ',
    })
    expect(Array.from(result.title)).toHaveLength(MAX_TITLE_CHARS)
    expect(result.title).toBe('标'.repeat(MAX_TITLE_CHARS))
    expect(result.model_tag).toBe('📚'.repeat(50))

    const derived = await create('# ' + '文'.repeat(MAX_TITLE_CHARS + 30))
    expect(Array.from(derived.title)).toHaveLength(MAX_TITLE_CHARS)
  })

  it('reopens the same data, flushes buffered views on close, and serves API without client build', async () => {
    const { id, url } = await create('Saved across restarts')
    await request(app).get(`/api/pastes/${id}`).expect(200).expect(({ body }) => {
      expect(body.views).toBe(1)
    })
    db.close()
    const restarted = createApp({ dbPath, distDir: join(root, 'unbuilt') })
    db = restarted.db
    const response = await request(restarted.app).get(`/api/pastes/${id}`).expect(200)
    expect(response.body).toMatchObject({ content: 'Saved across restarts', views: 2 })
    await request(restarted.app).get(url).expect(404)
  })

  it('seamlessly migrates a legacy v1.0.0 SQLite database and backfills summary & size_bytes', async () => {
    db.close()
    const legacyPath = join(root, 'legacy.db')
    const legacy = new Database(legacyPath)
    legacy.exec(`
      CREATE TABLE pastes (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        model_tag TEXT NOT NULL DEFAULT '',
        content TEXT NOT NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        views INTEGER NOT NULL DEFAULT 0
      );
      INSERT INTO pastes (id, title, model_tag, content, created_at, views)
      VALUES ('legacy01', '旧版笔记', 'GPT', '# 旧版笔记\n\n这是迁移前保留的正文。', '2026-12-18T00:00:00.000Z', 4);
    `)
    legacy.close()

    const migrated = createApp({ dbPath: legacyPath, distDir, publicBaseUrl: 'https://md.example.com' })
    db = migrated.db
    expect(migrated.db.getTotalBytes()).toBeGreaterThan(0)
    const { text } = await request(migrated.app).get('/s/legacy01').expect(200)
    expect(text).toContain('<meta property="og:description" content="旧版笔记 这是迁移前保留的正文。" />')
  })

  it('retries a primary key collision without overwriting the existing paste', async () => {
    const insert = db.createPaste
    const spy = vi.spyOn(db, 'createPaste').mockImplementationOnce((paste) => {
      insert({ ...paste, title: 'Already taken' })
      return insert(paste)
    })
    const { id } = await create('New paste')
    expect(spy).toHaveBeenCalledTimes(2)
    const firstId = spy.mock.calls[0][0].id
    expect(id).not.toBe(firstId)
    expect(db.getPasteById(firstId)?.title).toBe('Already taken')
    expect(db.getPasteById(id)?.title).toBe('New paste')
  })

  it.each(['```', '~~~'])('skips code fenced with %s when deriving the first heading', async (fence) => {
    const content = [
      'Intro',
      fence + 'python',
      '# comment',
      fence,
      '  # **真实** *标题* `code` [link](https://example.org)',
      '## Later',
    ].join('\r\n')
    const result = await create(content, { title: '   ' })
    expect(result.title).toBe('真实 标题 code link')
    expect(result.model_tag).toBe('')
  })

  it('uses the first 20 plain-text code points when no heading exists', async () => {
    const prefix = '1234567890123456789'
    const result = await create(`\n> **${prefix}**📚more`)
    expect(result.title).toBe(prefix + '📚')
  })

  it.each([undefined, null, 123, {}, '', ' \t\r\n '])('rejects invalid content %j', async (content) => {
    await request(app).post('/api/pastes').send({ content }).expect(400, { error: '内容不能为空' })
  })

  it('accepts exactly 500 KiB and rejects one extra UTF-8 byte', async () => {
    const content = '📚'.repeat(maxBytes / 4)
    const { id } = await create(content, { title: 'Limit' })
    expect(db.getPasteById(id)?.content).toBe(content)
    await request(app).post('/api/pastes').send({ content: content + 'a' })
      .expect(413, { error: '内容大小不能超过 500KB' })
  })

  it('returns JSON for malformed JSON and bodies above the 1 MiB parser limit', async () => {
    await request(app).post('/api/pastes').type('json').send('{"content":')
      .expect('Content-Type', /application\/json/).expect(400, { error: 'JSON 格式不正确' })
    await request(app).post('/api/pastes').send({ content: 'a'.repeat(1024 * 1024) })
      .expect('Content-Type', /application\/json/).expect(413, { error: '内容大小不能超过 500KB' })
  })

  it('enforces per-IP POST rate limits with 429 and Retry-After', async () => {
    db.close()
    let clock = 1_700_000_000_000
    const limited = createApp({
      dbPath: join(root, 'rl.db'),
      distDir,
      rateLimitWindowMs: 60_000,
      rateLimitMaxPosts: 2,
      now: () => clock,
    })
    db = limited.db

    await request(limited.app).post('/api/pastes').send({ content: 'one' }).expect(201)
    await request(limited.app).post('/api/pastes').send({ content: 'two' }).expect(201)
    const blocked = await request(limited.app).post('/api/pastes').send({ content: 'three' })
      .expect(429, { error: '发布过于频繁，请稍后再试' })
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThanOrEqual(1)

    clock += 60_001
    await request(limited.app).post('/api/pastes').send({ content: 'after window' }).expect(201)
  })

  it('enforces total DB quota with LRU eviction and supports strict reject mode', async () => {
    db.close()
    let clock = 1_700_000_000_000
    const lruServer = createApp({
      dbPath: join(root, 'lru.db'),
      distDir,
      rateLimitMaxPosts: 0,
      maxDbBytes: 100,
      evictionPolicy: 'lru',
      now: () => clock,
    })
    db = lruServer.db

    const p1 = (await request(lruServer.app).post('/api/pastes').send({ content: 'a'.repeat(45) }).expect(201)).body
    clock += 1000
    const p2 = (await request(lruServer.app).post('/api/pastes').send({ content: 'b'.repeat(45) }).expect(201)).body
    // Touch p1 so p2 becomes least-recently-used
    clock += 1000
    await request(lruServer.app).get(`/api/pastes/${p1.id}`).expect(200)
    clock += 1000
    const p3 = (await request(lruServer.app).post('/api/pastes').send({ content: 'c'.repeat(45) }).expect(201)).body

    expect(lruServer.db.getPasteById(p1.id)).toBeDefined()
    expect(lruServer.db.getPasteById(p2.id)).toBeUndefined()
    expect(lruServer.db.getPasteById(p3.id)).toBeDefined()
    expect(lruServer.db.getTotalBytes()).toBeLessThanOrEqual(100)

    db.close()
    const strictServer = createApp({
      dbPath: join(root, 'strict.db'),
      distDir,
      rateLimitMaxPosts: 0,
      maxDbBytes: 50,
      evictionPolicy: 'reject',
    })
    db = strictServer.db
    await request(strictServer.app).post('/api/pastes').send({ content: 'x'.repeat(40) }).expect(201)
    await request(strictServer.app).post('/api/pastes').send({ content: 'y'.repeat(20) })
      .expect(507, { error: '存储空间已满，请稍后再试' })
  })

  it('expires pastes after configured TTL and purges them during GC', async () => {
    db.close()
    let clock = 1_700_000_000_000
    const ttlServer = createApp({
      dbPath: join(root, 'ttl.db'),
      distDir,
      rateLimitMaxPosts: 0,
      pasteTtlDays: 1,
      now: () => clock,
    })
    db = ttlServer.db

    const { id } = (await request(ttlServer.app).post('/api/pastes').send({ content: 'ephemeral' }).expect(201)).body
    await request(ttlServer.app).get(`/api/pastes/${id}`).expect(200)

    clock += 24 * 60 * 60 * 1000 + 1
    await request(ttlServer.app).get(`/api/pastes/${id}`).expect(404)
    await request(ttlServer.app).head(`/api/pastes/${id}`).expect(404)
    await request(ttlServer.app).get(`/raw/${id}`).expect(404)
    await request(ttlServer.app).get(`/s/${id}`).expect(404)
    expect(ttlServer.db.purgeExpired()).toBe(1)
  })

  it('returns the full paste with buffered view count and supports read-only HEAD probes', async () => {
    const content = '# Test\n\n正文'
    const { url, ...metadata } = await create(content)
    const path = `/api/pastes/${metadata.id}`

    await request(app).head(path).expect(200)
    await request(app).head(`/raw/${metadata.id}`).expect(200)
    await request(app).head(`/s/${metadata.id}`).expect(200)
    await request(app).head('/api/pastes/missing').expect(404)
    expect(db.getPasteById(metadata.id)?.views).toBe(0)

    await request(app).get(path).expect(200, { ...metadata, content, views: 1 })
    await request(app).get(path).expect(200, { ...metadata, content, views: 2 })
    expect(db.flushViews()).toBe(true)
    expect(db.getPasteById(metadata.id)?.views).toBe(2)
  })

  it('counts simultaneous reads exactly once each and persists them on flush', async () => {
    const { id } = await create('concurrent reads')
    const reads = await Promise.all(Array.from({ length: 8 }, () =>
      request(app).get(`/api/pastes/${id}`).expect(200),
    ))
    expect(reads.map(({ body }) => body.views).sort()).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
    expect(db.getPasteById(id)?.views).toBe(8)
    db.flushViews()
    const raw = new Database(dbPath, { readonly: true })
    try {
      const row = raw.prepare('SELECT views FROM pastes WHERE id = ?').get(id) as { views: number }
      expect(row.views).toBe(8)
    } finally {
      raw.close()
    }
  })

  it('returns the contract JSON error for missing pastes', async () => {
    await request(app).get('/api/pastes/unknown').expect(404, { error: '未找到该分享内容' })
  })

  it('serves exact UTF-8 Markdown with sandbox CSP and nosniff without counting a view', async () => {
    const content = '  # 标题\r\n\\( a + b \\)\n\\[ E=mc^2 \\]\n\n  '
    const { id } = await create(content)
    await request(app).get(`/raw/${id}`)
      .expect('Content-Type', 'text/markdown; charset=utf-8')
      .expect('X-Content-Type-Options', 'nosniff')
      .expect('Content-Security-Policy', "default-src 'none'; sandbox")
      .expect(200, content)
    expect(db.getPasteById(id)?.views).toBe(0)
  })

  it('returns a plain-text 404 for a missing raw paste', async () => {
    await request(app).get('/raw/unknown')
      .expect('Content-Type', 'text/plain; charset=utf-8')
      .expect(404, '未找到该分享内容')
  })

  it('caches index.html, serves precomputed summary, sets sidebar-compatible CSP, and ignores untrusted forwarded headers', async () => {
    const title = `$$E=mc^2$$ $100 $& $1 <script>"'&</script>`
    const escapedTitle = '$$E=mc^2$$ $100 $&amp; $1 &lt;script&gt;&quot;&#39;&amp;&lt;/script&gt;'
    const prefix = `$100 $& $1 <script>"'&</script> `
    const summary = '$100 $&amp; $1 &lt;script&gt;&quot;&#39;&amp;&lt;/script&gt; '
      + '📚'.repeat(80 - prefix.length) + '...'
    const { id, url } = await create(`# **${prefix}**${'📚'.repeat(100)}`, { title })

    // Remove index.html from disk to prove createApp serves from in-memory cache
    unlinkSync(join(distDir, 'index.html'))

    const { text, headers } = await request(app).get(url)
      .set('Host', 'md.example.com')
      .set('X-Forwarded-Proto', 'https')
      .set('X-Forwarded-Host', 'spoofed.evil.test')
      .expect(200)
      .expect('Content-Type', 'text/html; charset=utf-8')

    expect(headers).not.toHaveProperty('x-powered-by')
    // Without trustProxy or PUBLIC_BASE_URL, spoofed X-Forwarded-* MUST be ignored
    expect(text).toContain(`<meta property="og:url" content="http://md.example.com/s/${id}" />`)
    expect(text).toContain('<meta property="og:image" content="http://md.example.com/og-card.png" />')
    expect(text).not.toContain('spoofed.evil.test')

    // Verify CSP pins exact sha256 of inline theme script and allows sidebar framing
    const scriptBody = shell.match(/<script\b[^>]*\bid=["']init-theme["'][^>]*>([\s\S]*?)<\/script>/i)![1]
    const expectedHash = createHash('sha256').update(scriptBody, 'utf8').digest('base64')
    expect(headers['content-security-policy']).toContain(`script-src 'self' 'sha256-${expectedHash}'`)
    expect(headers['content-security-policy']).toContain("frame-ancestors 'self' https: http://localhost:* http://127.0.0.1:*")

    expect(text).toContain(`<title>${escapedTitle} - Markdown 小黑板</title>`)
    expect(text).toContain(`<meta property="og:title" content="${escapedTitle}" />`)
    expect(text).toContain(`<meta property="og:description" content="${summary}" />`)
    expect(text).toContain(`<meta itemprop="name" content="${escapedTitle}" />`)
    expect(text).toContain(`<meta itemprop="description" content="${summary}" />`)
    expect(text).toContain(`<meta name="description" content="${summary}" />`)
    expect(text).toContain('<meta property="og:type" content="article" />')
    expect(text).not.toContain('<script>')
    expect(db.getPasteById(id)?.views).toBe(0)
  })

  it('accepts forwarded scheme and host only when trustProxy is explicitly enabled', async () => {
    db.close()
    const proxied = createApp({ dbPath, distDir, trustProxy: 1 })
    db = proxied.db
    const { text } = await request(proxied.app).get('/s/a%2Fb%20c')
      .set('Host', 'internal:3000')
      .set('X-Forwarded-Proto', 'https, http')
      .set('X-Forwarded-Host', 'md.example:8443, internal:3000')
      .expect(404)
    expect(text).toContain('<meta property="og:url" content="https://md.example:8443/s/a%2Fb%20c" />')
    expect(text).toContain('<meta itemprop="image" content="https://md.example:8443/og-card.png" />')
  })

  it('prefers the configured PUBLIC_BASE_URL over proxy headers', async () => {
    db.close()
    const configured = createApp({ dbPath, distDir, publicBaseUrl: 'https://public.example/', trustProxy: 1 })
    db = configured.db
    const { url } = (await request(configured.app).post('/api/pastes').send({ content: 'Public' }).expect(201)).body
    const { text } = await request(configured.app).get(url)
      .set('X-Forwarded-Host', 'proxy.example')
      .set('X-Forwarded-Proto', 'http')
      .expect(200)
    expect(text).toContain(`<meta property="og:url" content="https://public.example${url}" />`)
    expect(text).toContain('<meta property="og:image" content="https://public.example/og-card.png" />')
  })

  it('ignores invalid PUBLIC_BASE_URL and malformed forwarded hosts', async () => {
    expect(resolvePublicBaseUrl('file:///private')).toBeUndefined()
    expect(resolvePublicBaseUrl('https://md.example.com/prefix')).toBe('https://md.example.com')

    db.close()
    const proxied = createApp({ dbPath, distDir, publicBaseUrl: 'file:///private', trustProxy: 1 })
    db = proxied.db
    const { url } = (await request(proxied.app).post('/api/pastes').send({ content: 'Fallback' }).expect(201)).body
    const { text } = await request(proxied.app).get(url)
      .set('Host', 'md.example:3000')
      .set('X-Forwarded-Proto', 'javascript')
      .set('X-Forwarded-Host', 'bad host<script>')
      .expect(200)
    expect(text).toContain(`<meta property="og:url" content="http://md.example:3000${url}" />`)
    expect(text).not.toContain('bad host')
  })

  it('returns structured 500 JSON from the terminal error middleware without leaking stack traces', async () => {
    db.close()
    const errors: unknown[] = []
    const faulty = createApp({ dbPath, distDir, onError: (e) => errors.push(e) })
    db = faulty.db
    vi.spyOn(faulty.db, 'getPasteAndRecordView').mockImplementationOnce(() => {
      throw new Error('secret-internal-sqlite-failure')
    })

    const res = await request(faulty.app).get('/api/pastes/boom1234')
      .expect(500)
      .expect('Content-Type', /application\/json/)
    expect(res.body).toEqual({ error: '服务器内部错误，请稍后重试' })
    expect(JSON.stringify(res.body)).not.toContain('secret-internal-sqlite-failure')
    expect(errors).toHaveLength(1)
  })

  it('serves the square share thumbnail as an unmodified PNG under 40 KB', async () => {
    const { body } = await request(app).get('/og-card.png').expect(200).expect('Content-Type', 'image/png')
    expect(body).toEqual(ogCard)
    expect(body.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a')
    expect(body.readUInt32BE(16)).toBe(512)
    expect(body.readUInt32BE(20)).toBe(512)
    expect(body.length).toBeLessThan(40 * 1024)
  })

  it('returns the app shell with a not-found title and HTTP 404 for an unknown share', async () => {
    const { text } = await request(app).get('/s/missing').expect(404)
      .expect('Content-Type', 'text/html; charset=utf-8')
    expect(text).toContain('<title>内容不存在 - Markdown 小黑板</title>')
    expect(text).toContain('<div id="root"></div>')
  })

  it('serves assets and SPA routes while reserving API and raw namespaces', async () => {
    await request(app).get('/').expect(200, shell).expect('Content-Security-Policy', /default-src 'self'/)
    await request(app).get('/app.css').expect('Content-Type', /text\/css/).expect(200, 'body { color: white }')
    await request(app).get('/nested/client/route').expect(200, shell)
    await request(app).get('/api/unknown/route').expect(404).expect('Content-Type', /application\/json/)
    await request(app).get('/raw/unknown/route').expect(404).expect('Content-Type', /text\/plain/)
  })
})

describe('Markdown and HTML utilities', () => {
  it('recognizes six-level headings and ignores shorter or mismatched closing fences', () => {
    const markdown = '````js\n```\n~~~\n# comment\n````\n####### invalid\n###### **标题** ###'
    expect(extractTitle(markdown)).toBe('标题')
  })

  it('ignores headings in an unclosed fence and supplies a fallback for empty markup', () => {
    expect(extractTitle('Intro\n~~~\n# comment')).toBe('Intro comment')
    expect(extractTitle('```md\n```\n***\n---')).toBe('无标题笔记')
  })

  it('removes Markdown formatting, code fence markers and math delimiters from summaries', () => {
    const source = [
      '# **标题** _emphasis_  `code` ###',
      '> [link](https://example.org/a(b))   ![图片](file.png)',
      '~~~ts',
      'example',
      '~~~',
      '\\[x\\] \\(y\\) $$z$$',
    ].join('\n')
    expect(extractSummary(source)).toBe('标题 emphasis code link 图片 example x y z')
  })

  it('adds an ellipsis only when the summary exceeds the requested code-point limit', () => {
    expect(extractSummary('📚文', 2)).toBe('📚文')
    expect(extractSummary('📚文a', 2)).toBe('📚文...')
    expect(extractSummary('')).toBe('')
  })

  it('escapes all five HTML characters and treats replacement tokens as literal text', () => {
    expect(escapeHtml(`&<>"'`)).toBe('&amp;&lt;&gt;&quot;&#39;')
    const text = "$$ $1 $& $' $`"
    const html = injectMetaIntoHtml(shell, { title: text, description: text })
    expect(html.split("$$ $1 $&amp; $&#39; $`")).toHaveLength(7)
    expect(html).toContain('<meta property="og:url" content="/" />')
    expect(html).toContain('<meta itemprop="image" content="/og-card.png" />')
  })

  it('escapes URLs in both social metadata formats without expanding replacement tokens', () => {
    const url = 'https://example.org/$&?v="1"'
    const html = injectMetaIntoHtml(shell, { title: 'Example', description: '', url, image: url })
    const escaped = 'https://example.org/$&amp;?v=&quot;1&quot;'
    expect(html).toContain(`<meta property="og:url" content="${escaped}" />`)
    expect(html).toContain(`<meta property="og:image" content="${escaped}" />`)
    expect(html).toContain(`<meta itemprop="image" content="${escaped}" />`)
  })
})
