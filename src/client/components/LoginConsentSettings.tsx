/**
 * The website-login consent switch on this plugin's Settings tab.
 *
 * The switch shares the carrier with the chat panel, so changing it takes
 * effect immediately in the live guest and keeps the browser-side preference
 * used across DSH restarts.
 */
import { useSyncExternalStore, type ReactNode } from 'react'
import type { PresentedWebCarrier } from '../../adapters/desktop-web-carrier'
import type { PluginConfigViewProps } from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import type { InjectFace, PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'

/** Business face injected into the plugin settings registration. */
export interface LoginConsentSettingsFace {
  carrier: PresentedWebCarrier
}

/** Props assembled by the plugin manager's bundle configuration slot. */
export type LoginConsentSettingsProps =
  PluginConfigViewProps
  & PropsLocale<'dshWebchatBridgePlus'>
  & InjectFace<LoginConsentSettingsFace>

/**
 * Render the consent checkbox in the plugin detail page's Settings tab.
 * @param props - slot-composed props plus the injected carrier.
 * @returns the checkbox row, or null for the summary view.
 */
export function LoginConsentSettings({ t, view, carrier }: LoginConsentSettingsProps): ReactNode {
  const state = useSyncExternalStore(carrier.subscribe, carrier.getSnapshot, carrier.getSnapshot)
  if (view !== 'page') return null
  return (
    <div className="dshcb-plugin-settings" data-dsh-chat-bridge="login-settings">
      <label className="dshcb-plugin-setting">
        <input
          type="checkbox"
          checked={state.loginConsent === true}
          onChange={(event) => { carrier.setLoginConsent(event.target.checked) }}
        />
        <span>{t('web.loginConsent')}</span>
      </label>
      <p className="dshcb-plugin-setting-hint">{t('web.loginConsentHint')}</p>
    </div>
  )
}
