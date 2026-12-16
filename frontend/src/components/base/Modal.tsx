import clsx from 'clsx'
import { useEffect, useId, useLayoutEffect, useRef, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useTranslate } from '../../i18n/index.js'
import { IconCloseOutline16 } from './icons.js'
import { IconButton } from './IconButton.js'
import { useAndroidBack } from './useAndroidBack.js'
import styles from './Modal.module.css'

/** 当前打开的弹窗，后打开的在末尾；叠放时 Esc 只关闭最上层 */
const openModals: object[] = []

/** 遮罩 + 居中卡片，Esc / 点遮罩关闭 */
export const Modal = ({
  title,
  children,
  footer,
  closable = false,
  className,
  mainClassName,
  ignoreButtonLongPress = false,
  exiting = false,
  onExited,
  onClose,
}: {
  title: ReactNode
  children?: ReactNode
  footer?: ReactNode
  /** 标题栏右侧显示关闭按钮 */
  closable?: boolean
  className?: string
  /** 内容区的 class */
  mainClassName?: string
  ignoreButtonLongPress?: boolean
  exiting?: boolean
  onExited?: () => void
  onClose: () => void
}) => {
  const t = useTranslate()
  const titleId = useId()
  useAndroidBack(true, () => {
    if (!exiting) {
      onClose()
    }
  })
  const overlayRef = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const overlay = overlayRef.current
    if (!overlay) {
      return
    }
    overlay.inert = exiting
    const viewport = window.visualViewport
    let frame = 0
    const update = () => {
      if (viewport && viewport.scale !== 1) {
        return
      }
      const height = viewport?.height ?? window.innerHeight
      // 普通窗口交给 fixed + inset 同步跟随旋转，避免 resize 事件送达前沿用上一屏的高度。
      // 仅在软键盘等缩小可视区域时指定像素高度。
      const inset = viewport?.offsetTop ?? 0
      const constrained = height < window.innerHeight - 0.5
      overlay.style.top = inset > 0 ? inset + 'px' : ''
      overlay.style.height = constrained ? height + 'px' : ''
      overlay.toggleAttribute('data-ds-inset', constrained)
      overlay.toggleAttribute('data-ds-tight', height <= 350)
    }
    const resize = () => {
      update()
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        const active = document.activeElement
        if (active instanceof HTMLElement && overlay.contains(active) && active.matches('input,textarea')) {
          active.scrollIntoView({ block: 'nearest', inline: 'nearest' })
        }
      })
    }
    resize()
    viewport?.addEventListener('resize', resize)
    viewport?.addEventListener('scroll', update)
    window.addEventListener('resize', resize)
    return () => {
      cancelAnimationFrame(frame)
      viewport?.removeEventListener('resize', resize)
      viewport?.removeEventListener('scroll', update)
      window.removeEventListener('resize', resize)
    }
  }, [exiting])
  const heldButton = useRef<{ button: HTMLButtonElement; start: number } | null>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  useEffect(() => {
    if (exiting) {
      return
    }
    const token = {}
    openModals.push(token)
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && openModals.at(-1) === token) {
        onCloseRef.current()
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => {
      openModals.splice(openModals.indexOf(token), 1)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [exiting])

  return createPortal(
    <div
      className={clsx(styles.overlay, exiting && styles.exiting)}
      data-no-swipe
      ref={overlayRef}
      aria-hidden={exiting || undefined}
      onAnimationEnd={(event) => {
        if (exiting && event.target === event.currentTarget) {
          onExited?.()
        }
      }}
      onMouseDown={(event) => event.target === event.currentTarget && onClose()}
    >
      <div
        className={clsx(styles.content, className)}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onPointerDownCapture={(event) => {
          if (!ignoreButtonLongPress) {
            return
          }
          const button = event.target instanceof Element ? event.target.closest('button') : null
          heldButton.current =
            event.pointerType === 'touch' && button ? { button, start: event.timeStamp } : null
        }}
        onPointerCancelCapture={() => {
          heldButton.current = null
        }}
        onContextMenu={(event) => {
          if (
            ignoreButtonLongPress &&
            event.target instanceof Element &&
            event.target.closest('button')
          ) {
            event.preventDefault()
          }
        }}
        onClickCapture={(event) => {
          const press = heldButton.current
          heldButton.current = null
          if (
            press &&
            event.detail > 0 &&
            event.target instanceof Node &&
            press.button.contains(event.target) &&
            event.timeStamp - press.start >= 500
          ) {
            event.preventDefault()
            event.stopPropagation()
          }
        }}
      >
        <div className={styles.header}>
          <div id={titleId} className={styles.title}>
            {title}
          </div>
          {closable ? (
            <IconButton
              className={styles.close}
              tone="primary"
              icon={<IconCloseOutline16 />}
              aria-label={t('close')}
              onClick={onClose}
            />
          ) : null}
        </div>
        {children ? <div className={clsx(styles.main, mainClassName)}>{children}</div> : null}
        {footer ? <div className={styles.footer}>{footer}</div> : null}
      </div>
    </div>,
    document.body
  )
}
