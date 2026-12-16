import { memo, useContext, useMemo, useState } from 'react'
import { useTranslate } from '../../i18n/index.js'
import { Button } from '../base/Button.js'
import type { Source } from '../../services/chat/view.js'
import { createMarkdownParser } from '../../services/markdown/parse.js'
import { ReadingContext, useScrollToBottom } from '../messages/scrollContext.js'
import { MarkdownAstRenderer } from './MarkdownAstRenderer.js'
import { useThrottleMarkdownRender } from './useThrottleMarkdownRender.js'
import './markdown.css'
import './highlight.css'

const MAX_RICH_TEXT = 120_000
const LONG_TEXT_PAGE_SIZE = 30_000

const safeBoundary = (content: string, offset: number) => {
  const preceding = content.charCodeAt(offset - 1)
  return preceding >= 0xd800 && preceding <= 0xdbff ? offset + 1 : offset
}

const LongMarkdown = ({ content, className, follow, cacheKey, first }: {
  content: string
  className?: string
  follow: boolean
  cacheKey: string
  first: number
}) => {
  const t = useTranslate()
  const reading = useContext(ReadingContext)
  const jump = reading.jump?.messageId === cacheKey ? reading.jump : null
  const keyword = jump?.keyword
  const match = useMemo(() => keyword
    ? content.toLowerCase().indexOf(keyword.toLowerCase())
    : -1, [keyword, content])
  const matchEnd = match + (keyword?.length ?? 0)
  const last = Math.max(0, Math.ceil(content.length / LONG_TEXT_PAGE_SIZE) - 1)
  const boundary = (index: number) => {
    // 刚跨页时给末段留出前文，避免整屏突然只剩下新到的几个字。
    const offset = index === last && last > first
      ? Math.min(index * LONG_TEXT_PAGE_SIZE, content.length - 2000)
      : index * LONG_TEXT_PAGE_SIZE
    const crossesHit = match >= 0 && match < offset && matchEnd > offset
    return safeBoundary(content, crossesHit ? matchEnd : offset)
  }
  const hitPage = match >= boundary(last) ? last : Math.floor(match / LONG_TEXT_PAGE_SIZE)
  // null 只表示跟随当前末段，主动翻页或上滑阅读时保留正在看的内容。
  const [view, setView] = useState(() => ({
    jump, last, position: match >= 0 ? hitPage : follow ? null : first,
  }))
  if (view.jump !== jump || view.last !== last) {
    let position = view.position
    if (view.jump !== jump && match >= 0) {
      position = hitPage
    } else if (view.last < last && position === null && !reading.following()) {
      position = view.last
    }
    setView({ jump, last, position })
  }
  const page = Math.max(first, Math.min(view.position ?? last, last))
  const start = boundary(page)
  const end = boundary(page + 1)
  const highlight = keyword && match >= start && match < end
  return (
    <div className={className}>
      <p>{t('historyLongTextPage', { page: page + 1, total: last + 1 })}</p>
      <div style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
        {highlight ? (
          <>
            {content.slice(start, match)}
            <mark data-search-hit>{content.slice(match, matchEnd)}</mark>
            {content.slice(matchEnd, end)}
          </>
        ) : content.slice(start, end)}
      </div>
      {page > first && (
        <Button variant="outlined" size="s" onClick={() => setView({ jump, last, position: page - 1 })}>
          {t('historyLongTextPrevious')}
        </Button>
      )}
      {page < last && (
        <Button variant="outlined" size="s" onClick={() => setView({ jump, last, position: page + 1 === last ? null : page + 1 })}>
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
  const reading = useContext(ReadingContext)
  const oversized = content.length > MAX_RICH_TEXT
  const [streamKey, setStreamKey] = useState<string>()
  if (loading && streamKey !== cacheKey) {
    setStreamKey(cacheKey)
  }
  // 跨过阈值时，如果用户已上滑，保留已渲染的富文本和滚动锚点，仅对新增部分分页。
  const [split, setSplit] = useState<{ key: string; keepPrefix: boolean }>()
  if (oversized && split?.key !== cacheKey) {
    setSplit({ key: cacheKey, keepPrefix: streamKey === cacheKey && !reading.following() })
  }
  const keepPrefix = oversized && split?.key === cacheKey && split.keepPrefix &&
    reading.jump?.messageId !== cacheKey
  const rich = !oversized ? content : keepPrefix ? content.slice(0, safeBoundary(content, MAX_RICH_TEXT)) : ''
  const throttledMarkdown = useThrottleMarkdownRender(rich, loading && !oversized)
  const hasMarkdown = !!throttledMarkdown
  const parse = useMemo(
    () => hasMarkdown ? createMarkdownParser({ sources, disableLink }) : null,
    [hasMarkdown, sources, disableLink]
  )
  const ast = parse?.(throttledMarkdown)
  return (
    <>
      {ast && (
        <MarkdownAstRenderer
          key={cacheKey}
          className={className}
          ast={ast}
          loading={loading && !oversized}
          onUpdate={scrollToBottom}
        />
      )}
      {oversized && (
        <LongMarkdown
          key={cacheKey + '-long'}
          cacheKey={cacheKey}
          content={content}
          className={className}
          first={keepPrefix ? MAX_RICH_TEXT / LONG_TEXT_PAGE_SIZE : 0}
          follow={streamKey === cacheKey}
        />
      )}
    </>
  )
})
