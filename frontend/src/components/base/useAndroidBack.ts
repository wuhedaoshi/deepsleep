import { useLayoutEffect, useRef } from 'react'

// 同时有设置、日志、下拉菜单等多层浮窗时，只把一次系统返回交给最上面的一层。
// 不向浏览器历史插入空记录，图片预览仍使用自己的历史条目。
const layers: Array<() => void> = []

function handleBack(event: Event) {
  const dismiss = layers[layers.length - 1]
  if (dismiss && !event.defaultPrevented) {
    event.preventDefault()
    dismiss()
  }
}

export function useAndroidBack(open: boolean, onBack: () => void) {
  const callback = useRef(onBack)
  useLayoutEffect(() => {
    callback.current = onBack
  })
  useLayoutEffect(() => {
    if (!open) {
      return
    }
    const dismiss = () => callback.current()
    if (layers.length === 0) {
      document.addEventListener('deepsleep-back', handleBack)
    }
    layers.push(dismiss)
    return () => {
      layers.splice(layers.indexOf(dismiss), 1)
      if (layers.length === 0) {
        document.removeEventListener('deepsleep-back', handleBack)
      }
    }
  }, [open])
}
