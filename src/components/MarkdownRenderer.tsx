import type { ElementContent } from 'hast'
import type { Root } from 'mdast'
import { memo, useMemo } from 'react'
import Markdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import { visit } from 'unist-util-visit'
import { preprocessAiMarkdown } from '../lib/markdownPreprocess'
import { createMermaidBudget } from '../lib/previewBudget'
import { CodeBlock } from './CodeBlock'
import MermaidBlock from './MermaidBlock'

// Load the two large render plugins in parallel when the first document opens.
const [{ default: rehypeKatex }, { default: rehypeHighlight }] = await Promise.all([
  import('rehype-katex'),
  import('rehype-highlight'),
])

export interface MarkdownProps {
  content: string
  articleTitle?: string
  mermaidBudget?: ReturnType<typeof createMermaidBudget>
  sequence?: number
}

function prepareDocument({ articleTitle }: { articleTitle?: string }) {
  return (tree: Root) => {
    const first = tree.children[0]
    if (articleTitle && first?.type === 'heading' && first.children.length === 1) {
      const heading = first.children[0]
      if (heading.type === 'text' && heading.value === articleTitle) tree.children.shift()
    }

    // Only remark-math nodes should render as equations. A "math" fence is still copyable code.
    visit(tree, 'code', node => {
      if (node.lang === 'math') {
        node.data = { hProperties: { className: ['lang-math'] } }
      }
    })
  }
}

function codeText(node: ElementContent): string {
  if (node.type === 'text') return node.value
  return node.type === 'element' ? node.children.map(codeText).join('') : ''
}

function createComponents(mermaidBudget = createMermaidBudget(), sequence = 0): Components {
  return {
    pre({ node, children }) {
      const element = node?.children[0]
      if (element?.type !== 'element' || element.tagName !== 'code') {
        return <pre className="overflow-x-auto">{children}</pre>
      }

      const classes = element.properties.className
      const languageClass = Array.isArray(classes)
        ? classes.find(name => /^lang(?:uage)?-/.test(String(name)))
        : undefined
      const language = languageClass ? String(languageClass).replace(/^lang(?:uage)?-/, '') : 'text'
      // mdast adds one newline when converting a code node to <pre><code>.
      const code = codeText(element).replace(/\n$/, '')
      if (language.toLowerCase() === 'mermaid') {
        const offset = node?.position?.start.offset
        const defer = offset === undefined || !mermaidBudget(sequence, offset)
        return <MermaidBlock code={code} defer={defer} />
      }

      return (
        <CodeBlock language={language} code={code}>
          <pre className="overflow-x-auto">{children}</pre>
        </CodeBlock>
      )
    },
    table({ node, ...props }) {
      return (
        <div className="table-wrap my-5 w-full overflow-x-auto rounded-lg border">
          <table {...props} />
        </div>
      )
    },
    a({ node, href, ...props }) {
      return <a href={href} target={href?.startsWith('#') ? undefined : '_blank'} rel="noreferrer" {...props} />
    },
  }
}

const highlightOptions = { ignoreMissing: true, plainText: ['mermaid'] }

export const MarkdownRenderer = memo(function MarkdownRenderer({ content, articleTitle, mermaidBudget, sequence }: MarkdownProps) {
  const prepared = useMemo(() => preprocessAiMarkdown(content), [content])
  const components = createComponents(mermaidBudget, sequence)
  return (
    <div className="markdown-body prose min-w-0 max-w-full break-words">
      <Markdown
        remarkPlugins={[remarkGfm, remarkMath, [prepareDocument, { articleTitle }]]}
        rehypePlugins={[rehypeKatex, [rehypeHighlight, highlightOptions]]}
        components={components}
      >
        {prepared}
      </Markdown>
    </div>
  )
})

export default MarkdownRenderer
