/**
 * The reader's standing consent to persist their website login snapshot.
 *
 * Stored on the DSH app origin (this plugin's own origin), never in the guest
 * page. Absent or false means "not consented": the guest neither reads its own
 * storage for a snapshot nor asks the host to hand back a saved login.
 */
import { errCode, ok, type Result } from '../shared/errors'

export const LOGIN_CONSENT_KEY = 'dsh-webchat-bridge-plus.login-consent.v1'

/** Current consent, defaulting to false for a reader who never answered. */
export function readLoginConsent(): boolean {
  try {
    if (typeof localStorage === 'undefined') return false
    return localStorage.getItem(LOGIN_CONSENT_KEY) === 'true'
  } catch { return false }
}

/** Persist the consent, verified by read-back. */
export function writeLoginConsent(consented: boolean): Result<undefined> {
  try {
    if (typeof localStorage === 'undefined') return errCode('TRANSFER_PREFERENCES_UNAVAILABLE', 'login consent cannot be stored')
    localStorage.setItem(LOGIN_CONSENT_KEY, consented ? 'true' : 'false')
    return localStorage.getItem(LOGIN_CONSENT_KEY) === (consented ? 'true' : 'false')
      ? ok(undefined)
      : errCode('TRANSFER_PREFERENCES_UNAVAILABLE', 'login consent could not be confirmed')
  } catch { return errCode('TRANSFER_PREFERENCES_UNAVAILABLE', 'login consent could not be stored') }
}
