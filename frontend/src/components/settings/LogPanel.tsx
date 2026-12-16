import { useLayoutEffect, useRef, useState } from 'react'
import { useTranslate } from '../../i18n/index.js'
import { Button } from '../base/Button.js'
import { Modal } from '../base/Modal.js'
import { showToast } from '../base/toastState.js'
import { formatLog, logInfo } from '../../services/log.js'
import { exportLog } from '../../services/logExport.js'
import { copyText } from '../../services/clipboard.js'
import styles from './Settings.module.css'

/** 原生侧日志文件的绝对路径；桌面浏览器为空 */
const nativeLogPath = (): string => {
  const bridge = (window as { __deepsleepNative?: { getLogPath?: () => string } }).__deepsleepNative
  try {
    return bridge?.getLogPath?.() ?? ''
  } catch {
    return ''
  }
}

/**
 * 运行日志面板：应用内直接看最近的时间线，也能导出成文本。
 * 只含事件摘要（条数、字节数、状态码、错误文本），不含对话正文与 Key。
 */
export const LogPanel = ({ onClose }: { onClose: () => void }) => {
  const t = useTranslate()
  const [text, setText] = useState('')
  const output = useRef<HTMLPreElement>(null)
  const [path] = useState(() => nativeLogPath())
  const [saved, setSaved] = useState('')
  const [saving, setSaving] = useState(false)

  // 打开时补一条，方便对照「用户点了什么」与「后台发生了什么」
  useLayoutEffect(() => {
    logInfo('log', '打开日志面板')
    setText(formatLog())
  }, [])

  useLayoutEffect(() => {
    const element = output.current
    if (element) {
      element.scrollTop = element.scrollHeight
    }
  }, [text])

  const refresh = () => {
    setText(formatLog())
    showToast({ key: 'logRefreshed' })
  }

  const copy = async () => {
    if (await copyText(text)) {
      showToast({ key: 'logCopied' })
    } else {
      showToast({ key: 'logCopyFailed' })
    }
  }

  const save = async () => {
    if (saving) {
      return
    }
    setSaving(true)
    setSaved('')
    try {
      const location = await exportLog()
      setSaved(location)
      showToast({ key: 'logSaved' })
    } catch {
      showToast({ key: 'logSaveFailed' })
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal title={t('logPanelTitle')} closable onClose={onClose} mainClassName={styles.logBody}>
      <p style={{ margin: '0 0 8px', fontSize: 13 }}>
        {t('logPanelHint')}
      </p>
      {path === '' ? null : (
        <p style={{ margin: '0 0 8px', fontSize: 12, wordBreak: 'break-all' }}>
          {t('logFileLocation')}: {path}
        </p>
      )}
      {saved === '' ? null : <p style={{ margin: '0 0 8px', fontSize: 12 }}>{saved}</p>}
      <pre
        ref={output}
        style={{
          maxHeight: '46vh',
          overflow: 'auto',
          margin: '0 0 12px',
          padding: 10,
          background: 'var(--dsw-alias-bg-base)',
          color: 'var(--dsw-alias-label-primary)',
          border: '1px solid var(--dsw-alias-border-l2)',
          borderRadius: 10,
          fontSize: 11,
          lineHeight: 1.5,
          whiteSpace: 'pre-wrap',
          wordBreak: 'break-word',
        }}
      >
        {text === '' ? t('logEmpty') : text}
      </pre>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        <Button variant="outlined" size="m" onClick={refresh}>
          {t('logRefresh')}
        </Button>
        <Button variant="outlined" size="m" onClick={() => void copy()}>
          {t('logCopy')}
        </Button>
        <Button variant="primary" size="m" disabled={saving} onClick={() => void save()}>
          {t('logSave')}
        </Button>
      </div>
    </Modal>
  )
}
