import { create } from 'zustand'
import { connectionFor, type Service } from '../../services/api/connections.js'
import { useSettings } from '../../services/settings.js'

/** 设置弹窗的分组：通用设置 / 数据管理 */
export type SettingsSection = 'general' | 'data' | 'experimental'

/** 设置弹窗：侧边栏底部、没有 API Key 时的操作与 401 提示都可以打开；section 为打开时选中的分组 */
export const useSettingsDialog = create(() => ({
  open: false,
  instance: 0,
  section: 'general' as SettingsSection,
}))

export const openSettings = (section: SettingsSection) =>
  useSettingsDialog.setState((state) => ({
    open: true, section, instance: state.open ? state.instance : state.instance + 1,
  }))

export const closeSettings = () => useSettingsDialog.setState({ open: false })

/** 没有 API Key 时打开设置并选中 API Key 所在的「数据管理」，返回是否已有 Key */
export const ensureApiKey = (service: Service = 'chat') => {
  const settings = useSettings.getState()
  if (connectionFor(settings, service) || settings.apiKey) {
    return true
  }
  openSettings('data')
  return false
}
