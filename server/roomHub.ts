import type { EventEmitter } from 'node:events'

type WakeReason = 'change' | 'timeout' | 'disconnected' | 'shutdown'
type Wake = (reason: WakeReason) => void
type Registration =
  | { ok: false; retryAfterSeconds: 5 }
  | { ok: true; promise: Promise<WakeReason>; cancel: () => void }

export function createRoomHub() {
  const rooms = new Map<string, Set<Wake>>()
  const clients = new Map<string, number>()
  let count = 0
  let closing = false

  function waitForRoomChange(
    roomId: string,
    clientIp: string,
    timeoutMs: number,
    cleanupRes: Pick<EventEmitter, 'once' | 'off'>,
  ): Registration {
    const waiters = rooms.get(roomId) ?? new Set<Wake>()
    const active = clients.get(clientIp) ?? 0
    if (closing || count >= 200 || waiters.size >= 16 || active >= 4) {
      return { ok: false, retryAfterSeconds: 5 }
    }

    let resolve!: Wake
    const promise = new Promise<WakeReason>(done => { resolve = done })
    const cancel = () => wake('disconnected')
    const timer = setTimeout(() => wake('timeout'), timeoutMs)
    timer.unref()

    function wake(reason: WakeReason) {
      if (!waiters.delete(wake)) return
      clearTimeout(timer)
      cleanupRes.off('close', cancel)
      cleanupRes.off('finish', cancel)
      if (!waiters.size) rooms.delete(roomId)
      const remaining = clients.get(clientIp)! - 1
      if (remaining) clients.set(clientIp, remaining)
      else clients.delete(clientIp)
      count--
      resolve(reason)
    }

    waiters.add(wake)
    rooms.set(roomId, waiters)
    clients.set(clientIp, active + 1)
    count++
    cleanupRes.once('close', cancel)
    cleanupRes.once('finish', cancel)
    return { ok: true, promise, cancel }
  }

  return {
    waitForRoomChange,
    notifyRoom(roomId: string) {
      rooms.get(roomId)?.forEach(wake => wake('change'))
    },
    closeAll() {
      closing = true
      rooms.forEach(waiters => waiters.forEach(wake => wake('shutdown')))
    },
  }
}
