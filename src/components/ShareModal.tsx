import { ArrowUpRight, Check, CircleCheck, Copy, ExternalLink, X } from 'lucide-react'
import { useEffect, useRef } from 'react'
import { Link } from 'react-router-dom'
import type { CreatedPaste } from '../lib/api'
import { useCopy } from './Toast'

export default function ShareModal({ paste, onClose }: { paste: CreatedPaste; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const { copy, copied } = useCopy()
  const url = window.location.origin + paste.url

  useEffect(() => {
    const modal = dialog.current!
    modal.showModal()
    return () => modal.close()
  }, [])

  return (
    <dialog
      className="share-modal"
      aria-labelledby="share-heading"
      ref={dialog}
      onCancel={onClose}
      onClick={event => { if (event.target === dialog.current) onClose() }}
    >
      <div className="p-5 sm:p-7">
        <div className="flex items-center justify-between gap-2">
          <h2 id="share-heading" className="flex items-center gap-2 text-lg font-semibold">
            <CircleCheck size={22} className="accent" />分享链接已生成
          </h2>
          <button className="icon-button" onClick={onClose} aria-label="关闭"><X size={19} /></button>
        </div>
        <input
          aria-label="分享链接"
          readOnly
          value={url}
          onFocus={event => event.target.select()}
          className="field my-5 w-full font-mono text-sm"
        />
        <div className="grid gap-3 sm:grid-cols-2">
          <button className="primary-button" onClick={() => copy(url, '链接已复制')}>
            {copied ? <Check size={17} /> : <Copy size={17} />}
            {copied ? '已复制' : '一键复制链接'}
          </button>
          <Link className="secondary-button" to={paste.url}>打开阅读页<ArrowUpRight size={17} /></Link>
        </div>
        <a className="muted-link mx-auto mt-5 flex w-fit items-center gap-1 text-xs" href={'/raw/' + paste.id} target="_blank" rel="noreferrer">
          /raw/{paste.id}<ExternalLink size={13} />
        </a>
      </div>
    </dialog>
  )
}
