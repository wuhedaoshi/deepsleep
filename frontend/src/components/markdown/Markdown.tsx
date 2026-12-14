import { memo, useMemo, useState } from 'react'
import { useTranslate } from '../../i18n/index.js'
import { Button } from '../base/Button.js'
import type { Source } from '../../services/chat/view.js'
import { toMdAst } from '../../services/markdown/parse.js'
import { useScrollToBottom } from '../messages/scrollContext.js'
import { MarkdownAstRenderer } from './MarkdownAstRenderer.js'
import { useThrottleMarkdownRender } from './useThrottleMarkdownRender.js'
import './markdown.css'
import './highlight.css'

const MAX_RICH_TEXT = 120_000
const LONG_TEXT_PAGE_SIZE = 30_000

const LongMarkdown = ({ content, className }: { content: string; className?: string }) => {
  const t = useTranslate()
  const [position, setPosition] = useState(0)
  const last = Math.max(0, Math.ceil(content.length / LONG_TEXT_PAGE_SIZE) - 1)
  const page = Math.min(position, last)
  const boundary = (index: number) => {
    const offset = index * LONG_TEXT_PAGE_SIZE
    const preceding = content.charCodeAt(offset - 1)
    return preceding >= 0xd800 && preceding <= 0xdbff ? offset + 1 : offset
  }
  return (
    <div className={className}>
      <p>{t('historyLongTextPage', { page: page + 1, total: last + 1 })}</p>
      <div style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
        {content.slice(boundary(page), boundary(page + 1))}
      </div>
      {page > 0 && (
        <Button variant="outlined" size="s" onClick={() => setPosition(page - 1)}>
          {t('historyLongTextPrevious')}
        </Button>
      )}
      {page < last && (
        <Button variant="outlined" size="s" onClick={() => setPosition(page + 1)}>
          {t('historyLongTextNext')}
        </Button>
      )}
    </div>
  )
}

/**
 * 渲染链路：节流 → 解析 AST → 渲染。
 * 传入 sources 时把正文里的 [citation:N] 渲染为角标。
 */
export const Markdown = memo(function Markdown({
  content,
  loading,
  cacheKey,
  className,
  disableLink,
  sources,
}: {
  content: string
  loading: boolean
  cacheKey: string
  className?: string
  disableLink: boolean
  sources?: Source[]
}) {
  const scrollToBottom = useScrollToBottom()
  const throttledMarkdown = useThrottleMarkdownRender(content, loading)
  const oversized = content.length > MAX_RICH_TEXT
  const ast = useMemo(
    () => (!oversized && throttledMarkdown ? toMdAst(throttledMarkdown, { sources, disableLink }) : null),
    [oversized, throttledMarkdown, sources, disableLink]
  )
  if (oversized) {
    return <LongMarkdown key={cacheKey} content={content} className={className} />
  }
  return ast ? (
    <MarkdownAstRenderer
      key={cacheKey}
      className={className}
      ast={ast}
      loading={loading}
      onUpdate={scrollToBottom}
    />
  ) : null
})
