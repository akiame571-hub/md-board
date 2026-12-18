import { Check, Copy } from 'lucide-react'
import type { ReactNode } from 'react'
import { useCopy } from './Toast'

interface CodeBlockProps {
  language: string
  code: string
  tools?: ReactNode
  children: ReactNode
}

export function CodeBlock({ language, code, tools, children }: CodeBlockProps) {
  const { copy, copied } = useCopy()
  return (
    <div className="code-block not-prose my-5 min-w-0 max-w-full overflow-hidden rounded-lg border">
      <div className="code-header flex items-center gap-3">
        <span className="mr-auto truncate font-mono" title={language}>{language}</span>
        {tools}
        <button className="code-action" onClick={() => copy(code, '代码已复制')}>
          {copied ? <Check size={14} /> : <Copy size={14} />}
          {copied ? '已复制' : '复制代码'}
        </button>
      </div>
      {children}
    </div>
  )
}
