export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    // Some HTTP pages and embedded browsers only support the legacy copy command.
  }

  if (typeof document === 'undefined') return false
  const previous = document.activeElement
  const selection = window.getSelection()
  const range = selection?.rangeCount ? selection.getRangeAt(0) : null
  const field = document.createElement('textarea')
  field.value = text
  field.readOnly = true
  field.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;font-size:16px'
  // A modal dialog makes everything outside it inert, including hidden inputs.
  const host = document.querySelector('dialog[open]') ?? document.body
  host.append(field)
  try {
    field.focus({ preventScroll: true })
    field.select()
    field.setSelectionRange(0, field.value.length)
    return document.execCommand('copy')
  } catch {
    return false
  } finally {
    field.remove()
    if (previous instanceof HTMLElement) previous.focus({ preventScroll: true })
    if (range) {
      selection?.removeAllRanges()
      selection?.addRange(range)
    }
  }
}

export function downloadMarkdown(title: string, content: string) {
  const safeTitle = title.replace(/[\\/:*?"<>|]/g, '_').trim() || 'Markdown'
  const url = URL.createObjectURL(new Blob([content], { type: 'text/markdown;charset=utf-8' }))
  const link = document.createElement('a')
  link.download = safeTitle + '.md'
  link.href = url
  document.body.append(link)
  try {
    link.click()
  } finally {
    link.remove()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }
}
