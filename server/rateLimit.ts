export interface RateLimitOptions {
  windowMs: number
  maxRequests: number
  maxKeys?: number
  now?: () => number
}

export interface RateLimitResult {
  allowed: boolean
  remaining: number
  retryAfterSeconds: number
}

interface Bucket {
  count: number
  resetAt: number
}

export function createRateLimiter(options: RateLimitOptions) {
  const windowMs = Math.max(1000, options.windowMs)
  const maxRequests = Math.max(0, Math.floor(options.maxRequests))
  const maxKeys = Math.max(100, options.maxKeys ?? 10_000)
  const now = options.now ?? (() => Date.now())
  const buckets = new Map<string, Bucket>()

  function prune(current: number) {
    for (const [key, bucket] of buckets) {
      if (bucket.resetAt <= current) buckets.delete(key)
    }
    while (buckets.size >= maxKeys) {
      const oldest = buckets.keys().next().value
      if (oldest === undefined) break
      buckets.delete(oldest)
    }
  }

  return {
    check(key: string): RateLimitResult {
      if (maxRequests === 0) {
        return { allowed: true, remaining: Number.POSITIVE_INFINITY, retryAfterSeconds: 0 }
      }
      const current = now()
      const existing = buckets.get(key)
      if (!existing || existing.resetAt <= current) {
        if (buckets.size >= maxKeys) prune(current)
        buckets.set(key, { count: 1, resetAt: current + windowMs })
        return { allowed: true, remaining: maxRequests - 1, retryAfterSeconds: 0 }
      }
      if (existing.count >= maxRequests) {
        const retryAfterSeconds = Math.max(1, Math.ceil((existing.resetAt - current) / 1000))
        return { allowed: false, remaining: 0, retryAfterSeconds }
      }
      existing.count += 1
      return { allowed: true, remaining: maxRequests - existing.count, retryAfterSeconds: 0 }
    },
    reset() {
      buckets.clear()
    },
  }
}
