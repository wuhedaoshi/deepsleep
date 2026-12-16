import { useEffect } from 'react'
import { useMobileSider } from './mobileSiderState.js'

/**
 * 全屏手势：收起状态下整屏任意位置右滑都能拉出抽屉。
 *
 * 代价是要和页面内的横向滚动抢事件，所以方向判定更严：横向位移必须是纵向的
 * 2 倍以上才开始接管，且标记了 data-no-swipe 的区域（如代码块的横向滚动条）
 * 直接跳过。抽屉展开后整屏任意位置左滑都能收起。
 */
/** 松手时判定为“打开”的进度比例。 */
const COMMIT = 0.32
/** 快速滑动（px/ms）即使进度不足也认。 */
const FLICK = 0.35

/**
 * 从触点向上找横向可滚动容器（表格、代码块、横向滚动的列表）。
 * 找到就让滑动手势让路，否则全屏右滑会把页面内的横向滚动全部吃掉。
 */
const inScrollableX = (target: EventTarget | null): boolean => {
  let node = target as HTMLElement | null
  for (let depth = 0; node && depth < 8; depth += 1) {
    const style = window.getComputedStyle(node)
    const overflowX = style.overflowX
    if ((overflowX === 'auto' || overflowX === 'scroll') && node.scrollWidth > node.clientWidth + 2) {
      return true
    }
    node = node.parentElement
  }
  return false
}

/**
 * 移动端边缘滑动开合侧边栏，跟随手指实时位移。
 *
 * 关键点是“跟手”：拖动过程直接写 transform，不靠 class 切换，松手才补过渡。
 * 这样才有系统抽屉那种黏手感，而不是到阈值后突然弹开。
 */
export const useEdgeSwipe = (enabled: boolean) => {
  const open = useMobileSider((state) => state.open)

  useEffect(() => {
    if (!enabled) {
      return
    }
    const drawer = document.querySelector<HTMLElement>('[data-ds-drawer]')
    const main = document.querySelector<HTMLElement>('[data-ds-main]')
    const mask = document.querySelector<HTMLElement>('[data-ds-mask]')
    if (!drawer || !main || !mask) {
      return
    }
    let tracking = false
    let dragging = false
    let startX = 0
    let startY = 0
    let lastX = 0
    let lastTime = 0
    let velocity = 0
    let width = 1
    let initial = 0

    const apply = (progress: number) => {
      const clamped = Math.max(0, Math.min(1, progress))
      drawer.style.transform = `translateX(${(clamped - 1) * width}px)`
      main.style.transform = `translateX(${clamped * width}px)`
      mask.style.opacity = String(clamped)
    }

    // CSS 接管松手后的目标和过渡。没有延时清理，下一次反向拖动可从当前帧继续。
    const reset = () => {
      tracking = false
      if (!dragging) {
        return
      }
      dragging = false
      for (const el of [drawer, main, mask]) {
        el.style.transition = ''
      }
      drawer.style.transform = ''
      main.style.transform = ''
      mask.style.opacity = ''
      delete main.dataset.dragging
    }

    const onStart = (event: TouchEvent) => {
      reset()
      if (event.touches.length !== 1) {
        return
      }
      const touch = event.touches[0]
      const target = event.target
      if (target instanceof Element) {
        if (target.closest('[data-no-swipe],[role="menu"],[role="listbox"],input,textarea,[contenteditable="true"]')) {
          return
        }
        const dialog = target.closest('[role="dialog"]')
        // 只有带 data-ds-drawer 的抽屉本身能用滑动手势；Modal、搜索浮层等弹窗继续排除。
        if (dialog && !dialog.hasAttribute('data-ds-drawer')) {
          return
        }
      }
      if (!open && inScrollableX(target)) {
        return
      }
      tracking = true
      dragging = false
      startX = touch.clientX
      startY = touch.clientY
      lastX = startX
      lastTime = event.timeStamp
      velocity = 0
    }

    const onMove = (event: TouchEvent) => {
      if (!tracking || event.touches.length !== 1) {
        return
      }
      const touch = event.touches[0]
      const dx = touch.clientX - startX
      const dy = touch.clientY - startY
      if (!dragging) {
        const horizontal = Math.abs(dx)
        const vertical = Math.abs(dy)
        if (!open ? vertical > horizontal * 0.5 : vertical > horizontal) {
          tracking = false
          return
        }
        if (horizontal <= 6) {
          return
        }
        const rect = drawer.getBoundingClientRect()
        width = Math.max(1, rect.width)
        initial = Math.max(0, Math.min(1, rect.right / width))
        if ((initial === 0 && dx < 0) || (initial === 1 && dx > 0)) {
          tracking = false
          return
        }
        dragging = true
        for (const el of [drawer, main, mask]) {
          el.style.transition = 'none'
        }
        main.dataset.dragging = ''
      }
      event.preventDefault()
      const elapsed = Math.max(1, event.timeStamp - lastTime)
      velocity = (touch.clientX - lastX) / elapsed
      lastX = touch.clientX
      lastTime = event.timeStamp
      apply(initial + dx / width)
    }

    const onEnd = (event: TouchEvent) => {
      if (!tracking || !dragging) {
        reset()
        return
      }
      if (event.timeStamp - lastTime > 100) {
        velocity = 0
      }
      const progress = initial + (lastX - startX) / width
      const shouldOpen = Math.abs(velocity) > FLICK ? velocity > 0 : progress > (open ? 1 - COMMIT : COMMIT)
      // 快速滑动可能在首帧绘制前松手，先让浏览器确认拖动的起始位置。
      drawer.getBoundingClientRect()
      reset()
      useMobileSider.setState({ open: shouldOpen })
    }

    // 左缘起手用 capture 阶段先拿到事件，避免被页面内的滚动容器吞掉。
    document.addEventListener('touchstart', onStart, { passive: true, capture: true })
    document.addEventListener('touchmove', onMove, { passive: false, capture: true })
    document.addEventListener('touchend', onEnd, { passive: true, capture: true })
    document.addEventListener('touchcancel', reset, { passive: true, capture: true })
    window.addEventListener('resize', reset)
    document.addEventListener('visibilitychange', reset)
    return () => {
      reset()
      document.removeEventListener('touchstart', onStart, { capture: true })
      document.removeEventListener('touchmove', onMove, { capture: true })
      document.removeEventListener('touchend', onEnd, { capture: true })
      document.removeEventListener('touchcancel', reset, { capture: true })
      window.removeEventListener('resize', reset)
      document.removeEventListener('visibilitychange', reset)
    }
  }, [enabled, open])
}
