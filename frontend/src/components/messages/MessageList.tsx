import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslate } from '../../i18n/index.js'
import { Button } from '../base/Button.js'
import { useIsMobile } from '../../app/viewport.js'
import {
  buildMessageVersions,
  getStreamBase,
  getVisiblePositions,
  type MessageVersions,
} from '../../services/chat/branches.js'
import { selectMessageVersion, useChatStore } from '../../services/chat/store.js'
import type { Session } from '../../services/chat/types.js'
import { closeSearchPanel } from '../search/searchPanelState.js'
import { AssistantMessage } from './AssistantMessage.js'
import { ReadingContext, ScrollToBottomContext } from './scrollContext.js'
import { UserMessage } from './UserMessage.js'
import type { Message } from '../../services/chat/types.js'

/**
 * 会话共用可重试的附件上传失败入口，覆盖当前提问与历史消息中的附件。
 * 点击后按失败的回答重新补传附件并请求。
 */
const getUploadRetryId = (last: Message | undefined, streaming: boolean) => {
  return !streaming &&
    last?.role === 'assistant' &&
    last.status === 'error' &&
    last.error?.kind === 'upload' &&
    last.error.retryable
    ? last.id
    : null
}
import styles from './MessageList.module.css'

/** 距底部小于该值时视为在底部，流式内容增长时跟随 */
const STICKY_THRESHOLD = 40
const MESSAGE_PAGE_SIZE = 24
const EMPTY_VERSIONS: MessageVersions = { ids: [], index: -1 }

export const MessageList = ({
  session,
  streaming,
  footer,
}: {
  session: Session
  streaming: boolean
  footer: React.ReactNode
}) => {
  const t = useTranslate()
  const isMobile = useIsMobile()
  const scrollRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const stickyRef = useRef(true)
  const scrollTopRef = useRef(0)
  const restoreScrollRef = useRef<{ messageId: string; top: number } | null>(null)
  const pageScroll = useRef<'top' | 'bottom' | null>(null)
  const base = getStreamBase(session)
  const positions = useMemo(() => getVisiblePositions(base), [base])
  const length = positions.length
  const last = session.messages[positions[length - 1]]
  const jump = useChatStore((state) => state.messageJump)
  const reading = useMemo(() => ({
    following: () => stickyRef.current,
    jump: jump?.sessionId === session.id ? jump : null,
  }), [jump, session.id])
  const handledJump = useRef<typeof jump>(null)
  const latestId = last?.id
  const targetIndex = useMemo(() => jump?.sessionId === base.id
    ? positions.findIndex((index) => base.messages[index].id === jump.messageId)
    : -1, [jump, base, positions])
  const targetId = session.messages[positions[targetIndex]]?.id
  const jumpEnd = targetIndex < 0 ? null : Math.min(length, targetIndex + MESSAGE_PAGE_SIZE / 2 + 1)
  // 搜索跳转要等目标进入可见分支后才定位；版本切换用 restoreScrollRef 标记待定位的消息。
  // 两者都要保证目标所在页被渲染出来，不能被 latestId 变化重置回最新一页。
  const jumpPending =
    jump?.sessionId === session.id && targetIndex >= 0 && handledJump.current !== jump
  const anchorId = restoreScrollRef.current?.messageId
  const anchorIndex = anchorId ? positions.findIndex((i) => session.messages[i].id === anchorId) : -1
  const focusIndex = jumpPending ? targetIndex : anchorIndex
  const focusEnd =
    focusIndex < 0 ? null : Math.min(length, focusIndex + MESSAGE_PAGE_SIZE / 2 + 1)
  const [page, setPage] = useState(() => ({ jump, latestId, end: jumpEnd }))
  if (page.jump !== jump || page.latestId !== latestId) {
    setPage({ jump, latestId, end: focusIndex >= 0 ? focusEnd : null })
  }
  let pageEnd = Math.min(length, page.end ?? length)
  let pageStart = Math.max(0, pageEnd - MESSAGE_PAGE_SIZE)
  // 目标稍后才出现在可见分支（jump 与 latestId 都没再变化）时也要把它的那一页翻出来。
  if (
    focusIndex >= 0 &&
    (focusIndex < pageStart || focusIndex >= pageEnd) &&
    page.end !== focusEnd
  ) {
    setPage({ jump, latestId, end: focusEnd })
    pageEnd = Math.min(length, focusEnd ?? length)
    pageStart = Math.max(0, pageEnd - MESSAGE_PAGE_SIZE)
  }
  const pageMessages = positions.slice(pageStart, pageEnd).map((index) => session.messages[index])
  const [previousVersions, setPreviousVersions] = useState(() =>
    buildMessageVersions(session, new Map())
  )
  const versions = useMemo(
    () => buildMessageVersions(base, previousVersions),
    [base, previousVersions]
  )
  if (versions !== previousVersions) {
    setPreviousVersions(versions)
  }
  const scrollToBottom = useCallback(() => {
    const el = scrollRef.current
    if (el && stickyRef.current) {
      el.scrollTop = el.scrollHeight
      scrollTopRef.current = el.scrollTop
    }
  }, [])

  // 内容、键盘和输入框高度变化时，继续遵循当前跟随状态。
  useLayoutEffect(() => {
    const content = contentRef.current
    const scroll = scrollRef.current
    if (!content || !scroll) {
      return
    }
    const observer = new ResizeObserver(scrollToBottom)
    observer.observe(content)
    observer.observe(scroll)
    return () => observer.disconnect()
  }, [isMobile, scrollToBottom])

  // 切换版本后将选择器留在原位置，避免回答长短变化导致操作区跳出视口。
  useLayoutEffect(() => {
    const anchor = restoreScrollRef.current
    const scroll = scrollRef.current
    if (scroll && pageScroll.current) {
      stickyRef.current = pageScroll.current === 'bottom' && page.end === null
      scroll.scrollTop = pageScroll.current === 'top' ? 0 : scroll.scrollHeight
      scrollTopRef.current = scroll.scrollTop
      pageScroll.current = null
      return
    }
    if (anchor && scroll) {
      const switcher = scroll.querySelector<HTMLElement>(
        `[data-message-version="${CSS.escape(anchor.messageId)}"]`
      )
      if (switcher) {
        scroll.scrollTop += switcher.getBoundingClientRect().top - anchor.top
      }
      restoreScrollRef.current = null
      return
    }
    stickyRef.current = true
    scrollToBottom()
  }, [session.id, latestId, pageStart, pageEnd, page.end, scrollToBottom])

  useLayoutEffect(() => {
    const scroll = scrollRef.current
    if (!scroll || !targetId || handledJump.current === jump) {
      return
    }
    const target = scroll.querySelector<HTMLElement>(
      `[data-chat-message="${CSS.escape(targetId)}"]`
    )
    if (!target) {
      return
    }
    handledJump.current = jump
    stickyRef.current = false
    const match = target.querySelector<HTMLElement>('[data-search-hit]') ?? target
    scroll.scrollTop += match.getBoundingClientRect().top - scroll.getBoundingClientRect().top - 20
    scrollTopRef.current = scroll.scrollTop
    if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      target.animate(
        [{ backgroundColor: 'rgba(100, 140, 255, 0.22)' }, { backgroundColor: 'transparent' }],
        { duration: 2400 }
      )
    }
  }, [jump, targetId, pageStart, pageEnd, isMobile])

  useEffect(closeSearchPanel, [session.id, latestId])

  const selectVersion = useCallback(
    (messageId: string, anchorTop: number) => {
      if (streaming) {
        return
      }
      restoreScrollRef.current = { messageId, top: anchorTop }
      stickyRef.current = false
      closeSearchPanel()
      selectMessageVersion(session.id, messageId)
    },
    [session.id, streaming]
  )

  // 跨移动端断点时切换滚动层，并保持输入框及当前阅读位置。
  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!el) {
      return
    }
    if (stickyRef.current) {
      scrollToBottom()
    } else {
      el.scrollTop = scrollTopRef.current
    }
    const onScroll = () => {
      const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < STICKY_THRESHOLD
      // 仅在用户向上滚动时停止跟随底部，布局或内容增高时保持跟随状态。
      if (nearBottom) {
        stickyRef.current = true
      } else if (el.scrollTop < scrollTopRef.current) {
        stickyRef.current = false
      }
      scrollTopRef.current = el.scrollTop
    }
    el.addEventListener('scroll', onScroll, { passive: true })
    return () => el.removeEventListener('scroll', onScroll)
  }, [isMobile, scrollToBottom])

  const showPage = (end: number, edge: 'top' | 'bottom') => {
    pageScroll.current = edge
    restoreScrollRef.current = null
    setPage({ jump, latestId, end: end >= length ? null : end })
  }

  const lastIndex = length - 1
  const uploadRetryId = getUploadRetryId(last, streaming)
  return (
    <ScrollToBottomContext.Provider value={scrollToBottom}>
      <div ref={isMobile ? undefined : scrollRef} className={styles.container}>
        <div ref={isMobile ? scrollRef : undefined} className={styles.scroll}>
          <ReadingContext.Provider value={reading}>
          <div ref={contentRef} className={styles.column}>
            {pageStart > 0 && (
              <div className={styles.pageControl}>
                <Button
                  variant="outlined"
                  size="s"
                  onClick={() => showPage(Math.max(MESSAGE_PAGE_SIZE, pageStart + 1), 'bottom')}
                >
                  {t('historyPageEarlier')}
                </Button>
              </div>
            )}
            {pageMessages.map((message, offset) => {
              const index = pageStart + offset
              return message.role === 'user' ? (
                <UserMessage
                  key={message.id}
                  sessionId={session.id}
                  message={message}
                  retryUploadId={uploadRetryId}
                  isFirst={index === 0}
                  isLast={index === lastIndex || index === lastIndex - 1}
                  busy={streaming}
                  versions={versions.get(message.id) ?? EMPTY_VERSIONS}
                  onSelectVersion={selectVersion}
                />
              ) : (
                <AssistantMessage
                  key={message.id}
                  sessionId={session.id}
                  message={message}
                  isLast={index === lastIndex}
                  streaming={streaming && index === lastIndex}
                  busy={streaming}
                  versions={versions.get(message.id) ?? EMPTY_VERSIONS}
                  onSelectVersion={selectVersion}
                />
              )
            })}
            {pageEnd < length && (
              <div className={styles.pageControl}>
                <Button
                  variant="outlined"
                  size="s"
                  onClick={() => showPage(pageEnd + MESSAGE_PAGE_SIZE - 1, 'top')}
                >
                  {t('historyPageLater')}
                </Button>
                <Button
                  variant="outlined"
                  size="s"
                  onClick={() => showPage(length, 'bottom')}
                >
                  {t('historyPageLatest')}
                </Button>
              </div>
            )}
          </div>
          </ReadingContext.Provider>
        </div>
        {footer}
      </div>
    </ScrollToBottomContext.Provider>
  )
}
