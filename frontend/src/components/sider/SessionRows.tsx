import { useLayoutEffect, useRef, useState, type CSSProperties, type RefObject } from 'react'
import type { SessionSummary } from '../../services/chat/types.js'
import { SessionItem } from './SessionItem.js'

// 每次移动一小段才更新渲染范围，前后多保留一屏，避免快速滑动时频繁挂载。
const STEP = 10
const EXTRA = 20

export const SessionRows = ({
  list, sessions, activeId, mobile, selecting, selected, onToggle, onDelete, windowed,
}: {
  list: RefObject<HTMLDivElement | null>
  sessions: SessionSummary[]
  activeId: string | null
  mobile: boolean
  selecting: boolean
  selected: Set<string>
  onToggle: (id: string) => void
  onDelete: (session: SessionSummary) => void
  windowed: boolean
}) => {
  const body = useRef<HTMLDivElement>(null)
  const size = selecting ? 52 : mobile ? 44 : 40
  const [range, setRange] = useState({ start: 0, end: 0 })
  const [editing, setEditing] = useState<string>()
  const count = sessions.length

  useLayoutEffect(() => {
    const container = list.current
    const group = body.current
    if (!windowed || !container || !group) {
      return
    }
    let top = 0
    let height = 0
    let start = -1
    let end = -1
    const update = () => {
      const first = Math.floor((container.scrollTop - top) / size / STEP) * STEP
      const from = Math.min(count, Math.max(0, first - EXTRA))
      const to = Math.max(0, Math.min(count, first + STEP + Math.ceil(height / size) + EXTRA))
      if (from !== start || to !== end) {
        start = from
        end = to
        setRange({ start, end })
      }
    }
    const measure = () => {
      // 分组标题吸顶且首组带按钮，直接测量正文起点，避免累计高度误差。
      top = group.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop
      height = container.clientHeight
      update()
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(container)
    container.addEventListener('scroll', update, { passive: true })
    return () => {
      observer.disconnect()
      container.removeEventListener('scroll', update)
    }
  }, [list, sessions, count, size, windowed])

  const start = windowed ? range.start : 0
  const end = windowed ? range.end : count
  const visible = sessions.slice(start, end)
  // 重命名时滑出当前窗口仍要保留原输入框，避免卸载丢掉未提交的文本。
  const editIndex = editing ? sessions.findIndex((session) => session.id === editing) : -1
  const keepEditor = editIndex >= 0 && (editIndex < start || editIndex >= end)
  if (keepEditor) {
    visible.push(sessions[editIndex])
  }
  return (
    <div
      ref={body}
      style={{ position: 'relative', height: count * size, '--session-row-height': size + 'px' } as CSSProperties}
      onFocusCapture={(event) => {
        if (event.target instanceof HTMLInputElement) {
          setEditing(event.target.dataset.session)
        }
      }}
      onBlurCapture={() => setEditing(undefined)}
    >
      {visible.map((session, offset) => {
        const position = keepEditor && session.id === editing ? editIndex : start + offset
        return (
          <div key={session.id} style={{ position: 'absolute', left: 0, right: 0, top: position * size }}>
            <SessionItem
              session={session}
              active={session.id === activeId}
              selecting={selecting}
              selected={selected.has(session.id)}
              onToggle={onToggle}
              onDelete={onDelete}
            />
          </div>
        )
      })}
    </div>
  )
}
