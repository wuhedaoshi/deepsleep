import { useEffect, useState } from 'react'
import { useTranslate } from '../../i18n/index.js'
import {
  clearCompaction,
  closeCompactionPrompt,
  confirmCompaction,
  useChatStore,
} from '../../services/chat/store.js'
import { showToast } from '../base/toastState.js'
import { Button } from '../base/Button.js'
import { Modal } from '../base/Modal.js'
import styles from './CompactionConfirm.module.css'

/** 手动压缩的二次确认：展示范围与代价，确认后才发摘要请求。 */
export const CompactionConfirm = () => {
  const t = useTranslate()
  const prompt = useChatStore((state) => state.compactionPrompt)
  const sessionExists = useChatStore((state) =>
    prompt === null ? false : Object.hasOwn(state.sessionCache, prompt.sessionId)
  )
  const hasCompaction = useChatStore((state) =>
    prompt === null ? false : state.sessionCache[prompt.sessionId]?.compaction !== undefined
  )
  const [restoring, setRestoring] = useState(false)

  useEffect(() => {
    if (prompt !== null && !sessionExists) {
      closeCompactionPrompt()
    }
  }, [prompt, sessionExists])

  useEffect(() => {
    setRestoring(false)
  }, [prompt?.sessionId])

  if (prompt === null || !sessionExists) {
    return null
  }

  const { sessionId, preview } = prompt
  const restore = async () => {
    if (restoring) {
      return
    }
    setRestoring(true)
    try {
      if (await clearCompaction(sessionId)) {
        closeCompactionPrompt()
        showToast({ key: 'compactRestored' })
      } else {
        showToast({ key: 'compactFailedSave' })
      }
    } finally {
      setRestoring(false)
    }
  }

  return (
    <Modal
      title={preview === null ? t('compactNow') : t('compactConfirmTitle')}
      onClose={() => {
        if (!restoring) {
          closeCompactionPrompt()
        }
      }}
      footer={
        <>
          <Button
            variant="outlined"
            size="m"
            autoFocus
            disabled={restoring}
            onClick={closeCompactionPrompt}
          >
            {t('cancel')}
          </Button>
          {preview === null ? null : (
            <Button size="m" disabled={restoring} onClick={confirmCompaction}>
              {t('compactConfirmAction')}
            </Button>
          )}
        </>
      }
    >
      <div className={styles.text}>
        {preview === null ? (
          <p>
            {t('compactNothing')}
            {hasCompaction ? (
              <>
                {' '}
                <button
                  type="button"
                  className={styles.restore}
                  disabled={restoring}
                  onClick={() => void restore()}
                >
                  {t('compactRestoreAction')}
                </button>
              </>
            ) : null}
          </p>
        ) : (
          <>
            <p>
              {t('compactConfirmSummary', {
                rounds: preview.rounds,
                tokens: preview.tokens.toLocaleString(),
                kept: preview.keptRounds,
              })}
            </p>
            {hasCompaction ? (
              <p>
                {t('compactConfirmReplaces')}{' '}
                <button
                  type="button"
                  className={styles.restore}
                  disabled={restoring}
                  onClick={() => void restore()}
                >
                  {t('compactRestoreAction')}
                </button>
              </p>
            ) : null}
            <p>{t('compactConfirmCost')}</p>
            <p>{t('compactConfirmLocal')}</p>
          </>
        )}
        {hasCompaction ? <p className={styles.meter}>{t('compactRestoreHint')}</p> : null}
        {preview === null ? null : (
          <p className={styles.meter}>
            {t('contextUsageTooltip', {
              pressure: preview.pressure.toLocaleString(),
              threshold: preview.threshold.toLocaleString(),
              source: t(
                preview.source === 'usage' ? 'contextSourceProjected' : 'contextSourceEstimate'
              ),
            })}
          </p>
        )}
      </div>
    </Modal>
  )
}
