import { CodeXml, Play, Workflow } from 'lucide-react'
import { useEffect, useId, useState } from 'react'
import { CodeBlock } from './CodeBlock'
import { useTheme } from './Theme'

interface Diagram {
  url: string
  width: number
}

export default function MermaidBlock({ code, defer = false }: { code: string; defer?: boolean }) {
  const { dark } = useTheme()
  const id = useId()
  const [source, setSource] = useState(false)
  const [enabled, setEnabled] = useState(!defer)
  const [diagram, setDiagram] = useState<Diagram | null>()

  useEffect(() => {
    if (!defer) setEnabled(true)
  }, [defer])

  useEffect(() => {
    if (!enabled) return
    let active = true
    setDiagram(undefined)
    const timer = window.setTimeout(async () => {
      try {
        const { default: mermaid } = await import('mermaid')
        if (!active) return
        const { svg, width } = await mermaid.render('md-' + id.replace(/[^a-zA-Z0-9_-]/g, ''), code, {
          config: {
            startOnLoad: false,
            securityLevel: 'strict',
            suppressErrorRendering: true,
            theme: dark ? 'dark' : 'default',
          },
        })
        // An image isolates diagram markup and styles from the host page.
        if (active) setDiagram({ url: 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg), width })
      } catch {
        if (active) setDiagram(null)
      }
    }, 120)
    return () => {
      active = false
      window.clearTimeout(timer)
    }
  }, [code, dark, id, enabled])

  const toggle = (
    <button className="code-action" onClick={() => setSource(!source)}>
      {source ? <Workflow size={15} /> : <CodeXml size={15} />}
      {source ? '查看图表' : '查看源码'}
    </button>
  )

  return (
    <CodeBlock language="mermaid" code={code} tools={diagram === null ? null : toggle}>
      {diagram === null && <p className="error px-4 pt-3 text-sm" role="alert">图表解析失败，请检查 Mermaid 语法。</p>}
      {source || diagram === null ? (
        <pre className="overflow-x-auto"><code>{code}</code></pre>
      ) : !enabled ? (
        <div className="flex flex-col items-center gap-3 p-5 text-center">
          <p className="muted text-sm">文档图表较多，已按需暂停自动绘制</p>
          <button className="secondary-button" onClick={() => setEnabled(true)}>
            <Play size={14} />点击绘制图表
          </button>
        </div>
      ) : (
        <div className="overflow-x-auto p-4">
          {diagram
            ? <img className="mx-auto max-w-none md:h-auto md:max-w-full" src={diagram.url} width={diagram.width} alt="Mermaid 图表" />
            : <p className="muted text-center text-sm" role="status">正在绘制图表…</p>}
        </div>
      )}
    </CodeBlock>
  )
}
