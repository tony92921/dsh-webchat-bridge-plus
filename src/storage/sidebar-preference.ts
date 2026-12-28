/**
 * The reader's choice about showing loaded website conversations in the DSH
 * sidebar. Stored on the DSH app origin, never in the website guest.
 *
 * Absence means enabled so existing installs keep the current behaviour. The
 * preference lives in memory for this app run even if localStorage refuses the
 * write; the caller can surface that persistence failure without reverting the
 * visible choice.
 */
import { errCode, ok, type Result } from '../shared/errors'

/** Browser-local key for the DSH sidebar display preference. */
export const USE_DSH_SIDEBAR_KEY = 'dsh-webchat-bridge-plus.use-dsh-sidebar.v1'

/** Reactive preference shared by the plugin settings page and the sidebar installer. */
export interface DshSidebarPreferenceStore {
  /** Whether chat mode may show the loaded website conversations in the DSH sidebar. */
  getSnapshot(): boolean
  /** Subscribe to changes made from the plugin settings page. */
  subscribe(listener: () => void): () => void
  /**
   * Apply the choice for this app run and persist it for later runs.
   * @param enabled - true to use the DSH sidebar for web conversations.
   * @returns whether the choice could also be confirmed in browser storage.
   */
  setEnabled(enabled: boolean): Result<undefined>
}

/** Read the stored choice, defaulting to enabled when absent or unreadable. */
function readStored(): boolean {
  try {
    if (typeof localStorage === 'undefined') return true
    return localStorage.getItem(USE_DSH_SIDEBAR_KEY) !== 'false'
  } catch { return true }
}

/** Persist the choice and confirm it by read-back. */
function persist(enabled: boolean): Result<undefined> {
  const value = enabled ? 'true' : 'false'
  try {
    if (typeof localStorage === 'undefined') {
      return errCode('PLUGIN_SETTINGS_UNAVAILABLE', 'the DSH sidebar preference cannot be stored')
    }
    localStorage.setItem(USE_DSH_SIDEBAR_KEY, value)
    return localStorage.getItem(USE_DSH_SIDEBAR_KEY) === value
      ? ok(undefined)
      : errCode('PLUGIN_SETTINGS_UNAVAILABLE', 'the DSH sidebar preference could not be confirmed')
  } catch {
    return errCode('PLUGIN_SETTINGS_UNAVAILABLE', 'the DSH sidebar preference could not be stored')
  }
}

/** Create the browser-local preference store shared by the UI and the layout installer. */
export function createDshSidebarPreferenceStore(): DshSidebarPreferenceStore {
  let enabled = readStored()
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => enabled,
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    setEnabled(next) {
      if (next === enabled) return ok(undefined)
      const persisted = persist(next)
      enabled = next
      for (const listener of listeners) listener()
      return persisted
    },
  }
}
