/**
 * Reader preference for collecting the webpage's collapsible thinking content.
 *
 * Stored on the DSH app origin, never in the website guest. Absence means off:
 * expanding a thinking area clicks a page control, so the reader must opt in.
 * As with the other plugin settings, the choice applies for this run even when
 * browser storage refuses the write; the returned result reports persistence.
 */
import { errCode, ok, type Result } from '../shared/errors'

/** Browser-local key for the webpage thinking-capture preference. */
export const CAPTURE_REASONING_KEY = 'dsh-webchat-bridge-plus.capture-reasoning.v1'

/** Reactive preference shared by the settings page and the capture controller. */
export interface CaptureReasoningStore {
  /** Whether a webpage capture may expand thinking areas and read their fragments. */
  getSnapshot(): boolean
  /** Subscribe to changes made from the plugin settings page. */
  subscribe(listener: () => void): () => void
  /**
   * Apply the choice for this app run and persist it for later runs.
   * @param enabled - true to capture thinking content.
   * @returns whether the choice could also be confirmed in browser storage.
   */
  setEnabled(enabled: boolean): Result<undefined>
}

/** Only an explicit `true` enables the click-capable capture path. */
function readStored(): boolean {
  try {
    if (typeof localStorage === 'undefined') return false
    return localStorage.getItem(CAPTURE_REASONING_KEY) === 'true'
  } catch { return false }
}

function persist(enabled: boolean): Result<undefined> {
  const value = enabled ? 'true' : 'false'
  try {
    if (typeof localStorage === 'undefined') {
      return errCode('PLUGIN_SETTINGS_UNAVAILABLE', 'the reasoning capture preference cannot be stored')
    }
    localStorage.setItem(CAPTURE_REASONING_KEY, value)
    return localStorage.getItem(CAPTURE_REASONING_KEY) === value
      ? ok(undefined)
      : errCode('PLUGIN_SETTINGS_UNAVAILABLE', 'the reasoning capture preference could not be confirmed')
  } catch {
    return errCode('PLUGIN_SETTINGS_UNAVAILABLE', 'the reasoning capture preference could not be stored')
  }
}

/** Create the browser-local preference store shared by settings and capture. */
export function createCaptureReasoningStore(): CaptureReasoningStore {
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
