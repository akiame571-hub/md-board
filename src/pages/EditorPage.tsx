import { Eraser, Eye, GitFork, Link2, LoaderCircle, MessagesSquare, PencilLine, RefreshCw, Sparkles, Type, X } from 'lucide-react'
import { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react'
import { useLocation } from 'react-router-dom'
import CreateRoomModal from '../components/CreateRoomModal'
import EmptyPreview from '../components/EmptyPreview'
import Header from '../components/Header'
import MarkdownContent from '../components/MarkdownContent'
import ModelPicker, { initialModel } from '../components/ModelPicker'
import ShareModal from '../components/ShareModal'
import { useToast } from '../components/Toast'
import { ApiError, createPaste, type CreatedPaste } from '../lib/api'
import { example } from '../lib/example'
import { readFork } from '../lib/forkState'
import { analyzePreviewBudget, PREVIEW_DEBOUNCE_MS } from '../lib/previewBudget'

const limit = 500 * 1024
const desktopQuery = '(min-width: 768px)'

function useIsDesktop() {
  const [isDesktop, setIsDesktop] = useState(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia(desktopQuery).matches
      : true,
  )

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const mql = window.matchMedia(desktopQuery)
    const onChange = (event: MediaQueryListEvent) => setIsDesktop(event.matches)
    setIsDesktop(mql.matches)
    mql.addEventListener('change', onChange)
    return () => mql.removeEventListener('change', onChange)
  }, [])

  return isDesktop
}

export default function EditorPage() {
  const { state } = useLocation()
  const [fork] = useState(() => readFork(state))
  const [notice, setNotice] = useState(!!fork)
  const [title, setTitle] = useState(fork?.title ?? '')
  const [model, setModel] = useState(() => initialModel(fork?.model_tag))
  const [content, setContent] = useState(fork?.content ?? '')
  const [previewing, setPreviewing] = useState(false)
  const [publishing, setPublishing] = useState(false)
  const [published, setPublished] = useState<CreatedPaste>()
  const [creatingRoom, setCreatingRoom] = useState(false)
  const [renderedContent, setRenderedContent] = useState(fork?.content ?? '')
  const editor = useRef<HTMLTextAreaElement>(null)
  const isDesktop = useIsDesktop()
  const shouldMountPreview = isDesktop || previewing
  const bytes = useMemo(() => new TextEncoder().encode(content).length, [content])
  const budget = useMemo(() => analyzePreviewBudget(content, bytes), [content, bytes])
  const deferredContent = useDeferredValue(content)
  const notify = useToast()

  useEffect(() => {
    document.title = 'Markdown 小黑板 (MD-Board)'
    window.scrollTo(0, 0)
  }, [])

  useEffect(() => {
    if (!shouldMountPreview) return
    if (budget.mode === 'live') {
      setRenderedContent(deferredContent)
      return
    }
    if (budget.mode === 'debounced') {
      const timer = window.setTimeout(() => setRenderedContent(content), PREVIEW_DEBOUNCE_MS)
      return () => window.clearTimeout(timer)
    }
    // Manual mode: clear preview immediately if editor was cleared, otherwise wait for explicit refresh.
    if (!content.trim()) setRenderedContent('')
  }, [shouldMountPreview, budget.mode, deferredContent, content])

  const previewStale = budget.mode === 'manual' && renderedContent !== content

  async function publish() {
    if (publishing) return
    if (!content.trim() || bytes > limit) {
      notify(bytes > limit ? '内容大小不能超过 500 KB' : '请先输入 Markdown 内容', true)
      setPreviewing(false)
      requestAnimationFrame(() => editor.current?.focus())
      return
    }

    setPublishing(true)
    try {
      const result = await createPaste({ title, model_tag: model.tag, content })
      setPublished(result)
    } catch (error) {
      notify(error instanceof ApiError ? error.message : '分享失败，请检查网络后重试', true)
    } finally {
      setPublishing(false)
    }
  }

  function fillExample() {
    if (content.trim() && !window.confirm('用示例替换当前的 Markdown 内容？')) return
    setContent(example)
    editor.current?.scrollTo(0, 0)
  }

  function clear() {
    setContent('')
    setRenderedContent('')
    editor.current?.focus()
  }

  return (
    <div className="editor-page">
      <Header>
        <button
          className="secondary-button room-entry" title="协作对话房" aria-label="协作对话房"
          onClick={() => setCreatingRoom(true)}
        >
          <MessagesSquare size={17} /><span className="hidden sm:inline">协作对话房</span>
        </button>
        <button className="primary-button publish" disabled={publishing} onClick={publish}>
          {publishing ? <LoaderCircle className="animate-spin" size={17} /> : <Link2 size={18} />}
          {publishing ? '正在生成…' : '生成分享链接'}
        </button>
      </Header>

      <main className="page-shell editor-main">
        {notice && (
          <div className="fork-notice">
            <GitFork size={16} />
            <span>已载入原文，编辑后可生成新链接。</span>
            <button className="icon-button ml-auto" aria-label="关闭提示" onClick={() => setNotice(false)}><X size={16} /></button>
          </div>
        )}

        <div className="metadata">
          <label className="title-field field">
            <Type size={18} className="muted shrink-0" />
            <input
              aria-label="标题"
              maxLength={200}
              placeholder="标题（留空自动提取首个 # 标题或前 20 字）"
              value={title}
              onChange={event => setTitle(event.target.value)}
            />
          </label>
          <ModelPicker model={model} onChange={setModel} />
        </div>

        <div className="mobile-tabs md:hidden" role="group" aria-label="切换编辑和预览">
          <button aria-pressed={!previewing} onClick={() => setPreviewing(false)}><PencilLine size={16} />编辑</button>
          <button aria-pressed={previewing} onClick={() => setPreviewing(true)}><Eye size={16} />预览</button>
        </div>

        <div className="workspace">
          <section className={`pane ${previewing ? 'hidden md:flex' : 'flex'}`} aria-label="Markdown 编辑区">
            <div className="pane-header">
              <h2><PencilLine size={18} />Markdown</h2>
              <div className="flex items-center gap-2 sm:gap-3">
                <button className="muted-link" onClick={fillExample}><Sparkles size={15} />填入示例</button>
                <span className="divider" />
                <button className="muted-link clear" onClick={clear} disabled={!content}><Eraser size={15} />清空</button>
              </div>
            </div>
            <textarea
              ref={editor}
              className="source-editor"
              spellCheck={false}
              aria-label="Markdown 原文"
              placeholder="在这里输入或粘贴 Markdown 内容…"
              value={content}
              onChange={event => setContent(event.target.value)}
            />
            <div className={`byte-counter ${bytes > limit ? 'error' : 'muted'}`}>
              {bytes ? (bytes / 1024).toFixed(2) : '0'} KB / 500 KB
            </div>
          </section>
          <section className={`pane ${previewing ? 'flex' : 'hidden md:flex'}`} aria-label="实时预览">
            <div className="pane-header hidden md:flex">
              <h2><Eye size={19} />实时预览</h2>
              {budget.mode === 'debounced' && <span className="muted text-xs">{budget.reason}</span>}
              {budget.mode === 'manual' && (
                <button
                  className="muted-link"
                  onClick={() => setRenderedContent(content)}
                >
                  <RefreshCw size={14} />{previewStale ? '刷新预览' : '预览已是最新'}
                </button>
              )}
            </div>
            {shouldMountPreview && (
              <div className="preview-scroll">
                {budget.mode === 'manual' && previewStale && (
                  <div className="fork-notice mb-4">
                    <span>{budget.reason}</span>
                    <button
                      className="secondary-button ml-auto min-h-[32px] px-3 text-xs"
                      onClick={() => setRenderedContent(content)}
                    >
                      <RefreshCw size={13} />刷新预览
                    </button>
                  </div>
                )}
                {renderedContent.trim() ? <MarkdownContent content={renderedContent} /> : <EmptyPreview />}
              </div>
            )}
          </section>
        </div>
      </main>

      {published && <ShareModal paste={published} onClose={() => setPublished(undefined)} />}
      {creatingRoom && <CreateRoomModal onClose={() => setCreatingRoom(false)} />}
    </div>
  )
}
