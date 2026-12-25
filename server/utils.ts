export const MAX_CONTENT_BYTES = 500 * 1024
export const MAX_TITLE_CHARS = 200
export const MAX_MODEL_TAG_CHARS = 50

export function clampCodePoints(str: string, maxChars: number): string {
  return Array.from(str).slice(0, maxChars).join('').trimEnd()
}

export function normalizeTitle(rawTitle: unknown, content: string): string {
  const candidate = (typeof rawTitle === 'string' && rawTitle.trim()) || extractTitle(content)
  return clampCodePoints(candidate, MAX_TITLE_CHARS) || '无标题笔记'
}

// Keep the text inside fences for summaries, but never treat it as a heading.
function* markdownLines(content: string) {
  let fence = ''
  for (const raw of content.split(/\r\n?|\n/)) {
    const line = raw.trim()
    if (!line) continue

    const marker = line.match(/^(`{3,}|~{3,})/)?.[0]
    if (marker && !fence) {
      fence = marker
      continue
    }
    if (fence && marker?.startsWith(fence) && marker === line) {
      fence = ''
      continue
    }
    yield { line, inFence: Boolean(fence) }
  }
}

function stripInline(text: string) {
  return text
    .replace(/!?\[([^\[\]]*)\]\((?:[^()]|\([^()]*\))*\)/g, '$1')
    .replace(/[*_`]|~~/g, '')
    .trim()
}

function headingText(line: string) {
  return line.match(/^#{1,6}\s+(.+)$/)?.[1].replace(/\s#+$/, '')
}

function plainText(content: string) {
  const lines: string[] = []
  for (const { line } of markdownLines(content)) {
    const unquoted = line.replace(/^(?:>\s*)+/, '')
    const text = (headingText(unquoted) ?? unquoted)
      .replace(/^#{1,6}$/, '')
      .replace(/^(?:[-+*]|\d+[.)])\s+/, '')
      .replace(/^-{3,}$/, '')
      .replace(/\\[\[\]()]|\$\$/g, '')
    lines.push(stripInline(text))
  }
  return lines.join(' ').replace(/\s+/g, ' ').trim()
}

export function extractTitle(content: string): string {
  for (const { line, inFence } of markdownLines(content)) {
    if (inFence) continue
    const heading = headingText(line)
    if (heading) {
      const title = stripInline(heading)
      if (title) return title
    }
  }
  return Array.from(plainText(content)).slice(0, 20).join('').trim() || '无标题笔记'
}

export function extractSummary(content: string, maxChars = 80): string {
  const chars = Array.from(plainText(content))
  return chars.length > maxChars ? chars.slice(0, maxChars).join('') + '...' : chars.join('')
}

export function escapeHtml(str: string): string {
  return str
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

interface ShareMeta {
  title: string
  description: string
  url?: string
  image?: string
}

export function injectMetaIntoHtml(html: string, meta: ShareMeta): string {
  const values: Record<string, string | undefined> = {
    'name:description': meta.description,
    'property:og:title': meta.title,
    'property:og:description': meta.description,
    'property:og:url': meta.url,
    'property:og:image': meta.image,
    'itemprop:name': meta.title,
    'itemprop:description': meta.description,
    'itemprop:image': meta.image,
  }

  return html
    .replace(/<title>[\s\S]*?<\/title>/i, () => `<title>${escapeHtml(meta.title)} - Markdown 小黑板</title>`)
    .replace(
      /<meta\s+(name|property|itemprop)=["']([^"']+)["'][^>]*>/gi,
      (tag, attribute: string, key: string) => {
        const value = values[`${attribute}:${key}`.toLowerCase()]
        if (value === undefined) return tag
        return `<meta ${attribute}="${key}" content="${escapeHtml(value)}" />`
      },
    )
}
