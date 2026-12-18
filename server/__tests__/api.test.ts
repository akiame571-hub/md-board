import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import request from 'supertest'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp } from '../app.js'
import { escapeHtml, extractSummary, extractTitle, injectMetaIntoHtml } from '../utils.js'

const shell = readFileSync(new URL('../../index.html', import.meta.url), 'utf8')
const ogCard = readFileSync(new URL('../../public/og-card.png', import.meta.url))
const maxBytes = 500 * 1024

describe('MD-Board HTTP server', () => {
  let root: string
  let dbPath: string
  let app: ReturnType<typeof createApp>['app']
  let db: ReturnType<typeof createApp>['db']

  beforeEach(() => {
    vi.stubEnv('PUBLIC_BASE_URL', undefined)
    root = mkdtempSync(join(tmpdir(), 'md-board-'))
    dbPath = join(root, 'nested', 'data', 'test.db')
    const distDir = join(root, 'dist')
    mkdirSync(distDir)
    writeFileSync(join(distDir, 'index.html'), shell)
    writeFileSync(join(distDir, 'og-card.png'), ogCard)
    writeFileSync(join(distDir, 'app.css'), 'body { color: white }')
    const server = createApp({ dbPath, distDir })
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

  it('reports health and initializes the nested SQLite database in WAL mode', async () => {
    await request(app).get('/api/health').expect(200, { status: 'ok' })
    const reader = new Database(dbPath, { readonly: true })
    try {
      expect(reader.pragma('journal_mode', { simple: true })).toBe('wal')
    } finally {
      reader.close()
    }
  })

  it('returns the normalized metadata, URL-safe ID and ISO timestamp and persists the paste', async () => {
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

  it('limits a trimmed model tag to 50 Unicode code points', async () => {
    const result = await create('hello', { model_tag: '  ' + '📚'.repeat(51) + '  ' })
    expect(result.model_tag).toBe('📚'.repeat(50))
  })

  it('reopens the same data and serves the API without a client build', async () => {
    const { id, url } = await create('Saved across restarts')
    db.close()
    const restarted = createApp({ dbPath, distDir: join(root, 'unbuilt') })
    db = restarted.db
    const response = await request(restarted.app).get(`/api/pastes/${id}`).expect(200)
    expect(response.body).toMatchObject({ content: 'Saved across restarts', views: 1 })
    await request(restarted.app).get(url).expect(404)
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

  it('returns the full paste with the incremented view count on each API read', async () => {
    const content = '# Test\n\n正文'
    const { url, ...metadata } = await create(content)
    const path = `/api/pastes/${metadata.id}`
    await request(app).get(path).expect(200, { ...metadata, content, views: 1 })
    await request(app).get(path).expect(200, { ...metadata, content, views: 2 })
  })

  it('counts simultaneous reads exactly once each', async () => {
    const { id } = await create('concurrent reads')
    const reads = await Promise.all(Array.from({ length: 8 }, () =>
      request(app).get(`/api/pastes/${id}`).expect(200),
    ))
    expect(reads.map(({ body }) => body.views).sort()).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
    expect(db.getPasteById(id)?.views).toBe(8)
  })

  it('returns the contract JSON error for missing pastes', async () => {
    await request(app).get('/api/pastes/unknown').expect(404, { error: '未找到该分享内容' })
  })

  it('serves exact UTF-8 Markdown including whitespace and LaTeX without counting a view', async () => {
    const content = '  # 标题\r\n\\( a + b \\)\n\\[ E=mc^2 \\]\n\n  '
    const { id } = await create(content)
    await request(app).get(`/raw/${id}`)
      .expect('Content-Type', 'text/markdown; charset=utf-8')
      .expect('X-Content-Type-Options', 'nosniff')
      .expect(200, content)
    expect(db.getPasteById(id)?.views).toBe(0)
  })

  it('returns a plain-text 404 for a missing raw paste', async () => {
    await request(app).get('/raw/unknown')
      .expect('Content-Type', 'text/plain; charset=utf-8')
      .expect(404, '未找到该分享内容')
  })

  it('escapes metadata, preserves dollar signs and truncates the preview without counting a view', async () => {
    const title = `$$E=mc^2$$ $100 $& $1 <script>"'&</script>`
    const escapedTitle = '$$E=mc^2$$ $100 $&amp; $1 &lt;script&gt;&quot;&#39;&amp;&lt;/script&gt;'
    const prefix = `$100 $& $1 <script>"'&</script> `
    const summary = '$100 $&amp; $1 &lt;script&gt;&quot;&#39;&amp;&lt;/script&gt; '
      + '📚'.repeat(80 - prefix.length) + '...'
    const { id, url } = await create(`# **${prefix}**${'📚'.repeat(100)}`, { title })
    const { text, headers } = await request(app).get(url)
      .set('Host', 'md.example.com')
      .set('X-Forwarded-Proto', 'https')
      .expect(200)
      .expect('Content-Type', 'text/html; charset=utf-8')
    expect(headers).not.toHaveProperty('x-powered-by')
    expect(text).toContain(`<title>${escapedTitle} - Markdown 小黑板</title>`)
    expect(text).toContain(`<meta property="og:title" content="${escapedTitle}" />`)
    expect(text).toContain(`<meta property="og:description" content="${summary}" />`)
    expect(text).toContain(`<meta property="og:url" content="https://md.example.com/s/${id}" />`)
    expect(text).toContain('<meta property="og:image" content="https://md.example.com/og-card.png" />')
    expect(text).toContain(`<meta itemprop="name" content="${escapedTitle}" />`)
    expect(text).toContain(`<meta itemprop="description" content="${summary}" />`)
    expect(text).toContain('<meta itemprop="image" content="https://md.example.com/og-card.png" />')
    expect(text).toContain(`<meta name="description" content="${summary}" />`)
    expect(text).toContain('<meta property="og:type" content="article" />')
    expect(text).not.toContain('<script>')
    expect(db.getPasteById(id)?.views).toBe(0)
    await request(app).get(`/api/pastes/${id}`).expect(200).expect(({ body }) => {
      expect(body.views).toBe(1)
    })
  })

  it('uses the first forwarded scheme and host and re-encodes the share ID', async () => {
    const { text } = await request(app).get('/s/a%2Fb%20c')
      .set('Host', 'internal:3000')
      .set('X-Forwarded-Proto', 'https, http')
      .set('X-Forwarded-Host', 'md.example:8443, internal:3000')
      .expect(404)
    expect(text).toContain('<meta property="og:url" content="https://md.example:8443/s/a%2Fb%20c" />')
    expect(text).toContain('<meta itemprop="image" content="https://md.example:8443/og-card.png" />')
  })

  it('prefers the configured public origin over proxy headers', async () => {
    vi.stubEnv('PUBLIC_BASE_URL', 'https://public.example/')
    const { url } = await create('Public')
    const { text } = await request(app).get(url)
      .set('X-Forwarded-Host', 'proxy.example')
      .set('X-Forwarded-Proto', 'http')
      .expect(200)
    expect(text).toContain(`<meta property="og:url" content="https://public.example${url}" />`)
    expect(text).toContain('<meta property="og:image" content="https://public.example/og-card.png" />')
  })

  it('ignores invalid schemes and malformed forwarded hosts', async () => {
    vi.stubEnv('PUBLIC_BASE_URL', 'file:///private')
    const { url } = await create('Fallback')
    const { text } = await request(app).get(url)
      .set('Host', 'md.example:3000')
      .set('X-Forwarded-Proto', 'javascript')
      .set('X-Forwarded-Host', 'bad host<script>')
      .expect(200)
    expect(text).toContain(`<meta property="og:url" content="http://md.example:3000${url}" />`)
    expect(text).not.toContain('bad host')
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
    await request(app).get('/').expect(200, shell)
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
