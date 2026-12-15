/** Official page container and host-owned controls; capture is explicitly user-triggered. */
import { useEffect, useRef, useSyncExternalStore, type ReactNode } from 'react'
import type { PresentedWebCarrier } from '../../adapters/desktop-web-carrier'
import { DEEPSEEK_WEB_URL } from '../../adapters/desktop-web-carrier'
import type { Translate } from '../presentation'
import { ErrorBanner } from './Notices'
import { BridgeIcon } from './BridgeIcon'

/**
 * Report what became of the saved login while the guest loads.
 * @param t - locale seat.
 * @param state - the mirrored carrier state.
 * @returns the note suffix, or '' when there is nothing to say.
 */
function restoreNote(t: Translate, state: { restoredEntries: number; restoreFailed: boolean }): string {
  if (state.restoreFailed) return ` · ${t('web.restoreFailed')}`
  if (state.restoredEntries > 0) return ` · ${t('web.restoreApplied', { count: state.restoredEntries })}`
  return ''
}

/** Controls live in the panel header, keeping the entire canvas for the guest. */
export function WebChatActions({ t, carrier, onCapture, onReview, quickEnabled = false, captureDisabled = false }: {
  t: Translate; carrier: PresentedWebCarrier; onCapture?: () => void; onReview?: () => void
  quickEnabled?: boolean; captureDisabled?: boolean
}): ReactNode {
  const state = useSyncExternalStore(carrier.subscribe, carrier.getSnapshot)
  return <div className="dshcb-web-controls">
    {onCapture === undefined ? null : <button className="dshcb-button dshcb-button-primary" type="button"
      disabled={captureDisabled || state.phase !== 'ready'} onClick={onCapture}><BridgeIcon name="transfer" />{t(quickEnabled ? 'quick.action' : 'capture.action')}</button>}
    {onReview === undefined || !quickEnabled ? null : <button className="dshcb-button" type="button"
      disabled={captureDisabled || state.phase !== 'ready'} onClick={onReview}>{t('quick.review')}</button>}
    <button className="dshcb-button" type="button" disabled={carrier.capability.state !== 'available'}
      onClick={() => { carrier.open({ url: DEEPSEEK_WEB_URL }) }}><BridgeIcon name="plus" />{t('web.home')}</button>
    <button className="dshcb-button" type="button" disabled={carrier.capability.state !== 'available'}
      onClick={() => { carrier.reload() }}><BridgeIcon name="refresh" />{t('web.reload')}</button>
  </div>
}

export function WebChat({ t, carrier }: {
  t: Translate
  carrier: PresentedWebCarrier
}): ReactNode {
  const state = useSyncExternalStore(carrier.subscribe, carrier.getSnapshot)
  const host = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const element = host.current
    return element === null ? undefined : carrier.mount(element)
  }, [carrier])
  return (
    <section className="dshcb-web-card" aria-label={t('web.title')} data-dsh-chat-bridge="web-carrier-host">
      <div className="dshcb-web-status">
        {carrier.capability.state === 'unavailable' ? <p role="status">{t('capability.webCarrier.desktopRequired')}</p> : null}
        {state.phase === 'starting' || state.phase === 'loading'
          // While the guest is not ready the note carries the element's own URL
          // report and what became of the saved login, so a panel that never
          // settles — or a restart that starts signed out — is diagnosable from
          // the panel itself.
          ? <p className="dshcb-note" role="status">{t('web.loading')}{state.rawUrl === ''
            ? ` (${t('web.loadingNoPage')})` : ` (${state.rawUrl.slice(0, 120)})`}{restoreNote(t, state)}</p>
          : null}
        {state.needsLogin === true ? <p className="dshcb-note" role="status">{t('web.loginWindow')}</p> : null}
        <label className="dshcb-login-consent">
          <input type="checkbox" checked={state.loginConsent === true}
            onChange={event => { carrier.setLoginConsent(event.target.checked) }} />
          <span>{t('web.loginConsent')}</span>
        </label>
        {state.loginConsent === true ? null
          : <p className="dshcb-card-hint">{t('web.loginConsentOff')}</p>}
        {state.error === undefined ? null : <ErrorBanner t={t} error={state.error} />}
        {state.error === undefined || state.error.message === 'managed web carrier operation failed'
          ? null
          : <p className="dshcb-note" role="status">{state.error.message.slice(0, 300)}</p>}
      </div>
      <div ref={host} className="dshcb-web-host" data-dsh-chat-bridge="web-carrier" />
    </section>
  )
}
