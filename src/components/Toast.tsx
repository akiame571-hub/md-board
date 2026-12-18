import { CircleAlert, CircleCheck } from 'lucide-react'
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { copyText } from '../lib/clipboard'

type Notify = (message: string, error?: boolean) => void
const ToastContext = createContext<Notify>(() => {})

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toast, setToast] = useState<{ message: string; error: boolean; host: Element }>()
  const timeout = useRef<number>(undefined)
  const notify = useCallback<Notify>((message, error = false) => {
    window.clearTimeout(timeout.current)
    const host = document.querySelector('dialog[open]') ?? document.body
    setToast({ message, error, host })
    timeout.current = window.setTimeout(() => setToast(undefined), 2400)
  }, [])

  useEffect(() => () => window.clearTimeout(timeout.current), [])

  return (
    <ToastContext.Provider value={notify}>
      {children}
      {toast && createPortal(
        <div className="toast" role={toast.error ? 'alert' : 'status'}>
          {toast.error ? <CircleAlert size={18} className="error" /> : <CircleCheck size={18} className="accent" />}
          {toast.message}
        </div>,
        toast.host,
      )}
    </ToastContext.Provider>
  )
}

export function useToast() {
  return useContext(ToastContext)
}

export function useCopy() {
  const notify = useToast()
  const [copied, setCopied] = useState(false)
  const timeout = useRef<number>(undefined)

  useEffect(() => () => window.clearTimeout(timeout.current), [])

  async function copy(text: string, message = '已复制') {
    if (!await copyText(text)) {
      notify('复制失败，请手动选择内容复制', true)
      return
    }
    window.clearTimeout(timeout.current)
    setCopied(true)
    timeout.current = window.setTimeout(() => setCopied(false), 2000)
    notify(message)
  }

  return { copied, copy }
}
