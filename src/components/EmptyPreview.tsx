import { CodeXml, Hash, Sparkle } from 'lucide-react'

export default function EmptyPreview() {
  return (
    <div className="empty-preview">
      <div className="easel" aria-hidden="true">
        <Sparkle className="star-left" size={18} />
        <Sparkle className="star-right" size={12} />
        <div className="easel-face">
          <Hash size={20} strokeWidth={2.5} />
          <CodeXml className="easel-code" size={24} />
          <span className="chalk-line" />
          <span className="chalk-stick" />
        </div>
        <span className="easel-tray" />
      </div>
      <p className="text-[15px] font-medium">预览内容将在这里显示</p>
      <p className="muted mt-2 text-[13px]">支持 GFM、LaTeX 公式和 Mermaid 图表</p>
    </div>
  )
}
