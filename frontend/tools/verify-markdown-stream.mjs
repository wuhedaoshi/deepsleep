import assert from 'node:assert/strict'
import { createMarkdownParser, toMdAst } from '../src/services/markdown/parse.ts'

const header = '### 本轮统计\n\n| 序号 | 项目 | 类型 | 状态 |\n|:-|:-:|---|-:|\n'
const row = (i) => `| ${i} | 项目 🙂${i} | **主要进度** | 已完成第 ${i} 项 |\n`
const table = header + Array.from({ length: 300 }, (_, i) => row(i)).join('')
const content = table + '\n最后完成。\n'
const options = { disableLink: false, sources: undefined }
const parse = createMarkdownParser(options)
let reused = 0
let previous
for (let i = 1; i <= 65; i++) {
  const input = content.slice(0, Math.ceil(content.length * i / 65))
  const frame = parse(input)
  assert.deepStrictEqual(frame, toMdAst(input, options))
  const first = frame.children[1].children[1]
  if (previous === first) reused++
  previous = first
}
assert.ok(reused >= 60)
assert.strictEqual(parse(content), parse(content))

const sample = header + row(1).repeat(16)
for (const newline of ['\n', '\r\n']) {
  const render = createMarkdownParser(options)
  const begin = ('预算上限 $20，将 `name` 作为主键。\n\n' + sample).replaceAll('\n', newline)
  const first = render(begin).children[2].children[1]
  const extra = (row(22) + row(23) + '\n完成').replaceAll('\n', newline)
  for (let i = 1; i <= extra.length; i++) {
    const input = begin + extra.slice(0, i)
    const frame = render(input)
    assert.deepStrictEqual(frame, toMdAst(input, options))
    assert.strictEqual(frame.children[2].children[1], first)
  }
}
for (const suffix of [
  '| ~~删除~~ | *强调* | https://example.org | 👨‍👩‍👧‍👧 |\n',
  '| 部分列 |\n| A | B | C | D | E |\n',
  '| a | b |\n|--|--|\n| 2 | 3 |',
  '\n新段落\n\n> 引用\n\n- 一\n- 二',
  '| 行内代码 `a\\|b` | 转义 \\| | $x^2$ |\n',
  '\n\n[文档][ref]\n\n[ref]: https://example.org',
  '\r\n\r\n换行\r\n',
  '\n\n第二张表\n\n' + sample,
]) {
  const render = createMarkdownParser({ ...options, disableLink: true })
  const original = render(sample)
  for (let end = 1; end < suffix.length + 5; end += 5) {
    const input = sample + suffix.slice(0, end)
    assert.deepStrictEqual(render(input), toMdAst(input, { ...options, disableLink: true }))
  }
  assert.deepStrictEqual(original, toMdAst(sample, { ...options, disableLink: true }))
  assert.deepStrictEqual(render('已编辑'), toMdAst('已编辑', options))
}
const ref = '[链接][late]\n\n' + sample
parse(ref)
assert.deepStrictEqual(parse(ref + '\n[late]: https://example.org'), toMdAst(ref + '\n[late]: https://example.org', options))
console.log('✓ Markdown 表格 65 帧与全文 AST 及坐标一致，已完成行复用、编辑、引用和复杂语法回退通过')
