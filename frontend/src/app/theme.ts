import { useSyncExternalStore } from 'react'
import { useSettings, type ThemePreference } from '../services/settings.js'

export type Theme = 'light' | 'dark'

const query = window.matchMedia('(prefers-color-scheme: dark)')
const themeEvent = 'deepsleep-theme-change'
type AppearanceBridge = {
  isSystemDark?: () => boolean
  setWebThemeDark?: (dark: boolean) => void
  setThemePreference?: (value: string) => void
}
const bridge = () => (window as { __deepsleepNative?: AppearanceBridge }).__deepsleepNative

const subscribeOsTheme = (listener: () => void) => {
  query.addEventListener('change', listener)
  window.addEventListener(themeEvent, listener)
  return () => {
    query.removeEventListener('change', listener)
    window.removeEventListener(themeEvent, listener)
  }
}

const getOsTheme = (): Theme => {
  try {
    // 某些 WebView 的媒体查询取宿主 Activity 的浅色主题，实际系统仍在夜间模式。
    return (bridge()?.isSystemDark?.() ?? query.matches) ? 'dark' : 'light'
  } catch {
    return query.matches ? 'dark' : 'light'
  }
}

const resolveTheme = (preference: ThemePreference, osTheme: Theme): Theme =>
  preference === 'system' ? osTheme : preference

/** 当前实际生效的深浅色：手动选择优先，「跟随系统」时取系统设置 */
export const useTheme = (): Theme => {
  const preference = useSettings((state) => state.themePreference)
  const osTheme = useSyncExternalStore(subscribeOsTheme, getOsTheme)
  return resolveTheme(preference, osTheme)
}

const syncPageBackground = () => {
  const backgroundColor = getComputedStyle(document.body).backgroundColor
  document.documentElement.style.backgroundColor = backgroundColor
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', backgroundColor)
}

/** 同步页面主题、根画布背景和支持 theme-color 的浏览器栏。 */
const applyTheme = (theme: Theme) => {
  const body = document.body
  // 主题切换帧禁用过渡，使页面颜色同步更新
  body.classList.add('change-theme')
  body.classList.toggle('dark', theme === 'dark')
  body.classList.toggle('light', theme === 'light')
  if (theme === 'dark') {
    body.setAttribute('data-ds-dark-theme', 'dark')
  } else {
    body.removeAttribute('data-ds-dark-theme')
  }
  document.documentElement.style.colorScheme = theme
  try {
    bridge()?.setWebThemeDark?.(theme === 'dark')
  } catch {
    // 原生桥失效时仍需完成页面换色。
  }
  // 强制读取换色后的样式，再恢复过渡，避免同一帧里出现深浅两套颜色。
  syncPageBackground()
  body.classList.remove('change-theme')
}

let appliedTheme: Theme | null = null
let appliedPreference: ThemePreference | null = null

const syncTheme = () => {
  const preference = useSettings.getState().themePreference
  if (preference !== appliedPreference) {
    appliedPreference = preference
    try {
      bridge()?.setThemePreference?.(preference)
    } catch {
      // 旧版原生壳只支持同步当前颜色。
    }
  }
  const theme = resolveTheme(preference, getOsTheme())
  if (theme !== appliedTheme) {
    appliedTheme = theme
    applyTheme(theme)
  }
}

/** 首屏渲染前同步应用一次，之后随主题设置与系统深浅色变化更新 */
export const setupTheme = () => {
  syncTheme()
  if (document.readyState !== 'complete') {
    window.addEventListener('load', syncPageBackground, { once: true })
  }
  query.addEventListener('change', syncTheme)
  window.addEventListener(themeEvent, syncTheme)
  useSettings.subscribe((current, previous) => {
    if (current.themePreference !== previous.themePreference) {
      syncTheme()
    }
  })
}
