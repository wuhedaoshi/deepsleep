import { createContext, useContext } from 'react'

/** 渲染更新后请求滚到底部；用户上滑离开底部时由列表忽略 */
export const ScrollToBottomContext = createContext<() => void>(() => {})

export const useScrollToBottom = () => useContext(ScrollToBottomContext)

export const ReadingContext = createContext<{
  following: () => boolean
  jump: { messageId: string; keyword?: string } | null
}>({ following: () => true, jump: null })
