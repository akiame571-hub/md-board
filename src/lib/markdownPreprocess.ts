import type { Nodes } from 'mdast'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import remarkParse from 'remark-parse'
import { unified } from 'unified'

// Let the same Markdown grammar as the renderer identify source ranges. This handles
// exact inline backtick runs and variable-length fences, even inside lists and quotes.
const parser = unified().use(remarkParse).use(remarkGfm).use(remarkMath)
const containerPrefix = /^(?:[ \t]*>[ \t]?)*[ \t]*(?:(?:[-+*]|\d{1,9}[.)])[ \t]+)?/

function isStandaloneDollarMath(source: string, start: number, end: number) {
  const span = source.slice(start, end)
  if (!span.startsWith('$$') || !span.endsWith('$$') || span.startsWith('$$$') || /[\r\n]/.test(span)) {
    return false
  }
  const before = source.slice(source.lastIndexOf('\n', start - 1) + 1, start)
  return before.match(containerPrefix)?.[0] === before && /^[ \t]*(?:[\r\n]|$)/.test(source.slice(end))
}

function displayMath(source: string, start: number, end: number) {
  const lineStart = source.lastIndexOf('\n', start - 1) + 1
  const before = source.slice(lineStart, start)
  const prefix = before.match(containerPrefix)![0]
  const indent = prefix.replace(/(?:[-+*]|\d{1,9}[.)])(?=[ \t])/, token => ' '.repeat(token.length))
  const lines = source.slice(start + 2, end - 2).split(/\r?\n/)
  const body = lines.map((line, index) => {
    if (index === 0) return line
    if (line.startsWith(indent)) return line.slice(indent.length)
    return line.replace(/^(?:[ \t]*>[ \t]?)+/, '')
  }).join('\n').trim().replaceAll('\n', '\n' + indent)

  const leading = before !== prefix ? '\n' + indent : start === 0 ? '\n' : ''
  const trailing = /^[ \t]*[\r\n]/.test(source.slice(end)) ? '' : '\n' + indent
  return leading + '$$\n' + indent + body + '\n' + indent + '$$' + trailing
}

/** Render-only conversion. Copy, download and publish always use the original source. */
export function preprocessAiMarkdown(raw: string): string {
  if (!raw.includes('\\(') && !raw.includes('\\[') && !raw.includes('$$')) return raw

  let result = ''
  let cursor = 0

  function convertUntil(limit: number) {
    let open: { start: number; close: string } | undefined
    const section = raw.slice(cursor, limit)
    const offset = cursor
    // Consume paired backslashes first so escaped delimiters remain literal.
    for (const match of section.matchAll(/\\\\|\\[()[\]]/g)) {
      const token = match[0]
      const start = offset + match.index
      if (token === '\\(' || token === '\\[') {
        open = { start, close: token === '\\(' ? '\\)' : '\\]' }
      } else if (open && token === open.close) {
        result += raw.slice(cursor, open.start)
        result += token === '\\]'
          ? displayMath(raw, open.start, start + 2)
          : '$' + raw.slice(open.start + 2, start).trim() + '$'
        cursor = start + 2
        open = undefined
      }
    }
    result += raw.slice(cursor, limit)
    cursor = limit
  }

  function visit(node: Nodes) {
    if (node.type === 'code' || node.type === 'inlineCode' || node.type === 'math' || node.type === 'inlineMath') {
      const start = node.position?.start.offset
      const end = node.position?.end.offset
      if (start !== undefined && end !== undefined) {
        convertUntil(start)
        // remark-math treats paired dollars on a single line as inline, even after a paragraph.
        result += node.type === 'inlineMath' && isStandaloneDollarMath(raw, start, end)
          ? displayMath(raw, start, end)
          : raw.slice(start, end)
        cursor = end
      }
    } else if ('children' in node) {
      node.children.forEach(visit)
    }
  }

  visit(parser.parse(raw))
  convertUntil(raw.length)
  return result
}
