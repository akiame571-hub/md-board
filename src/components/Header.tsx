import { ArrowDown, Moon, Sun } from 'lucide-react'
import type { ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { useTheme } from './Theme'

export default function Header({ children }: { children?: ReactNode }) {
  const { dark, toggle } = useTheme()
  const switchLabel = dark ? '切换到极简纸张' : '切换到深色黑板'

  return (
    <header className="site-header">
      <div className="page-shell flex h-16 items-center justify-between gap-2 md:h-[74px]">
        <Link to="/" className="brand" aria-label="Markdown 小黑板首页">
          <span className="brand-mark" aria-hidden="true">M<ArrowDown size={15} strokeWidth={3.4} /></span>
          <span>Markdown 小黑板</span>
          <span className="brand-en hidden lg:block">MD-Board</span>
        </Link>
        <div className="flex items-center gap-1 sm:gap-4">
          <button type="button" className="theme-toggle" onClick={toggle} title={switchLabel} aria-label={switchLabel}>
            {dark ? <Moon size={17} /> : <Sun size={17} />}
            <span className="hidden sm:inline">{dark ? '深色黑板' : '极简纸张'}</span>
          </button>
          {children}
        </div>
      </div>
    </header>
  )
}
