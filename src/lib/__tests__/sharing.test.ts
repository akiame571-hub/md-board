import { afterEach, describe, expect, it, vi } from 'vitest'
import { createPaste, getPaste } from '../api'
import { copyText, downloadMarkdown } from '../clipboard'
import { forkState, readFork } from '../forkState'
import { formatAgentPrompt } from '../formatAgentPrompt'

const content = '  # 原文\r\n\r\n\\( \\alpha \\) <>&\r\n  '
const draft = { title: '测试', model_tag: 'Claude', content }

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('sharing source fidelity', () => {
  it('formats the exact Agent prompt without touching the document', () => {
    expect(formatAgentPrompt(draft)).toBe(
      '以下是他人分享的参考资料（标题：测试，来源：Claude）：\n' +
      '<reference_markdown>\n' + content + '\n</reference_markdown>\n' +
      '请阅读以上内容，准备回答我接下来的问题。',
    )
  })

  it.each(['', '   '])('uses the fallback model for %j', model_tag => {
    expect(formatAgentPrompt({ ...draft, model_tag })).toContain('来源：未标注）：')
  })

  it('forks only the draft fields and ignores malformed navigation state', () => {
    const paste = { ...draft, id: 'f1', views: 7 }
    expect(readFork(forkState(paste))).toEqual(draft)
    expect(readFork({ fork: { title: 4 } })).toBeUndefined()
    expect(readFork(null)).toBeUndefined()
  })

  it('passes the exact original content to the native clipboard', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal('navigator', { clipboard: { writeText } })
    expect(await copyText(content)).toBe(true)
    expect(writeText).toHaveBeenCalledWith(content)
  })

  it.each([true, false])('falls back after clipboard rejection, returns %s and cleans up', async success => {
    const field = {
      style: {}, focus: vi.fn(), remove: vi.fn(), select: vi.fn(), setSelectionRange: vi.fn(), value: '',
    }
    const execCommand = vi.fn(() => success)
    vi.stubGlobal('navigator', { clipboard: { writeText: vi.fn().mockRejectedValue(new Error('denied')) } })
    vi.stubGlobal('window', { getSelection: () => null })
    vi.stubGlobal('HTMLElement', class {})
    vi.stubGlobal('document', {
      body: { append: vi.fn() }, querySelector: () => null, createElement: () => field, execCommand,
    })
    expect(await copyText(content)).toBe(success)
    expect(field.value).toBe(content)
    expect(field.setSelectionRange).toHaveBeenCalledWith(0, content.length)
    expect(execCommand).toHaveBeenCalledWith('copy')
    expect(field.remove).toHaveBeenCalledOnce()
  })

  it('sanitizes filenames, downloads the original bytes and releases the URL', async () => {
    vi.useFakeTimers()
    const link = { click: vi.fn(), remove: vi.fn(), download: '', href: '' }
    vi.stubGlobal('document', { createElement: () => link, body: { append: vi.fn() } })
    const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:markdown')
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    downloadMarkdown('讲义\\/:*?"<>|', content)
    expect(link.download).toBe('讲义_________.md')
    expect(link.href).toBe('blob:markdown')
    expect(link.click).toHaveBeenCalledOnce()
    expect(await (create.mock.calls[0][0] as Blob).text()).toBe(content)
    vi.runAllTimers()
    expect(revoke).toHaveBeenCalledWith('blob:markdown')
  })
})

describe('paste API', () => {
  it('posts the original Markdown and metadata as JSON', async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json({ id: 'example' }, { status: 201 }))
    vi.stubGlobal('fetch', fetch)
    await createPaste(draft)
    expect(fetch).toHaveBeenCalledWith('/api/pastes', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(draft),
    })
  })

  it('shares pending and recent responses by id, then fetches fresh data', async () => {
    vi.useFakeTimers()
    const fetch = vi.fn(async () => Response.json(draft))
    vi.stubGlobal('fetch', fetch)
    const first = getPaste('strict')
    expect(getPaste('strict')).toBe(first)
    await first
    expect(getPaste('strict')).toBe(first)
    await getPaste('different')
    expect(fetch).toHaveBeenCalledTimes(2)
    vi.advanceTimersByTime(1501)
    await getPaste('strict')
    expect(fetch).toHaveBeenCalledTimes(3)
    vi.runAllTimers()
  })

  it('forwards HTTP errors and allows immediate retry', async () => {
    const fetch = vi.fn(async () => Response.json({ error: '未找到该分享内容' }, { status: 404 }))
    vi.stubGlobal('fetch', fetch)
    await expect(getPaste('missing')).rejects.toMatchObject({ status: 404, message: '未找到该分享内容' })
    await expect(getPaste('missing')).rejects.toThrow('未找到该分享内容')
    expect(fetch).toHaveBeenCalledTimes(2)
  })
})
