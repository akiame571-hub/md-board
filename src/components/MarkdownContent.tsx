import { lazy, Suspense } from 'react'
import type { MarkdownProps } from './MarkdownRenderer'

const MarkdownRenderer = lazy(() => import('./MarkdownRenderer'))

export default function MarkdownContent(props: MarkdownProps) {
  return (
    <Suspense fallback={<p role="status" className="muted py-4 text-sm">正在排版…</p>}>
      <MarkdownRenderer {...props} />
    </Suspense>
  )
}
