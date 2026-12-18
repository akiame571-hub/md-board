export interface PasteDraft {
  title?: string
  model_tag?: string
  content: string
}

interface PasteMetadata {
  id: string
  title: string
  model_tag: string
  created_at: string
}

export interface CreatedPaste extends PasteMetadata {
  url: string
}

export interface Paste extends PasteMetadata {
  content: string
  views: number
}

export class ApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, init)
  if (!response.ok) {
    const body = await response.json().catch(() => null)
    throw new ApiError(response.status, body?.error || '服务暂时不可用，请稍后重试')
  }
  return response.json()
}

export function createPaste(draft: PasteDraft) {
  return request<CreatedPaste>('/api/pastes', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(draft),
  })
}

// GET increments views. Share the request across StrictMode's effect remount.
const recentPastes = new Map<string, Promise<Paste>>()

export function getPaste(id: string): Promise<Paste> {
  const recent = recentPastes.get(id)
  if (recent) return recent

  const pending = request<Paste>('/api/pastes/' + encodeURIComponent(id), { cache: 'no-store' })
  recentPastes.set(id, pending)
  pending.then(
    () => setTimeout(() => recentPastes.delete(id), 1500),
    () => recentPastes.delete(id),
  )
  return pending
}
