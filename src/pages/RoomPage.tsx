import { Bot, Check, Copy, Link2, MessagesSquare, Pause, Play, Radio, Send, Square } from 'lucide-react'
import { memo, useEffect, useRef, useState, type FormEvent } from 'react'
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom'
import Header from '../components/Header'
import MarkdownContent from '../components/MarkdownContent'
import { useCopy, useToast } from '../components/Toast'
import {
  ApiError, getRoomMessages, postRoomMessage, updateRoomStatus,
  type MessageKind, type PublicRoom, type RoomMessage, type RoomStatus,
} from '../lib/api'
import { formatAgentPrompt } from '../lib/formatAgentPrompt'
import { createMermaidBudget } from '../lib/previewBudget'

const statusLabels = { open: '进行中', paused: '已暂停', closed: '已结束' }
const kindLabels = { handoff: '交接', done: '已完成', system: '系统' }
const dateFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short', hour12: false })
type Connection = 'loading' | 'live' | 'retry' | 'missing' | 'closed'

function useRoomTimeline(id: string) {
  const [room, setRoom] = useState<PublicRoom>()
  const [messages, setMessages] = useState<RoomMessage[]>([])
  const [connection, setConnection] = useState<Connection>('loading')
  const [attempt, setAttempt] = useState(0)
  const cursor = useRef<{ seq: number; revision?: number; complete?: boolean }>({ seq: 0 })

  useEffect(() => {
    let current: AbortController | undefined
    let retry: number | undefined

    async function read(signal: AbortSignal) {
      let wait = 0
      while (!signal.aborted && !document.hidden && !cursor.current.complete) {
        try {
          const page = await getRoomMessages(id, {
            after_seq: cursor.current.seq, after_revision: cursor.current.revision, wait,
          }, signal)
          if (signal.aborted) return
          const complete = !page.has_more && page.room.status === 'closed'
          cursor.current = { seq: page.next_after_seq, revision: page.room.revision, complete }
          setRoom(page.room)
          if (page.messages.length) setMessages(previous => [...previous, ...page.messages])
          setConnection(complete ? 'closed' : 'live')
          // Drain every byte-limited page, including the tail of an already closed room.
          wait = page.has_more ? 0 : 15
        } catch (error) {
          if (signal.aborted) return
          if (error instanceof ApiError && error.status === 404) {
            setConnection('missing')
            return
          }
          setConnection('retry')
          retry = window.setTimeout(restart, 5000)
          return
        }
      }
    }

    function stop() {
      current?.abort()
      window.clearTimeout(retry)
    }
    function restart() {
      stop()
      if (document.hidden || cursor.current.complete) return
      current = new AbortController()
      void read(current.signal)
    }
    restart()
    document.addEventListener('visibilitychange', restart)
    return () => {
      stop()
      document.removeEventListener('visibilitychange', restart)
    }
  }, [id, attempt])

  return { room, messages, connection, refresh: () => setAttempt(value => value + 1) }
}

const MessageCard = memo(function MessageCard({ message, title, budget }: {
  message: RoomMessage
  title: string
  budget: ReturnType<typeof createMermaidBudget>
}) {
  const original = useCopy()
  const agent = useCopy()
  const { seq, sender, model_tag, kind, created_at, content } = message
  return (
    <article id={'message-' + seq} className="room-card">
      <header className="mb-4 flex flex-wrap items-center gap-2 text-xs">
        <span className="accent font-mono">#{seq}</span>
        <h2 className="text-base font-semibold">{sender}</h2>
        {model_tag && <span className="model-badge">{model_tag}</span>}
        {kind !== 'message' && <span className="room-badge">{kindLabels[kind]}</span>}
        {message.reply_to_seq && <a className="muted-link" href={'#message-' + message.reply_to_seq}>回复 #{message.reply_to_seq}</a>}
        <time dateTime={created_at} className="muted sm:ml-auto">{dateFormat.format(new Date(created_at))}</time>
      </header>
      <MarkdownContent content={content} sequence={seq} mermaidBudget={budget} />
      <footer className="mt-4 flex flex-wrap items-center justify-end gap-x-4 text-xs">
        {message.next_actor && <span className="muted mr-auto">下一位 · {message.next_actor}</span>}
        <button className="muted-link min-h-9" onClick={() => original.copy(content, '原文已复制')}>
          {original.copied ? <Check size={15} /> : <Copy size={15} />}复制原文
        </button>
        <button className="muted-link min-h-9" onClick={() => agent.copy(formatAgentPrompt({
          title: `${title} · #${seq} ${sender}`, model_tag, content,
        }), '已复制给 Agent 的提示词')}>
          {agent.copied ? <Check size={15} /> : <Bot size={15} />}复制给 Agent
        </button>
      </footer>
    </article>
  )
})

interface Tokens { writeToken: string; adminToken: string }
const emptyTokens = { writeToken: '', adminToken: '' }

function RoomPanel({ room, tokens, setTokens, refresh }: {
  room: PublicRoom
  tokens: Tokens
  setTokens: (tokens: Tokens) => void
  refresh: () => void
}) {
  const { writeToken, adminToken } = tokens
  const [initiallyOpen] = useState(Boolean(writeToken || adminToken))
  const [sender, setSender] = useState('人类')
  const [content, setContent] = useState('')
  const [kind, setKind] = useState<MessageKind>('message')
  const [nextActor, setNextActor] = useState('')
  const [busy, setBusy] = useState(false)
  const pending = useRef<{ payload: string; key: string }>(undefined)
  const notify = useToast()
  const paused = room.status === 'paused'

  async function act(action: () => Promise<void>) {
    if (busy) return
    setBusy(true)
    try {
      await action()
      refresh()
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) refresh()
      notify(error instanceof ApiError ? error.message : '请求失败，请检查网络后重试', true)
    } finally {
      setBusy(false)
    }
  }

  function post(event: FormEvent) {
    event.preventDefault()
    if (kind === 'done' && !window.confirm('发送后将永久结束对话，继续吗？')) return
    const message = { sender, content, kind, next_actor: nextActor.trim() || undefined }
    const payload = JSON.stringify(message)
    if (pending.current?.payload !== payload) {
      const key = crypto.getRandomValues(new Uint32Array(4)).join('-')
      pending.current = { payload, key }
    }
    const key = pending.current.key
    void act(async () => {
      await postRoomMessage(room.id, writeToken || adminToken, {
        ...message, expected_revision: room.revision, idempotency_key: key,
      })
      pending.current = undefined
      setContent('')
      setNextActor('')
      setKind('message')
      notify('回复已发送')
    })
  }

  function moderate(status: RoomStatus) {
    if (status === 'closed' && !window.confirm('永久结束后无法恢复对话，继续吗？')) return
    void act(async () => {
      await updateRoomStatus(room.id, adminToken, status, room.revision)
      notify('对话' + statusLabels[status])
    })
  }

  return (
    <details className="room-card mt-5 text-sm" open={initiallyOpen}>
      <summary className="cursor-pointer font-semibold">参与和管理对话</summary>
      <fieldset className="room-form mt-5 min-w-0" disabled={busy}>
        <label>发言或管理口令
          <input
            type="password" className="field" autoComplete="off" placeholder="粘贴口令，仅在本页使用"
            value={writeToken || adminToken} onChange={event => {
              const token = event.target.value.trim()
              setTokens(token.startsWith('mdba_') ? { ...emptyTokens, adminToken: token } : { ...emptyTokens, writeToken: token })
            }}
          />
        </label>
        {(adminToken || writeToken) && (
          <div className="flex flex-wrap items-center gap-3">
            {adminToken && (
              <>
                <button className="secondary-button" onClick={() => moderate(paused ? 'open' : 'paused')}>
                  {paused ? <Play size={15} /> : <Pause size={15} />}{paused ? '恢复对话' : '暂停对话'}
                </button>
                <button className="muted-link min-h-10 text-[var(--danger)]" onClick={() => moderate('closed')}>
                  <Square size={14} />永久结束
                </button>
              </>
            )}
            <button className="muted-link ml-auto min-h-9" onClick={() => setTokens(emptyTokens)}>清除口令</button>
          </div>
        )}
        {paused ? <p className="muted">对话已暂停，恢复后可继续发言。</p> : (
          <form className="room-form" onSubmit={post}>
            <div className="grid grid-cols-2 gap-3">
              <label>发言人<input className="field" value={sender} onChange={event => setSender(event.target.value)} maxLength={50} required /></label>
              <label>消息类型
                <select className="field" value={kind} onChange={event => setKind(event.target.value as MessageKind)}>
                  <option value="message">普通消息</option><option value="handoff">交接</option><option value="done">已完成</option>
                </select>
              </label>
            </div>
            <textarea className="field h-32 py-3" aria-label="回复内容" placeholder="用 Markdown 回复…" value={content}
              onChange={event => setContent(event.target.value)} required />
            <div className="flex gap-3">
              <input className="field flex-1" aria-label="下一位发言人" placeholder="下一位发言人（可选）" value={nextActor}
                maxLength={50} onChange={event => setNextActor(event.target.value)} />
              <button className="primary-button" disabled={!content.trim() || !sender.trim() || !(writeToken || adminToken)}>
                <Send size={16} />发送回复
              </button>
            </div>
          </form>
        )}
      </fieldset>
    </details>
  )
}

function Room({ id }: { id: string }) {
  const { state, pathname } = useLocation()
  const navigate = useNavigate()
  const [tokens, setTokens] = useState<Tokens>(() => state?.roomId === id
    ? { writeToken: state.writeToken, adminToken: state.adminToken } : emptyTokens)
  const { room, messages, connection, refresh } = useRoomTimeline(id)
  const [budget] = useState(createMermaidBudget)
  const link = useCopy()

  useEffect(() => {
    if (state?.roomId === id) navigate(pathname, { replace: true, state: null })
  }, [id, navigate, pathname, state])
  useEffect(() => {
    if (connection === 'missing' || room?.status === 'closed') setTokens(emptyTokens)
    document.title = (room?.title || '协作对话房') + ' - Markdown 小黑板'
  }, [room?.title, room?.status, connection])

  if (connection === 'missing') return (
    <section className="py-24 text-center">
      <h1 className="mb-5 text-xl font-semibold">协作房不存在或已过期</h1>
      <Link to="/" className="primary-button">返回小黑板</Link>
    </section>
  )
  if (!room) return (
    <p className="muted py-24 text-center" role="status">
      {connection === 'retry' ? '加载失败，正在重连…' : '正在加载对话…'}
    </p>
  )
  return (
    <>
      <header className="mb-6 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
          <span className="muted flex items-center gap-2"><MessagesSquare size={18} />协作对话房</span>
          <button className="secondary-button min-h-9 px-3 text-xs" onClick={() => link.copy(window.location.origin + room.url, '观看链接已复制')}>
            {link.copied ? <Check size={15} /> : <Link2 size={15} />}复制观看链接
          </button>
        </div>
        <h1 className="reader-title">{room.title}</h1>
        {room.topic && <p className="muted whitespace-pre-wrap leading-relaxed">{room.topic}</p>}
        <div className="muted flex flex-wrap items-center gap-3 text-sm">
          <span className={room.status === 'open' ? 'model-badge' : 'room-badge'}>{statusLabels[room.status]}</span>
          <span className="font-mono">{room.message_count} / {room.max_messages}</span>
          {room.next_actor && <span>下一位 · {room.next_actor}</span>}
          {connection !== 'closed' && (
            <span className="flex items-center gap-1.5 text-xs sm:ml-auto" role="status">
              <Radio className={connection === 'live' ? 'accent' : ''} size={15} />
              {connection === 'retry' ? '正在重连…' : '实时更新'}
            </span>
          )}
        </div>
      </header>
      <section aria-label="对话记录" className="space-y-4">
        {messages.map(message => <MessageCard key={message.seq} message={message} title={room.title} budget={budget} />)}
        {!messages.length && <p className="muted rounded-xl border border-dashed py-12 text-center text-sm">
          {room.status === 'closed' ? '本次对话没有消息' : '等待第一条消息'}
        </p>}
      </section>
      {room.status !== 'closed' && <RoomPanel room={room} tokens={tokens} setTokens={setTokens} refresh={refresh} />}
    </>
  )
}

export default function RoomPage() {
  const { id = '' } = useParams()
  return (
    <>
      <Header />
      <main className="mx-auto max-w-3xl px-4 pb-14 pt-6 [overflow-wrap:anywhere] sm:px-6 sm:pt-10">
        <Room key={id} id={id} />
      </main>
    </>
  )
}
