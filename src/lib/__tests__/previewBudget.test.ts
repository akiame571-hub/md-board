import { describe, expect, it } from 'vitest'
import {
  analyzePreviewBudget,
  PREVIEW_DEBOUNCE_BYTES,
  PREVIEW_MANUAL_BYTES,
} from '../previewBudget'

describe('preview complexity budget', () => {
  it('stays in live mode for typical AI answers', () => {
    const budget = analyzePreviewBudget('# Hello\n\n\\(E = mc^2\\)\n```mermaid\nflowchart LR\nA-->B\n```')
    expect(budget.mode).toBe('live')
    expect(budget.mathCount).toBe(1)
    expect(budget.mermaidCount).toBe(1)
  })

  it('switches to debounced mode for medium-large docs or many formulas', () => {
    const medium = 'a'.repeat(PREVIEW_DEBOUNCE_BYTES + 10)
    expect(analyzePreviewBudget(medium).mode).toBe('debounced')

    const manyMath = '\\(x\\) '.repeat(85)
    expect(analyzePreviewBudget(manyMath).mode).toBe('debounced')

    const manyMermaid = '```mermaid\nflowchart LR\nA-->B\n```\n'.repeat(7)
    expect(analyzePreviewBudget(manyMermaid).mode).toBe('debounced')
  })

  it('switches to manual preview mode for very large or complex docs', () => {
    const huge = 'a'.repeat(PREVIEW_MANUAL_BYTES + 10)
    expect(analyzePreviewBudget(huge).mode).toBe('manual')

    const hugeMath = '\\(x\\) '.repeat(260)
    expect(analyzePreviewBudget(hugeMath).mode).toBe('manual')

    const hugeMermaid = '```mermaid\nflowchart LR\nA-->B\n```\n'.repeat(16)
    expect(analyzePreviewBudget(hugeMermaid).mode).toBe('manual')
  })
})
