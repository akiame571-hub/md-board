export type PreviewMode = 'live' | 'debounced' | 'manual'

export const PREVIEW_DEBOUNCE_BYTES = 60 * 1024
export const PREVIEW_MANUAL_BYTES = 180 * 1024
export const PREVIEW_DEBOUNCE_MATH = 80
export const PREVIEW_MANUAL_MATH = 250
export const PREVIEW_DEBOUNCE_MERMAID = 6
export const PREVIEW_MANUAL_MERMAID = 15
export const PREVIEW_DEBOUNCE_MS = 450
export const MAX_AUTO_MERMAID = 12

// A parsed code block keeps the same slot across StrictMode renders and poll updates.
export function createMermaidBudget() {
  const allocated = new Set<string>()
  return (sequence: number, offset: number) => {
    const key = sequence + ':' + offset
    if (allocated.has(key)) return true
    if (allocated.size >= MAX_AUTO_MERMAID) return false
    allocated.add(key)
    return true
  }
}

export interface PreviewBudget {
  mode: PreviewMode
  bytes: number
  mathCount: number
  mermaidCount: number
  reason: string
}

const mathTokenRe = /\$\$|\\\[|\\\(/g
const mermaidFenceRe = /^[ \t]*(?:`{3,}|~{3,})[ \t]*mermaid\b/gim

export function analyzePreviewBudget(content: string, precomputedBytes?: number): PreviewBudget {
  const bytes = precomputedBytes ?? new TextEncoder().encode(content).length
  if (!content) {
    return { mode: 'live', bytes: 0, mathCount: 0, mermaidCount: 0, reason: '' }
  }

  let mathCount = 0
  if (content.includes('$$') || content.includes('\\[') || content.includes('\\(')) {
    const matches = content.match(mathTokenRe)
    mathCount = matches ? matches.length : 0
  }

  let mermaidCount = 0
  if (content.toLowerCase().includes('mermaid')) {
    const matches = content.match(mermaidFenceRe)
    mermaidCount = matches ? matches.length : 0
  }

  if (bytes > PREVIEW_MANUAL_BYTES || mathCount > PREVIEW_MANUAL_MATH || mermaidCount > PREVIEW_MANUAL_MERMAID) {
    const kb = (bytes / 1024).toFixed(0)
    const reason =
      mermaidCount > PREVIEW_MANUAL_MERMAID
        ? `包含 ${mermaidCount} 个 Mermaid 图表，已切换为手动刷新预览以保持流畅`
        : mathCount > PREVIEW_MANUAL_MATH
          ? `包含大量公式（${mathCount} 处），已切换为手动刷新预览以保持流畅`
          : `文档较大（${kb} KB），已切换为手动刷新预览以保持流畅`
    return { mode: 'manual', bytes, mathCount, mermaidCount, reason }
  }

  if (bytes > PREVIEW_DEBOUNCE_BYTES || mathCount > PREVIEW_DEBOUNCE_MATH || mermaidCount > PREVIEW_DEBOUNCE_MERMAID) {
    return {
      mode: 'debounced',
      bytes,
      mathCount,
      mermaidCount,
      reason: '文档较长，实时预览已自动节流',
    }
  }

  return { mode: 'live', bytes, mathCount, mermaidCount, reason: '' }
}
