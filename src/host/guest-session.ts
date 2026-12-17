/**
 * Host-side session snapshot for the native browser guest.
 *
 * The shell gives browser guests a **process-lifetime** partition
 * (`dsh-sidebar-browser-<uuid>`, no `persist:` prefix, and a name minted per run
 * that its own `will-attach-webview` check refuses to let the renderer replace),
 * so cookies and site storage die with the app. This half snapshots what the
 * guest can hand over 鈥?its site storage and the page's own `document.cookie`
 * string 鈥?to disk, and puts it back on the next run.
 *
 * What this process cannot do is read the partition's cookie jar: the plugin is
 * hosted by the harness utility process, which has no Electron main-process
 * access, so {@link captureCookies} returns nothing and {@link restoreCookies}
 * never runs. That is why the restore route answers `ok: false` on every real
 * run while still shipping a complete snapshot: `ok` describes the cookie half
 * only. The client must therefore use the storage payload regardless of `ok`
 * (see `src/adapters/native-guest.ts`), and the login it carries is the page's
 * own site storage 鈥?the Cookie header is not the credential the site's API
 * uses. Callers and tests must keep that invariant: gating the payload on `ok`
 * is exactly the defect that made every restart start signed out.
 *
 * The snapshot holds live session credentials in plain text under the user's
 * own profile directory (`~/.dsh/dsh-webchat-bridge-plus/session.json`, mode 0o600;
 * that directory is user-private by default). Deleting the file logs the
 * plugin's guest out. The capture/transfer paths never touch these cookies:
 * they flow only between this file and the guest partition. One previous
 * generation is kept beside it (`session.json.bak`) so a single bad save cannot
 * be the only copy of the login.
 *
 * Design and code follow `@jaychang1989/dsh-webchat` (Apache-2.0, see
 * `THIRD_PARTY_NOTICES.md`), with the same route family under the plugin's own
 * paths.
 */

import { createRequire } from 'node:module'
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { BROWSER_API, type SessionRestoreResponse, type SessionSaveResponse } from '../shared/browser-protocol'
import { asString, loopbackGuard, readJson, verifyHostSession, writeJson, type WebServerRoute } from './http-util'
import { isOfficialCookieDomain, OFFICIAL_ORIGIN } from '../shared/browser-protocol'

/** A partition name the shell issues for a browser guest, and nothing else. */
export const GUEST_PARTITION = /^dsh-sidebar-browser-[0-9a-f-]{8,}$/

/** The opaque lease the shell's browser bridge mints alongside a guest partition. */
export const GUEST_LEASE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** One cookie as it leaves Electron or the snapshot file. */
export interface StoredCookie {
  name: string
  value: string
  domain: string
  path: string
  secure: boolean
  httpOnly: boolean
  expirationDate?: number
  sameSite?: string
}

/** The snapshot's persisted shape. */
export interface SessionSnapshot {
  version: 1
  savedAt: string
  cookies: StoredCookie[]
  storage: [string, string][]
  /** The page's own `document.cookie` string; cannot carry HttpOnly cookies. */
  cookie: string
}

/** The Electron `session` surface the snapshot needs. */
export interface ElectronSessionLike {
  cookies: {
    get(query: { url?: string; name?: string; domain?: string; path?: string }): Promise<StoredCookie[]>
    set(details: {
      url: string
      name: string
      value: string
      domain: string
      path: string
      secure: boolean
      httpOnly: boolean
      expirationDate?: number
      sameSite?: string
    }): Promise<unknown>
  }
}

/** The Electron main-process surface the plugin reaches. */
export interface ElectronLike {
  session?: { fromPartition(name: string): ElectronSessionLike }
  webContents?: { getAllWebContents(): ElectronWebContents[] }
  BrowserWindow?: unknown
}

/** The guest `webContents` surface the engine drives. */
export interface ElectronWebContents {
  getType(): string
  isDestroyed(): boolean
  getURL(): string
  getTitle(): string
  loadURL(url: string): Promise<void>
  reload(): void
  executeJavaScript(code: string, userGesture?: boolean): Promise<unknown>
  session: ElectronSessionLike
  on(event: string, listener: (...args: unknown[]) => void): void
  removeListener(event: string, listener: (...args: unknown[]) => void): void
}

/** Overridable snapshot path, so tests never touch the real profile directory. */
let sessionFilePath: string | null = null

/**
 * Point the snapshot somewhere else. Test seam; production leaves it unset.
 * @param path - the replacement snapshot path.
 */
export function setSessionFile(path: string): void {
  sessionFilePath = path
}

/** Overridable Electron lookup, so the routes' glue is testable outside Electron. */
let electronLoader: (() => Promise<ElectronLike>) | null = null

/**
 * Replace the Electron lookup. Test seam; production leaves it unset.
 * @param loader - a function returning the Electron module.
 */
export function setElectronLoader(loader: () => Promise<ElectronLike>): void {
  electronLoader = loader
}

/** A CommonJS `require` anchored at this module (see {@link electronApi}). */
const requireHere = createRequire(import.meta.url)

/**
 * The snapshot path under the DSH data root. `DSH_HOME` is the harness data
 * root (already ends with `.dsh`); fall back to the OS home so a polluted
 * `HOME` env var can never redirect the file into a protected directory.
 * @returns the session file path.
 */
export function sessionFile(): string {
  if (sessionFilePath !== null) return sessionFilePath
  return join(dataRoot(), 'dsh-webchat-bridge-plus', 'session.json')
}

/**
 * The pre-rename snapshot path, under the old directory name.
 *
 * Read once by {@link adoptLegacySessionFile} so the website login recorded
 * before this package was renamed is not lost 鈥?a saved session is the one
 * piece of state here that a user cannot trivially recreate, because it may
 * carry a login they made on the official page.
 * @returns the legacy session file path.
 */
export function legacySessionFile(): string {
  // Both paths must live under the same root, including when a host redirected
  // the snapshot path. Deriving the legacy path from `dataRoot()` alone would
  // ignore that override and point at the real profile directory, which a
  // redirected host would then read from or write to.
  const root = sessionFilePath === null ? dataRoot() : dirname(sessionFilePath)
  return join(root, 'dsh-chat-bridge', 'session.json')
}

/**
 * The harness data root. `DSH_HOME` is the harness data root (already ends with
 * `.dsh`); fall back to the OS home so a polluted `HOME` env var can never
 * redirect the file into a protected directory.
 * @returns the root directory for plugin-owned data.
 */
function dataRoot(): string {
  const dshHome = process.env.DSH_HOME?.trim()
  return dshHome !== undefined && dshHome.length > 0 ? dshHome : join(homedir(), '.dsh')
}

/** Render any thrown value as a message. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Type guard for one cookie entry read back from the snapshot file. */
function isStoredCookie(value: unknown): value is StoredCookie {
  if (value === null || typeof value !== 'object') return false
  const cookie = value as Record<string, unknown>
  return typeof cookie.name === 'string' && typeof cookie.value === 'string' && typeof cookie.domain === 'string'
    && (typeof cookie.path === 'string' || cookie.path === undefined)
    && (typeof cookie.secure === 'boolean' || cookie.secure === undefined)
    && (typeof cookie.httpOnly === 'boolean' || cookie.httpOnly === undefined)
}

/**
 * Only cookies the snapshot is allowed to carry: official chat domains and
 * never HttpOnly ones. The Electron cookie jar can hold every site the reader
 * visited; this is the boundary the market review asked for, enforced on both
 * the write and the read side.
 */
function sanitizeCookies(cookies: readonly StoredCookie[]): StoredCookie[] {
  return cookies.filter(cookie =>
    isOfficialCookieDomain(cookie.domain) && cookie.httpOnly !== true)
}

/** Type guard for one `[key, value]` storage entry from the guest. */
function isStorageEntry(value: unknown): value is [string, string] {
  if (!Array.isArray(value) || value.length !== 2) return false
  return typeof value[0] === 'string' && typeof value[1] === 'string'
}

/**
 * Adopt the pre-rename saved login when the current path has none.
 *
 * The website login is the one piece of state here a reader cannot cheaply
 * recreate, so a rename must not strand it under the old directory. The copy
 * keeps the legacy file in place for a downgrade; it runs only when the current
 * snapshot is absent, so a newer login is never shadowed.
 * @returns whether a legacy snapshot was adopted.
 */
export function adoptLegacySessionFile(): boolean {
  const current = sessionFile()
  const legacy = legacySessionFile()
  if (current === legacy || existsSync(current) || !existsSync(legacy)) return false
  try {
    mkdirSync(dirname(current), { recursive: true })
    copyFileSync(legacy, current)
    try { chmodSync(current, 0o600) } catch { /* mode is best effort on Windows */ }
    return true
  } catch { return false }
}

/**
 * Read the saved snapshot.
 * @param file - snapshot path.
 * @returns the snapshot, or null when there is nothing usable on disk.
 */
export function readSnapshot(file: string): SessionSnapshot | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'))
    if (parsed === null || typeof parsed !== 'object') return null
    const record = parsed as Record<string, unknown>
    const cookies = sanitizeCookies(Array.isArray(record.cookies) ? record.cookies.filter(isStoredCookie) : [])
    const storage = Array.isArray(record.storage) ? record.storage.filter(isStorageEntry) : []
    return {
      version: 1,
      savedAt: typeof record.savedAt === 'string' ? record.savedAt : '',
      cookies,
      storage,
      cookie: typeof record.cookie === 'string' ? record.cookie : '',
    }
  } catch { return null }
}

/** True when a snapshot actually carries something a login could live in. */
function carriesLogin(snapshot: SessionSnapshot | null): snapshot is SessionSnapshot {
  return snapshot !== null && (snapshot.storage.length > 0 || snapshot.cookie !== '')
}

/** The one-generation-backup path beside a snapshot. */
export function backupFile(file: string): string { return `${file}.bak` }

/**
 * Read the snapshot the guest should start from, preferring the live one.
 *
 * The backup only answers when the live file carries nothing usable, so it can
 * never shadow a newer login 鈥?it exists so that one bad save (an empty or
 * signed-out page recorded over a good snapshot) is recoverable.
 * @param file - snapshot path.
 * @returns the snapshot to restore, or null when neither file holds one.
 */
export function readRestorableSnapshot(file: string): SessionSnapshot | null {
  const live = readSnapshot(file)
  if (carriesLogin(live)) return live
  const backup = readSnapshot(backupFile(file))
  return carriesLogin(backup) ? backup : live
}

/**
 * Write the snapshot atomically, user-private, so a crash cannot truncate it.
 *
 * The previous generation is copied aside first, and only when its content
 * differs: repeated identical saves (a signed-out page recorded on every timer
 * tick) must not push the last good login out of the backup slot.
 * @param file - snapshot path.
 * @param snapshot - the snapshot to persist.
 */
export function writeSnapshot(file: string, snapshot: SessionSnapshot): void {
  mkdirSync(dirname(file), { recursive: true })
  const previous = readSnapshot(file)
  if (carriesLogin(previous) && (previous.cookie !== snapshot.cookie
    || JSON.stringify(previous.storage) !== JSON.stringify(snapshot.storage))) {
    try { copyFileSync(file, backupFile(file)) } catch { /* a missing backup is not worth failing the save */ }
  }
  const temp = `${file}.tmp`
  writeFileSync(temp, `${JSON.stringify(snapshot, null, 2)}\n`, { mode: 0o600 })
  renameSync(temp, file)
}

/**
 * Copy saved cookies onto a partition's session.
 * @param cookies - `session.cookies` of the live partition.
 * @param snapshot - a snapshot from {@link readSnapshot}.
 * @returns how many cookies the session accepted.
 */
export async function restoreCookies(cookies: ElectronSessionLike['cookies'], snapshot: SessionSnapshot): Promise<number> {
  let restored = 0
  for (const cookie of sanitizeCookies(snapshot.cookies)) {
    const domain = cookie.domain
    if (domain === '') continue
    const path = cookie.path !== '' ? cookie.path : '/'
    const details: {
      url: string
      name: string
      value: string
      domain: string
      path: string
      secure: boolean
      httpOnly: boolean
      expirationDate?: number
      sameSite?: string
    } = {
      url: `${cookie.secure ? 'https' : 'http'}://${domain.replace(/^\./, '')}${path}`,
      name: cookie.name,
      value: cookie.value,
      domain,
      path,
      secure: cookie.secure === true,
      httpOnly: cookie.httpOnly === true,
    }
    if (typeof cookie.expirationDate === 'number') details.expirationDate = cookie.expirationDate
    if (typeof cookie.sameSite === 'string') details.sameSite = cookie.sameSite
    // Sequential restore keeps ordering deterministic and each cookie isolated:
    // one refusal must not drop the rest of the snapshot.
    try {
      // oxlint-disable-next-line no-await-in-loop
      await cookies.set(details)
      restored += 1
    } catch {
      // A cookie the running Electron refuses (bad domain, expired, 鈥? is not
      // worth failing the whole restore for.
    }
  }
  return restored
}

/**
 * Serialize a partition's cookies, HttpOnly ones included.
 * @param cookies - `session.cookies` of the live partition.
 * @returns plain objects safe to write to disk.
 */
export async function captureCookies(cookies: ElectronSessionLike['cookies']): Promise<StoredCookie[]> {
  // Ask only for the official site's jar entries; the partition can hold other
  // origins (an embedded link, a sign-in redirect), and none of them belong in
  // this snapshot.
  const list = await cookies.get({ url: `${OFFICIAL_ORIGIN}/` })
  return sanitizeCookies(list).map(cookie => {
    const stored: StoredCookie = {
      name: cookie.name,
      value: cookie.value,
      domain: cookie.domain,
      path: cookie.path,
      secure: cookie.secure === true,
      httpOnly: cookie.httpOnly === true,
    }
    if (typeof cookie.expirationDate === 'number') stored.expirationDate = cookie.expirationDate
    if (typeof cookie.sameSite === 'string') stored.sameSite = cookie.sameSite
    return stored
  })
}

/**
 * The live session of a guest partition, through the Electron main process.
 * @param partition - the partition name the shell issued for the lease.
 * @returns the Electron session.
 * @throws when this process cannot reach Electron or refuses the partition.
 */
export async function partitionSession(partition: string): Promise<ElectronSessionLike> {
  if (!GUEST_PARTITION.test(partition)) throw new Error('dsh-webchat-bridge-plus: not a browser-guest partition')
  const electron = await electronApi()
  if (electron.session === undefined) throw new Error('dsh-webchat-bridge-plus: this process exposes no Electron session API')
  return electron.session.fromPartition(partition)
}

/**
 * Load Electron lazily, two ways. A plugin that cannot reach it must still
 * load, so failures stay inside the call.
 *
 * The ESM import is tried first because it is the honest form; the harness's
 * loader resolves bare specifiers itself and does not always hand `electron`
 * to Electron's own resolver, so a CommonJS require 鈥?which Electron serves
 * natively 鈥?is the fallback.
 * @returns the Electron module.
 * @throws with every probe failure joined, when neither path yields Electron.
 */
export async function electronApi(): Promise<ElectronLike> {
  if (electronLoader !== null) return electronLoader()
  // Electron's ESM namespace can carry the real API under `default` when its
  // named exports are not statically detectable, so both forms are accepted.
  const usable = (mod: unknown): ElectronLike | undefined => {
    if (mod === null || typeof mod !== 'object') return undefined
    const record = mod as Record<string, unknown>
    if (record.session !== undefined || record.webContents !== undefined || record.BrowserWindow !== undefined) return mod as ElectronLike
    const inner = record.default
    if (inner !== null && typeof inner === 'object') {
      const innerRecord = inner as Record<string, unknown>
      if (innerRecord.session !== undefined || innerRecord.webContents !== undefined || innerRecord.BrowserWindow !== undefined) {
        return inner as ElectronLike
      }
    }
    return undefined
  }
  const failures: string[] = []
  try {
    // A variable specifier keeps TypeScript from statically resolving `electron`
    // (the module has no published type declarations in this project).
    const specifier = 'electron'
    const fromImport = usable(await import(specifier))
    if (fromImport !== undefined) return fromImport
    failures.push('esm import resolved but exposed neither session nor webContents nor BrowserWindow')
  } catch (error) {
    failures.push(`esm import failed: ${messageOf(error)}`)
  }
  try {
    const fromRequire = usable(requireHere('electron'))
    if (fromRequire !== undefined) return fromRequire
    failures.push('cjs require resolved but exposed neither session nor webContents nor BrowserWindow')
  } catch (error) {
    failures.push(`cjs require failed: ${messageOf(error)}`)
  }
  throw new Error(failures.join(' | '))
}

/** Answer a request whose DSH host session could not be verified. */
function refuseHostSession(res: Parameters<WebServerRoute['handler']>[1], status: number): void {
  writeJson(res, status, { ok: false, error: 'dsh-webchat-bridge-plus: host session cannot be verified' })
}

/** Register the session bind/restore/save/clear routes on the Host web server. */
export function applyGuestSessionHost(ctx: Context): void {
  const webServer = ctx.get('webServer')
  if (webServer === undefined || typeof webServer.register !== 'function') return
  // The shell mints a fresh partition + lease for this host session's guest.
  // The authenticated client announces that pair once; every snapshot operation
  // must then prove it belongs to the same host session and that bound guest.
  // The binding stays in memory for this host run and is never persisted.
  const bindings = new Map<string, { lease: string; partition: string }>()
  const connection = ctx.get('connection')
  const guestOwned = (key: string, partition: string, lease: string): boolean => {
    const bound = bindings.get(key)
    return bound !== undefined && bound.partition === partition && bound.lease === lease
  }
  const routes: WebServerRoute[] = [
    {
      kind: 'exact',
      path: BROWSER_API.sessionBind,
      auth: 'required',
      handler: async (req, res, peer) => {
        if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }); res.end(); return }
        if (!loopbackGuard(req, res)) return
        const host = verifyHostSession(connection, req, peer)
        if (!host.ok) { refuseHostSession(res, host.status); return }
        const body: Record<string, unknown> = await readJson(req).catch(() => ({}))
        const partition = asString(body.partition) ?? ''
        if (!GUEST_PARTITION.test(partition)) {
          writeJson(res, 400, { ok: false, error: 'dsh-webchat-bridge-plus: not a browser-guest partition' })
          return
        }
        const lease = asString(body.lease) ?? ''
        if (!GUEST_LEASE.test(lease)) {
          writeJson(res, 400, { ok: false, error: 'dsh-webchat-bridge-plus: not a browser-guest lease' })
          return
        }
        const previous = bindings.get(host.key)
        bindings.set(host.key, { lease, partition })
        if (previous === undefined && host.peer?.signal?.addEventListener !== undefined) {
          host.peer.signal.addEventListener('abort', () => { bindings.delete(host.key) }, { once: true })
        }
        writeJson(res, 200, { ok: true })
      },
    },
    {
      kind: 'exact',
      path: BROWSER_API.sessionRestore,
      auth: 'required',
      handler: async (req, res, peer) => {
        if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }); res.end(); return }
        if (!loopbackGuard(req, res)) return
        const host = verifyHostSession(connection, req, peer)
        if (!host.ok) { refuseHostSession(res, host.status); return }
        const body: Record<string, unknown> = await readJson(req).catch(() => ({}))
        const partition = asString(body.partition) ?? ''
        // Validate before anything else: this half must never touch a session the
        // shell did not hand out for a browser guest.
        if (!GUEST_PARTITION.test(partition)) {
          writeJson(res, 400, { ok: false, error: 'dsh-webchat-bridge-plus: not a browser-guest partition' })
          return
        }
        const lease = asString(body.lease) ?? ''
        if (!GUEST_LEASE.test(lease)) {
          writeJson(res, 400, { ok: false, error: 'dsh-webchat-bridge-plus: not a browser-guest lease' })
          return
        }
        if (!guestOwned(host.key, partition, lease)) {
          writeJson(res, 403, { ok: false, error: 'dsh-webchat-bridge-plus: guest partition is not owned by this host session' })
          return
        }
        // No login snapshot is handed back without the reader's explicit consent.
        // An empty answer keeps the panel's shape stable and leaves the saved
        // snapshot on disk untouched.
        if (body.consent !== true) {
          writeJson(res, 200, { ok: false, error: 'dsh-webchat-bridge-plus: login consent required', cookies: 0, storage: [], cookie: '', savedAt: '' })
          return
        }
        // Adopt a pre-rename login on this first read, so a reader who upgrades
        // does not have to sign in to the website again.
        adoptLegacySessionFile()
        const snapshot = readRestorableSnapshot(sessionFile())
        if (snapshot === null) {
          writeJson(res, 200, { ok: true, cookies: 0, storage: [], cookie: '', savedAt: '' })
          return
        }
        let restored = 0
        let error = ''
        try {
          const session = await partitionSession(partition)
          restored = await restoreCookies(session.cookies, snapshot)
        } catch (failure) {
          // Without a session API the partition's own cookies cannot come back,
          // but the guest still gets the storage the login lives in and its own
          // cookie string. `ok` reports this half only: the payload below is
          // complete, and the client must use it either way.
          error = messageOf(failure)
        }
        const response: SessionRestoreResponse = {
          ok: error === '',
          error,
          cookies: restored,
          storage: snapshot.storage,
          cookie: snapshot.cookie,
          savedAt: snapshot.savedAt,
        }
        writeJson(res, 200, response)
      },
    },
    {
      kind: 'exact',
      path: BROWSER_API.sessionClear,
      auth: 'required',
      handler: async (req, res, peer) => {
        if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }); res.end(); return }
        if (!loopbackGuard(req, res)) return
        const host = verifyHostSession(connection, req, peer)
        if (!host.ok) { refuseHostSession(res, host.status); return }
        const body: Record<string, unknown> = await readJson(req).catch(() => ({}))
        const partition = asString(body.partition) ?? ''
        if (!GUEST_PARTITION.test(partition)) {
          writeJson(res, 400, { ok: false, error: 'dsh-webchat-bridge-plus: not a browser-guest partition' })
          return
        }
        const lease = asString(body.lease) ?? ''
        if (!GUEST_LEASE.test(lease)) {
          writeJson(res, 400, { ok: false, error: 'dsh-webchat-bridge-plus: not a browser-guest lease' })
          return
        }
        if (!guestOwned(host.key, partition, lease)) {
          writeJson(res, 403, { ok: false, error: 'dsh-webchat-bridge-plus: guest partition is not owned by this host session' })
          return
        }
        // Unchecking "save login state" must take effect now, not on the next
        // launch: both the live snapshot and its backup go away before the
        // reader leaves the panel. Deleting a missing file is not an error.
        const target = sessionFile()
        rmSync(target, { force: true })
        rmSync(backupFile(target), { force: true })
        writeJson(res, 200, { ok: true, cleared: true })
      },
    },
    {
      kind: 'exact',
      path: BROWSER_API.sessionSave,
      auth: 'required',
      handler: async (req, res, peer) => {
        if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }); res.end(); return }
        if (!loopbackGuard(req, res)) return
        const host = verifyHostSession(connection, req, peer)
        if (!host.ok) { refuseHostSession(res, host.status); return }
        const body: Record<string, unknown> = await readJson(req).catch(() => ({}))
        const partition = asString(body.partition) ?? ''
        if (!GUEST_PARTITION.test(partition)) {
          writeJson(res, 400, { ok: false, error: 'dsh-webchat-bridge-plus: not a browser-guest partition' })
          return
        }
        const lease = asString(body.lease) ?? ''
        if (!GUEST_LEASE.test(lease)) {
          writeJson(res, 400, { ok: false, error: 'dsh-webchat-bridge-plus: not a browser-guest lease' })
          return
        }
        if (!guestOwned(host.key, partition, lease)) {
          writeJson(res, 403, { ok: false, error: 'dsh-webchat-bridge-plus: guest partition is not owned by this host session' })
          return
        }
        // Persisting a login needs the reader's explicit consent. Without it the
        // previous snapshot is left exactly as it was.
        if (body.consent !== true) {
          writeJson(res, 200, { ok: false, cookies: 0, storage: 0, cookie: false, error: 'dsh-webchat-bridge-plus: login consent required' })
          return
        }
        // The handover must come from the official site document: a different
        // origin is refused before anything is read or written.
        const origin = asString(body.origin) ?? ''
        if (origin !== OFFICIAL_ORIGIN) {
          writeJson(res, 400, { ok: false, cookies: 0, storage: 0, cookie: false, error: 'dsh-webchat-bridge-plus: unsupported origin' })
          return
        }
        const file = sessionFile()
        const previous = readSnapshot(file)
        // A save without site storage (the unload beacon) must not erase what an
        // earlier save captured.
        const storage = Array.isArray(body.storage) ? body.storage.filter(isStorageEntry) : (previous?.storage ?? [])
        const cookie = asString(body.cookie) ?? (previous?.cookie ?? '')
        // The snapshot is written even when this process cannot reach Electron:
        // site storage and the page's own cookie string are carried by the guest
        // and are still worth keeping.
        let cookies: StoredCookie[] = []
        let error = ''
        try {
          const session = await partitionSession(partition)
          cookies = await captureCookies(session.cookies)
        } catch (failure) {
          error = messageOf(failure)
        }
        writeSnapshot(file, { version: 1, savedAt: new Date().toISOString(), cookies, storage, cookie })
        const response: SessionSaveResponse = {
          ok: true,
          cookies: cookies.length,
          storage: storage.length,
          cookie: cookie !== '',
          error,
        }
        writeJson(res, 200, response)
      },
    },
  ]
  ctx.effect(() => {
    const disposers = routes.map(route => webServer.register(route))
    return () => {
      for (const dispose of disposers) dispose()
      bindings.clear()
    }
  }, 'dsh-webchat-bridge-plus: guest session routes')
}
