/**
 * Wire protocol shared by the plugin's host session routes and the renderer's
 * native browser guest.
 *
 * The guest is the shell's native browser guest. The client half mounts a real
 * `<webview>` (real input path, working IME) and drives it entirely from the
 * renderer — the harness utility process that hosts the plugin has no Electron
 * main-process access, so it cannot reach the guest's `webContents`. Only the
 * session snapshot crosses the wire: the host half persists the login the guest
 * reports before navigation and hands it back before the next run.
 */

export const DEEPSEEK_WEB_URL = 'https://chat.deepseek.com/'

/** The only site and partition the login snapshot may read or restore. */
export const OFFICIAL_ORIGIN = 'https://chat.deepseek.com'

/**
 * Whether a cookie domain belongs to the official chat site.
 *
 * `cookies.get()` on a guest partition returns the whole jar, including sites
 * the reader may have visited in another tab; only the official site's cookies
 * may ever cross this boundary. A leading dot marks a domain cookie and is
 * stripped before comparison.
 */
export function isOfficialCookieDomain(domain: string): boolean {
  const normalized = domain.startsWith('.') ? domain.slice(1) : domain
  return normalized === 'chat.deepseek.com' || normalized === 'deepseek.com'
}

/** Route paths registered by the host half and called by the client half. */
export const BROWSER_API = {
  sessionRestore: '/api/dsh-webchat-bridge-plus/session/restore',
  sessionSave: '/api/dsh-webchat-bridge-plus/session/save',
  sessionClear: '/api/dsh-webchat-bridge-plus/session/clear',
} as const

/** Only the official DeepSeek chat origin may load in the guest. */
export function acceptedUrl(value: string): string | undefined {
  try {
    const url = new URL(value)
    // The chat site upgrades http→https on its own; treat the plain-http host as
    // the same origin so transient http commits are not flagged as blocked.
    if (url.hostname !== 'chat.deepseek.com' || url.username !== '' || url.password !== '') return undefined
    if (url.protocol === 'https:' || url.protocol === 'http:') {
      url.protocol = 'https:'
      return url.href
    }
    return undefined
  } catch { return undefined }
}

export interface SessionRestoreRequest {
  partition: string
  /** Explicit reader consent to hand back saved login data. */
  consent?: boolean
}

/** Session the guest should apply before its first navigation; empty = none. */
export interface SessionRestoreResponse {
  /**
   * Whether the partition's own cookies were put back. The plugin's host half
   * has no Electron session API, so this is `false` with an `error` on every
   * real run while `storage`/`cookie` below are still complete: the payload is
   * what carries the login and must never be gated on this flag.
   */
  ok: boolean
  error?: string
  cookies: number
  storage: [string, string][]
  cookie: string
  savedAt: string
}

export interface SessionSaveRequest {
  partition: string
  /** Origin of the document that is handing over its storage. */
  origin?: string
  storage?: [string, string][]
  cookie?: string
  /** Explicit reader consent to persist login data. */
  consent?: boolean
}

export interface SessionSaveResponse {
  ok: boolean
  cookies: number
  storage: number
  cookie: boolean
  error?: string
}
