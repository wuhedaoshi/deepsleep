import type { Node as MdAstNode, Nodes, Parent, RootContent, Root, Text } from 'mdast'
import { findAndReplace } from 'mdast-util-find-and-replace'
import { fromMarkdown } from 'mdast-util-from-markdown'
import { gfmFromMarkdown } from 'mdast-util-gfm'
import { mathFromMarkdown } from 'mdast-util-math'
import { gfm } from 'micromark-extension-gfm'
import { math } from 'micromark-extension-llm-math'
import type { Source } from '../chat/view.js'

/** 正文里的 [citation:N]，已换成对应来源 */
export interface CitationNode extends MdAstNode {
  type: 'citation'
  source: Source
}

declare module 'mdast' {
  interface RootContentMap {
    citation: CitationNode
  }

  interface PhrasingContentMap {
    citation: CitationNode
  }
}

const text = (value: string): Text => ({ type: 'text', value })

/**
 * 解析正文，并把渲染器不单独处理的节点提前换掉，渲染时无需再读原文：
 * - 传入 sources 时，[citation:N] 换成角标节点，找不到来源的直接去掉
 * - disableLink 时链接只保留文字
 * - 删除线保留原样的 ~ 定界符，脚注、引用式链接与定义显示原文
 */
export function toMdAst(
  input: string,
  { sources, disableLink }: { sources: Source[] | undefined; disableLink: boolean }
): Root {
  const ast = fromMarkdown(input, {
    extensions: [
      // codeIndented 语法导致有前导空格的列表无法正常渲染
      { ...gfm(), disable: { null: ['codeIndented'] } },
      math({ singleDollarTextMath: true }),
    ],
    mdastExtensions: [gfmFromMarkdown(), mathFromMarkdown()],
  })
  if (sources) {
    const sourcesByIndex = new Map(sources.map((source) => [source.index, source]))
    findAndReplace(
      ast,
      [
        /\[citation:(\d+)\]/g,
        (_: string, index: string): CitationNode | '' => {
          const source = sourcesByIndex.get(Number(index))
          return source ? { type: 'citation', source } : ''
        },
      ],
      { ignore: ['linkReference'] }
    )
  }
  const raw = (node: Nodes) => input.slice(node.position?.start.offset, node.position?.end.offset)
  // 先处理子节点，再按需把当前节点换成若干节点
  const simplify = (node: Nodes): Nodes[] => {
    if ('children' in node) {
      ;(node as Parent).children = node.children.flatMap(simplify) as RootContent[]
    }
    switch (node.type) {
      case 'link':
        return disableLink ? node.children : [node]
      case 'delete': {
        // 解析器保证首尾定界符等长
        const delimiter = raw(node).match(/^~+/)?.[0] ?? ''
        return [text(delimiter), ...node.children, text(delimiter)]
      }
      case 'footnoteReference':
      case 'imageReference':
      case 'linkReference':
        return [text(raw(node))]
      case 'footnoteDefinition':
      case 'definition':
        return [{ type: 'paragraph', children: [text(raw(node))] }]
      default:
        return [node]
    }
  }
  simplify(ast)
  return ast
}

type ParseOptions = Parameters<typeof toMdAst>[1]
type Point = NonNullable<MdAstNode['position']>['start']

// 一条回复只缓存上一帧的 AST。GFM 的表格行独立解析，保留已经换行的部分，
// 用原表头、未结束的末行和新内容再次调用同一解析器。其他 Markdown 仍走全文解析。
function appendTable(previous: Root, input: string, options: ParseOptions): Root | undefined {
  let index = previous.children.length - 1
  while (previous.children[index]?.type === 'paragraph') {
    index--
  }
  const table = previous.children[index]
  if (table?.type !== 'table' || table.children.length < 12 || !table.position || !previous.position) {
    return
  }
  const start = table.position.start
  const first = table.children[1].position?.start
  const last = table.children[table.children.length - 1].position?.start
  // 只接受顶层、显式竖线的常规表格。引用定义可能改变已显示的链接，必须重算全文。
  if (
    start.column !== 1 || start.offset == null ||
    first?.column !== 1 || first.offset == null || first.line !== start.line + 2 ||
    last?.column !== 1 || last.offset == null ||
    input[start.offset] !== '|' || input[first.offset] !== '|' || input[last.offset] !== '|' ||
    input.includes('[') || /[`$\\<]/.test(input.slice(start.offset))
  ) {
    return
  }

  const header = input.slice(start.offset, first.offset)
  const tail = toMdAst(header + input.slice(last.offset), options)
  const next = tail.children[0]
  if (next?.type !== 'table' || next.children.length < 2 || !next.position || !tail.position) {
    return
  }

  // 把本轮新节点的位置从临时输入换算回原文，已提交的节点保持不可变。
  const offset = last.offset - header.length
  const lines = last.line - 3
  const point = (p: Point): Point => ({
    ...p, line: p.line + lines, offset: p.offset == null ? undefined : p.offset + offset,
  })
  const relocate = (node: Nodes) => {
    if (node.position) {
      node.position = { start: point(node.position.start), end: point(node.position.end) }
    }
    if ('children' in node) {
      node.children.forEach(relocate)
    }
  }
  const rows = next.children.slice(1)
  const after = tail.children.slice(1)
  rows.forEach(relocate)
  after.forEach(relocate)
  return {
    ...previous,
    position: { start: previous.position.start, end: point(tail.position.end) },
    children: [
      ...previous.children.slice(0, index),
      {
        ...table,
        position: { start, end: point(next.position.end) },
        children: [...table.children.slice(0, -1), ...rows],
      },
      ...after,
    ],
  }
}

export function createMarkdownParser(options: ParseOptions) {
  let previous: { input: string; ast: Root } | undefined
  return (input: string) => {
    if (previous?.input === input) {
      return previous.ast
    }
    const updated = previous && input.startsWith(previous.input)
      ? appendTable(previous.ast, input, options)
      : undefined
    const ast = updated ?? toMdAst(input, options)
    previous = { input, ast }
    return ast
  }
}
