/**
 * Plugin-owned settings shown in the plugin detail page's Settings tab.
 *
 * The switches share live state with the rest of the client: login consent goes
 * through the carrier, and the DSH-sidebar preference updates the desktop layout
 * immediately. Both preferences are kept on the DSH app origin.
 */
import { useState, useSyncExternalStore, type ReactNode } from 'react'
import type { PresentedWebCarrier } from '../../adapters/desktop-web-carrier'
import type { ArchiveError } from '../../shared/errors'
import type { DshSidebarPreferenceStore } from '../../storage/sidebar-preference'
import type { PluginConfigViewProps } from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import type { InjectFace, PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import { ErrorBanner } from './Notices'

/** Business face injected into the plugin settings registration. */
export interface PluginSettingsFace {
  carrier: PresentedWebCarrier
  sidebarPreference: DshSidebarPreferenceStore
}

/** Props assembled by the plugin manager's bundle configuration slot. */
export type PluginSettingsProps =
  PluginConfigViewProps
  & PropsLocale<'dshWebchatBridgePlus'>
  & InjectFace<PluginSettingsFace>

/**
 * Render the plugin-owned settings in the plugin detail page's Settings tab.
 * @param props - slot-composed props plus the injected carrier and preference store.
 * @returns the settings rows, or null for the summary view.
 */
export function PluginSettings({ t, view, carrier, sidebarPreference }: PluginSettingsProps): ReactNode {
  const carrierState = useSyncExternalStore(carrier.subscribe, carrier.getSnapshot, carrier.getSnapshot)
  const useDshSidebar = useSyncExternalStore(
    sidebarPreference.subscribe,
    sidebarPreference.getSnapshot,
    sidebarPreference.getSnapshot,
  )
  const [error, setError] = useState<ArchiveError | undefined>(undefined)
  if (view !== 'page') return null

  const updateSidebarPreference = (enabled: boolean): void => {
    const result = sidebarPreference.setEnabled(enabled)
    setError(result.ok ? undefined : result.error)
  }

  return (
    <div className="dshcb-plugin-settings" data-dsh-chat-bridge="plugin-settings">
      <div className="dshcb-plugin-setting-group">
        <label className="dshcb-plugin-setting">
          <input
            type="checkbox"
            data-setting="save-login"
            checked={carrierState.loginConsent === true}
            onChange={(event) => { carrier.setLoginConsent(event.target.checked) }}
          />
          <span>{t('web.loginConsent')}</span>
        </label>
        <p className="dshcb-plugin-setting-hint">{t('web.loginConsentHint')}</p>
      </div>
      <div className="dshcb-plugin-setting-group">
        <label className="dshcb-plugin-setting">
          <input
            type="checkbox"
            data-setting="use-dsh-sidebar"
            checked={useDshSidebar}
            onChange={(event) => { updateSidebarPreference(event.target.checked) }}
          />
          <span>{t('web.useDshSidebar')}</span>
        </label>
        <p className="dshcb-plugin-setting-hint">{t('web.useDshSidebarHint')}</p>
      </div>
      {error === undefined ? null : <ErrorBanner t={t} error={error} />}
    </div>
  )
}
