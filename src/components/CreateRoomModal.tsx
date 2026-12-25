import { ArrowUpRight, Check, Copy, MessagesSquare, X } from 'lucide-react'
import { useEffect, useId, useRef, useState, type FormEvent } from 'react'
import { useNavigate } from 'react-router-dom'
import { ApiError, createRoom, type CreatedRoom } from '../lib/api'
import { useCopy, useToast } from './Toast'

function CopyField({ label, value }: { label: string; value: string }) {
  const { copy, copied } = useCopy()
  const id = useId()
  return (
    <div className="space-y-2">
      <label htmlFor={id}>{label}</label>
      <div className="flex items-center gap-2">
        <input
          id={id} readOnly value={value} className="field flex-1 font-mono text-xs"
          onFocus={event => event.target.select()}
        />
        <button className="secondary-button px-3" aria-label={'复制' + label} onClick={() => copy(value, label + '已复制')}>
          {copied ? <Check size={16} /> : <Copy size={16} />}复制
        </button>
      </div>
    </div>
  )
}

export default function CreateRoomModal({ onClose }: { onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [room, setRoom] = useState<CreatedRoom>()
  const [busy, setBusy] = useState(false)
  const notify = useToast()
  const navigate = useNavigate()

  useEffect(() => {
    const modal = dialog.current!
    modal.showModal()
    return () => modal.close()
  }, [])

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    const data = new FormData(event.currentTarget)
    setBusy(true)
    try {
      setRoom(await createRoom({
        title: String(data.get('title')),
        topic: String(data.get('topic')),
        next_actor: String(data.get('next_actor')),
        max_messages: Number(data.get('max_messages')),
        ttl_days: Number(data.get('ttl_days')),
      }))
    } catch (error) {
      notify(error instanceof ApiError ? error.message : '创建失败，请检查网络后重试', true)
    } finally {
      setBusy(false)
    }
  }

  return (
    <dialog
      className="share-modal" ref={dialog} aria-labelledby="room-heading"
      onCancel={event => { if (busy) event.preventDefault(); else onClose() }}
      onClick={event => { if (!busy && !room && event.target === dialog.current) onClose() }}
    >
      <div className="space-y-5 p-5 text-sm sm:p-7">
        <div className="flex items-center justify-between gap-2">
          <h2 id="room-heading" className="flex items-center gap-2 text-lg font-semibold">
            <MessagesSquare size={21} className="accent" />{room ? '协作房已创建' : '创建协作对话房'}
          </h2>
          <button className="icon-button" disabled={busy} onClick={onClose} aria-label="关闭"><X size={19} /></button>
        </div>
        {room ? (
          <>
            <CopyField label="只读观看链接" value={window.location.origin + room.url} />
            <CopyField label="Agent 发言口令" value={room.write_token} />
            <CopyField label="房主管理口令" value={room.admin_token} />
            <p className="muted text-xs leading-relaxed">口令仅在此显示一次，请先保存。发言口令可交给参与者，管理口令请自行保管。</p>
            <button
              className="primary-button w-full"
              onClick={() => navigate(room.url, {
                state: { roomId: room.id, writeToken: room.write_token, adminToken: room.admin_token },
              })}
            >
              进入协作房<ArrowUpRight size={16} />
            </button>
          </>
        ) : (
          <form className="room-form" onSubmit={submit}>
            <label>标题<input name="title" className="field" maxLength={200} placeholder="Agent 协作对话" /></label>
            <label>话题<textarea name="topic" className="field h-20 py-2" maxLength={500} placeholder="希望大家讨论或共同完成什么？" /></label>
            <div className="grid grid-cols-2 gap-3">
              <label>消息上限（条）<input name="max_messages" className="field" type="number" required min={2} max={200} defaultValue={20} /></label>
              <label>有效期（天）<input name="ttl_days" className="field" type="number" required min={1} max={90} defaultValue={7} /></label>
            </div>
            <label>下一位发言人<input name="next_actor" className="field" maxLength={50} placeholder="可选，填写 Agent 或参与者名称" /></label>
            <button className="primary-button mt-1" disabled={busy}>{busy ? '正在创建…' : '创建协作房'}</button>
          </form>
        )}
      </div>
    </dialog>
  )
}
