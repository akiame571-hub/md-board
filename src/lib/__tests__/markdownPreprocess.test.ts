import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import MarkdownRenderer from '../../components/MarkdownRenderer'
import { preprocessAiMarkdown } from '../markdownPreprocess'

function render(content: string) {
  return renderToStaticMarkup(createElement(MarkdownRenderer, { content }))
}

describe('preprocessAiMarkdown', () => {
  it('trims only inside inline delimiters and converts multiple pairs', () => {
    expect(preprocessAiMarkdown('a \\( \\alpha + \\beta \\) b \\(x^2\\)')).toBe('a $\\alpha + \\beta$ b $x^2$')
  })

  it('creates display blocks from a single line, including between prose', () => {
    expect(preprocessAiMarkdown('\\[ E = mc^2 \\]')).toBe('\n$$\nE = mc^2\n$$\n')
    expect(preprocessAiMarkdown('before\\[ a+b \\]after')).toBe('before\n$$\na+b\n$$\nafter')
  })

  it('converts multiline LaTeX without inserting empty lines inside the block', () => {
    const expression = '\\begin{aligned}\na &= b \\\\\nc &= d\n\\end{aligned}'
    expect(preprocessAiMarkdown('A\n\\[\n' + expression + '\n\\]\nB')).toBe('A\n$$\n' + expression + '\n$$\nB')
  })

  it('preserves dollar math alongside new delimiters', () => {
    const raw = '$ a $ and $$ b $$\n\n$$\n\\( literal \\)\n$$\n'
    expect(preprocessAiMarkdown(raw + '\\(c\\)')).toBe(raw + '$c$')
  })

  it('protects double-dollar lines in fenced and inline code', () => {
    const code = '```markdown\n$$x+y$$\n```\n\n`$$x+y$$` and ``$$z$$``'
    expect(preprocessAiMarkdown(code)).toBe(code)
    expect(render(code)).not.toContain('class="katex')
  })

  it('leaves escaped, unpaired and malformed delimiters alone', () => {
    const raw = '\\\\(escaped\\\\) \\\\[escaped\\\\] \\(missing \\] more \\[unclosed'
    expect(preprocessAiMarkdown(raw)).toBe(raw)
    expect(preprocessAiMarkdown('\\\\\\( valid \\)')).toBe('\\\\$valid$')
  })

  it.each([
    ['backtick', '```js\n\\(x\\)\n\\[y\\]\n```'],
    ['tilde', '~~~python\n\\(x\\)\n```\n\\[z\\]\n~~~~~'],
    ['nested backtick', '````markdown\n```latex\n\\(x\\)\n```\n\\[y\\]\n````'],
    ['nested tilde', '~~~~\n~~~\n\\[z\\]\n~~~\n~~~~'],
    ['quote', '> ```text\n> \\(x\\)\n> ```'],
    ['list', '- ```\n  \\[a\\]\n  ```'],
    ['indented', '    \\(x\\)\n    \\[y\\]'],
  ])('respects %s code blocks and resumes conversion after them', (_, code) => {
    expect(preprocessAiMarkdown(code + '\n\n\\(outside\\)')).toBe(code + '\n\n$outside$')
  })

  it('protects an unclosed outer fence through EOF even with shorter closers', () => {
    const raw = '````md\r\n```\r\n\\(test\\)\r\n```\r\n\\[end\\]'
    expect(preprocessAiMarkdown(raw)).toBe(raw)
  })

  it.each([
    '`\\( a \\)`',
    '`` `\\[ a \\]` ``',
    '``` `\\(a\\)` `` \\[b\\] ```',
    '``multi\nline \\(x\\)``',
  ])('skips inline spans with matching backtick runs: %s', code => {
    expect(preprocessAiMarkdown('\\(a\\) ' + code + ' \\(b\\)')).toBe('$a$ ' + code + ' $b$')
  })

  it('does not let an unmatched backtick hide subsequent math', () => {
    expect(preprocessAiMarkdown('`missing \\(x\\)')).toBe('`missing $x$')
  })
})

describe('Markdown renderer', () => {
  it('renders a standalone double-dollar equation directly after prose as a display block', () => {
    const expression = '\\mathcal{L}(\\theta) = -\\frac{1}{N}\\sum_{i=1}^{N} y_i + \\lambda \\|\\theta\\|_2^2'
    const raw = '标准美元块级公式：\n$$' + expression + '$$'
    expect(preprocessAiMarkdown(raw)).toBe('标准美元块级公式：\n$$\n' + expression + '\n$$\n')
    const html = render(raw)
    expect(html).toContain('<p>标准美元块级公式：</p>')
    expect(html).toContain('class="katex-display"')
    expect(html).not.toContain('katex-error')
  })

  it.each(['inline $$x+y$$ text', '$$x+y$$ text', 'inline $$x+y$$', '$x+y$'])(
    'preserves inline math for %s', raw => {
      expect(preprocessAiMarkdown(raw)).toBe(raw)
      const html = render(raw)
      expect(html).toContain('class="katex"')
      expect(html).not.toContain('katex-display')
    },
  )

  it('shows a repeated opening title only once on the reading page', () => {
    const content = '# My title\n\nBody\n\n## My title'
    const html = renderToStaticMarkup(createElement(MarkdownRenderer, { content, articleTitle: 'My title' }))
    expect(html).not.toContain('<h1>')
    expect(html).toContain('<h2>My title</h2>')
    expect(render(content)).toContain('<h1>My title</h1>')
  })

  it('keeps a fenced math example copyable alongside a rendered equation', () => {
    const html = render('~~~math\n\\( literal \\)\n~~~\n\n\\(x\\)')
    expect(html).toContain('复制代码')
    expect(html).toContain('>math</span>')
    expect(html.match(/class="katex"/g)).toHaveLength(1)
  })

  it('produces inline and display KaTeX elements through the actual component pipeline', () => {
    const html = render('变量 \\( \\alpha + \\beta \\)\n\n\\[ E=mc^2 \\]\n\n\\[\n\\frac{a}{b}\n\\]')
    expect(html.match(/class="katex"/g)).toHaveLength(3)
    expect(html.match(/class="katex-display"/g)).toHaveLength(2)
    expect(html).not.toContain('katex-error')
    expect(html).not.toContain('language-math')
  })

  it.each([
    ['> \\[\n> \\sum_{i=1}^n i\n> \\]', 'blockquote'],
    ['> Formula\r\n> $$x+y$$  \t\r\n> Next', 'blockquote'],
    ['1. $$x+y$$', 'li'],
    ['- \\[ a^2 \\]', 'li'],
    ['1. Formula\n   \\[\n   b^2\n   \\]', 'li'],
  ])('keeps display math within its container for %s', (markdown, tag) => {
    const html = render(markdown)
    expect(html).toMatch(new RegExp('<' + tag + '>[\\s\\S]*class="katex-display"[\\s\\S]*</' + tag + '>'))
    expect(html).not.toContain('katex-error')
  })

  it('renders code tools, syntax tokens and GFM tables, without rendering math inside code', () => {
    const html = render('```python\nprint("\\(x\\)")\n```\n\n```\ntext\n```\n\n|a|b|\n|-|-|\n|1|2|')
    expect(html).toContain('class="hljs')
    expect(html).toContain('hljs-string')
    expect(html).toContain('\\(x\\)')
    expect(html).not.toContain('class="katex"')
    expect(html).toContain('>text</span>')
    expect(html.match(/复制代码/g)).toHaveLength(2)
    expect(html).toContain('table-wrap')
    expect(html).toContain('<table>')
  })

  it('renders the Mermaid controls without needing a browser or loading a chart on the server', () => {
    const html = render('```mermaid\ngraph LR\nA --> B\n```')
    expect(html).toContain('查看源码')
    expect(html).toContain('复制代码')
    expect(html).not.toContain('hljs')
  })

  it('keeps unknown language blocks readable and rejects executable HTML', () => {
    const html = render('```mystery\n<code>\n```\n\n<script>alert(1)</script>')
    expect(html).toContain('&lt;code&gt;')
    expect(html).toContain('>mystery</span>')
    expect(html).not.toContain('<script>')
  })
})
