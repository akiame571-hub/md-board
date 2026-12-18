import {
  Bot, CalendarDays, Check, Copy, Download, ExternalLink, Eye, FileQuestion,
  GitFork, MoveLeft, RefreshCw, WifiOff,
} from 'lucide-react'
import { useEffect, useState } from 'react'
import { Link, useParams } from 'react-router-dom'
import Header from '../components/Header'
import MarkdownContent from '../components/MarkdownContent'
import { useCopy, useToast } from '../components/Toast'
import { ApiError, getPaste, type Paste } from '../lib/api'
import { downloadMarkdown } from '../lib/clipboard'
import { forkState } from '../lib/forkState'
import { formatAgentPrompt } from '../lib/formatAgentPrompt'

function Toolbar({ paste }: { paste: Paste }) {
  const original = useCopy()
  const agent = useCopy()
  const notify = useToast()

  function download() {
    try {
      downloadMarkdown(paste.title, paste.content)
      notify('已开始下载 Markdown 文件')
    } catch {
      notify('下载失败，请重试', true)
    }
  }

  return (
    <nav className="reader-toolbar pb-[env(safe-area-inset-bottom)]" aria-label="阅读操作">
      <button onClick={() => original.copy(paste.content, '原文已复制')}>
        {original.copied ? <Check /> : <Copy />}复制原文
      </button>
      <button onClick={() => agent.copy(formatAgentPrompt(paste), '已复制给 Agent 的提示词')}>
        {agent.copied ? <Check /> : <Bot />}复制给 Agent
      </button>
      <button onClick={download}><Download />下载 .md</button>
      <Link to="/" state={forkState(paste)}><GitFork />基于此新建</Link>
    </nav>
  )
}

function Article({ paste }: { paste: Paste }) {
  const created = new Date(paste.created_at).toLocaleString('zh-CN', {
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  })

  return (
    <article className="min-w-0 pb-24 pt-7 md:pb-14 md:pt-12">
      <h1 className="reader-title">{paste.title}</h1>
      <div className="article-meta">
        {paste.model_tag && <span className="model-badge">{paste.model_tag}</span>}
        <time dateTime={paste.created_at}><CalendarDays size={14} />{created}</time>
        <span><Eye size={15} />{paste.views} 次阅读</span>
        <a className="muted-link" href={'/raw/' + paste.id} target="_blank" rel="noreferrer">Raw<ExternalLink size={13} /></a>
      </div>
      <Toolbar paste={paste} />
      <MarkdownContent content={paste.content} articleTitle={paste.title} />
    </article>
  )
}

function Loading() {
  return (
    <div role="status" className="skeleton space-y-5 py-12 motion-safe:animate-pulse">
      <span className="sr-only">正在加载分享内容…</span>
      <div className="h-9 w-3/4" />
      <div className="h-4 w-1/2" />
      <div className="h-14 w-full" />
      <div className="h-4 w-full" />
      <div className="h-4 w-4/5" />
    </div>
  )
}

type ViewState = Paste | 'loading' | 'missing' | 'error'

function Viewer({ id }: { id: string }) {
  const [view, setView] = useState<ViewState>(id ? 'loading' : 'missing')
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    window.scrollTo(0, 0)
    if (!id) return
    let active = true
    getPaste(id).then(
      paste => { if (active) setView(paste) },
      error => {
        if (!active) return
        setView(error instanceof ApiError && error.status === 404 ? 'missing' : 'error')
      },
    )
    return () => { active = false }
  }, [id, attempt])

  useEffect(() => {
    if (view === 'loading') return
    const title = typeof view === 'object' ? view.title : view === 'missing' ? '内容不存在' : '加载失败'
    document.title = title + ' - Markdown 小黑板'
  }, [view])

  if (view === 'loading') return <Loading />
  if (typeof view === 'object') return <Article paste={view} />

  return (
    <div className="flex min-h-[60vh] flex-col items-center justify-center gap-5 text-center">
      {view === 'missing' ? <FileQuestion className="muted" size={40} /> : <WifiOff className="muted" size={40} />}
      <h1 className="text-xl font-semibold">{view === 'missing' ? '未找到该分享内容' : '加载失败，请检查网络后重试'}</h1>
      <div className="flex gap-3">
        <Link className="primary-button" to="/"><MoveLeft size={17} />返回小黑板</Link>
        {view === 'error' && (
          <button className="secondary-button" onClick={() => { setView('loading'); setAttempt(attempt + 1) }}>
            <RefreshCw size={16} />重试
          </button>
        )}
      </div>
    </div>
  )
}

export default function ViewerPage() {
  const { id = '' } = useParams()
  return (
    <>
      <Header />
      <main className="reader mx-auto max-w-3xl px-4 sm:px-6">
        <Viewer key={id} id={id} />
      </main>
    </>
  )
}
