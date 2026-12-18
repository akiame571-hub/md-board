import type { Paste } from './api'

export function formatAgentPrompt({ title, model_tag, content }: Pick<Paste, 'title' | 'model_tag' | 'content'>) {
  return `以下是他人分享的参考资料（标题：${title}，来源：${model_tag.trim() || '未标注'}）：
<reference_markdown>
${content}
</reference_markdown>
请阅读以上内容，准备回答我接下来的问题。`
}
