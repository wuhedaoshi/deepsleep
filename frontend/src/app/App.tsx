import { openSettings } from '../components/settings/settingsDialogState.js'
import clsx from 'clsx'
import { useEffect, useState } from 'react'
import { listRecovery } from '../services/chat/recovery.js'
import { useTranslate } from '../i18n/index.js'
import { useSettings } from '../services/settings.js'
import { useIsMobile, useMobileViewport, usePreventPageScroll } from './viewport.js'
import {
  bindChatPersistence,
  initChat,
  retrySaveSessions,
  selectSession,
  useChatStore,
} from '../services/chat/store.js'
import { SearchPanel } from '../components/search/SearchPanel.js'
import { closeSearchPanel } from '../components/search/searchPanelState.js'
import { SessionView } from '../components/session/SessionView.js'
import { MobileHeader } from '../components/session/MobileHeader.js'
import { Welcome } from '../components/session/Welcome.js'
import { ensureApiKey } from '../components/settings/settingsDialogState.js'
import { SettingsDialog } from '../components/settings/SettingsDialog.js'
import { Toast } from '../components/base/Toast.js'
import { showToast } from '../components/base/toastState.js'
import { onUploadNotice } from '../services/attachments.js'
import { Button } from '../components/base/Button.js'
import { stopReadAloud } from '../services/speech/readAloud.js'
import { CollapsedSider } from '../components/sider/CollapsedSider.js'
import { closeMobileSider, useMobileSider } from '../components/sider/mobileSiderState.js'
import { useEdgeSwipe } from '../components/sider/useEdgeSwipe.js'
import { logGrid, logLayout, logWarn, markBootReady, previousBootCrashed } from '../services/log.js'
import { MediaViewer } from '../components/media/MediaViewer.js'
import { MobileSider, Sider } from '../components/sider/Sider.js'
import { CompactionConfirm } from '../components/chatInput/CompactionConfirm.js'
import styles from './App.module.css'

export const App = () => {
  const t = useTranslate()
  const isMobile = useIsMobile()
  const locale = useSettings((state) => state.locale)
  // 移动端侧边栏以独立抽屉管理开合状态
  const siderCollapsed = useSettings((state) => state.siderCollapsed) && !isMobile
  const siderOpen = useMobileSider((state) => state.open)
  const ready = useChatStore((state) => state.ready)
  const initError = useChatStore((state) => state.initError)
  const storageWarning = useChatStore((state) => state.storageWarning)
  const saveError = useChatStore((state) => Object.values(state.sessionSaveErrors).some(Boolean))
  const [emergency, setEmergency] = useState(() => listRecovery().some((entry) => entry.emergency))
  const [exporting, setExporting] = useState(false)
  const exportPending = async () => {
    setExporting(true)
    try {
      const { exportRescue } = await import('../services/chat/backup.js')
      await exportRescue()
      showToast({ key: 'rescueExported' })
    } catch {
      showToast({ key: 'rescueFailed' })
    } finally {
      setExporting(false)
    }
  }
  const importingHistory = useChatStore((state) => state.importingHistory)
  const hasSession = useChatStore((state) =>
    state.activeId !== null && Object.hasOwn(state.sessionCache, state.activeId)
  )
  const sessionLoadError = useChatStore((state) =>
    state.activeId === null ? false : state.sessionLoadErrors[state.activeId] === true
  )
  const frameRef = useMobileViewport(isMobile)
  const activeId = useChatStore((state) => state.activeId)

  usePreventPageScroll(isMobile)

  useEdgeSwipe(isMobile)

  useEffect(() => {
    document.documentElement.lang = locale
  }, [locale])

  // 文件数、存储空间达到上限时，附件上只显示「上传失败」，原因用 toast 说明
  useEffect(() => onUploadNotice(showToast), [])
  useEffect(bindChatPersistence, [])

  // 先让浮层消费系统返回。保存失败时留在当前对话，再按一次仍可退到后台。
  useEffect(() => {
    if (!saveError) {
      return
    }
    let warnedAt = -Infinity
    const warnBeforeLeaving = (event: Event) => {
      if (event.defaultPrevented) {
        warnedAt = -Infinity
        return
      }
      const now = performance.now()
      if (now - warnedAt < 3000) {
        warnedAt = -Infinity
        return
      }
      warnedAt = now
      event.preventDefault()
      showToast({ key: 'unsavedBackWarning' })
    }
    window.addEventListener('deepsleep-back', warnBeforeLeaving)
    return () => window.removeEventListener('deepsleep-back', warnBeforeLeaving)
  }, [saveError])

  // 搜索结果面板只属于当前会话
  useEffect(closeSearchPanel, [activeId])
  // 切换会话时停止朗读
  useEffect(stopReadAloud, [activeId])
  // 移动端选中会话、切换布局后收起抽屉
  useEffect(closeMobileSider, [activeId, isMobile])

  useEffect(() => {
    // 上次启动没走到就绪就没了（白屏/被系统杀掉）：记一条，用户下次打开能看到入口
    const crashedAt = previousBootCrashed()
    if (crashedAt !== null) {
      logWarn('boot', `上次启动异常中断：${new Date(crashedAt).toISOString()}`)
    }
    // The shell has mounted and can show storage loading or retry controls.
    markBootReady()
    void initChat()
    // 首次打开先在设置里输入 API Key
    ensureApiKey()
  }, [])

  // 会话索引就绪后单独记录首帧布局。
  useEffect(() => {
    if (ready) {
      // 量一次几何 + 九宫格命中：白屏时用来回答「屏幕上是我们的界面还是空的」
      requestAnimationFrame(() => {
        logLayout('ready')
        logGrid('ready')
      })
    }
  }, [ready])

  // 键盘弹起、旋转、切前后台都会改视口；白屏常常发生在这些时刻
  useEffect(() => {
    // 键盘动画中每帧都有 resize。等视口稳定后再测布局、写原生日志。
    let resizeTimer: ReturnType<typeof setTimeout> | undefined
    const onResize = () => {
      clearTimeout(resizeTimer)
      resizeTimer = setTimeout(() => logLayout('resize'), 150)
    }
    const onVisibility = () => {
      clearTimeout(resizeTimer)
      logLayout(`visibility:${document.visibilityState}`)
      if (document.visibilityState === 'visible') {
        logGrid('resume')
      }
    }
    window.addEventListener('resize', onResize)
    window.addEventListener('orientationchange', onResize)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      clearTimeout(resizeTimer)
      window.removeEventListener('resize', onResize)
      window.removeEventListener('orientationchange', onResize)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [])

  return (
    <>
      <div ref={frameRef} className={styles.frame}>
        {isMobile ? <MobileSider /> : siderCollapsed ? null : <Sider />}
        <main className={clsx(styles.main, isMobile && siderOpen && styles.mainPushed)} data-ds-main>
          {(storageWarning || emergency) && (
            <aside className={styles.storageWarning} role="status">
              <span>{t(storageWarning ? 'storageWarning' : 'rescueFound')}</span>
              <Button variant="outlined" size="s" onClick={() => {
                setEmergency(false)
                openSettings('data')
              }}>
                {t('storageRecoveryAction')}
              </Button>
            </aside>
          )}

          {saveError ? (
            <div className={styles.saveError} role="alert">
              <span>{t('sessionSaveFailed')}</span>
              <Button variant="outlined" size="s" disabled={importingHistory || exporting} onClick={() => void exportPending()}>
                {t('rescueExport')}
              </Button>
              <Button
                variant="outlined"
                size="s"
                disabled={importingHistory}
                onClick={retrySaveSessions}
              >
                {t('storageRetrySave')}
              </Button>
            </div>
          ) : null}
          <div className={styles.content}>
            {siderCollapsed ? <CollapsedSider /> : null}
            {!ready || (activeId !== null && !hasSession) ? (
              <div className={styles.loadingView}>
                {isMobile ? <MobileHeader /> : null}
                <div className={styles.loadingState} role="status" aria-live="polite">
                  <span className={(!ready ? initError : sessionLoadError) ? undefined : styles.loadingLabel}>
                    {(!ready ? initError : sessionLoadError)
                      ? t(!ready ? 'sessionListLoadFailed' : 'sessionLoadFailed')
                      : t('sessionLoading')}
                  </span>
                  {(!ready ? initError : sessionLoadError) ? (
                    <Button
                      variant="outlined"
                      size="m"
                      onClick={() => {
                        if (!ready) {
                          void initChat()
                        } else if (activeId !== null) {
                          selectSession(activeId)
                        }
                      }}
                    >
                      {t('storageRetryRead')}
                    </Button>
                  ) : null}
                </div>
              </div>
            ) : activeId !== null ? (
              <SessionView sessionId={activeId} siderCollapsed={siderCollapsed} />
            ) : (
              <Welcome />
            )}
          </div>
        </main>
        <SearchPanel />
      </div>
      <SettingsDialog />
      <CompactionConfirm />
      <MediaViewer />
      <Toast />
    </>
  )
}
