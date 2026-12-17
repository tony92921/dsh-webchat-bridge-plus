/**
 * Renderer-side owner of the native browser guest.
 *
 * Mounts ONE real `<webview>` through the shell's browser bridge and keeps it
 * alive in a document-root container across panel mounts — the same channel and
 * lifecycle the built-in side-card browser uses. A real guest means a real
 * input path: keystrokes (including Chinese IME composition) land directly in
 * the page, and what the panel shows is the page itself, not JPEG screencast
 * frames.
 *
 * The plugin's host half runs in the harness utility process, which has no
 * Electron main-process access (unlike the Playwright era, nothing out there
 * can resolve this guest's `webContents`). The element is therefore the only
 * channel to the page: the panel's own state, its DOM readers and its session
 * snapshot all run through `element.executeJavaScript`, exactly as the shell's
 * sidebar browser drives its guest.
 *
 * The guest's partition is process-lifetime by construction: the shell mints
 * `dsh-sidebar-browser-<uuid>` per workspace, per run, and its
 * `will-attach-webview` check refuses any partition but that lease's own, so no
 * `persist:` partition and no disk-persisted cookie jar is reachable from here.
 * The saved login therefore has to be carried by the plugin: the host half
 * snapshots the page's site storage and its `document.cookie` string, and this
 * half writes them back into the first document that really is on the official
 * origin — the guest boots on `about:blank#lease`, whose opaque origin would
 * swallow a write — and then reloads so the page boots already signed in.
 *
 * A snapshot write is deliberately conservative: while the saved login has not
 * been put back, and whenever the guest sits on the site's own sign-in surface,
 * the page never overwrites what is on disk. Without that rule one restart that
 * failed to restore (or one visit to the signed-in-less page) records "signed
 * out" as the saved session and the login is gone for good.
 *
 * Design and code follow `@jaychang1989/dsh-webchat` (Apache-2.0, see
 * `THIRD_PARTY_NOTICES.md`).
 */

import type { CapabilityStatus } from '../shared/contracts'
import { errCode, ok, type ArchiveError, type Result } from '../shared/errors'
import { acceptedUrl, BROWSER_API, DEEPSEEK_WEB_URL, OFFICIAL_ORIGIN } from '../shared/browser-protocol'
import { readLoginConsent, writeLoginConsent } from '../storage/login-consent'

/** Storage identity: one guest partition per identity, per app run. */
const STORAGE_IDENTITY = 'dsh-webchat-bridge-plus'
/**
 * How often the guest's own storage is snapshotted while it is open. Kept
 * short so a login recorded only in site storage is on disk before a quick
 * restart, even when no navigation event (the other save trigger) fired for it.
 */
const SAVE_INTERVAL_MS = 5000
/** How many transient write-back failures still get a retry before giving up. */
const MAX_RESTORE_ATTEMPTS = 3
/** Attribute marking the document-root container that keeps the guest alive. */
const CONTAINER_ATTR = 'data-dsh-webchat-bridge-plus="guest"'
/** How long the shell may take to approve the attach before the panel reports it. */
const ATTACH_TIMEOUT_MS = 15000
/** Upper bound for one host session call (never blocks the panel). */
const SESSION_TIMEOUT_MS = 5000
/**
 * Upper bound for one guest script that is not a capture scroll walk.
 *
 * A capture passes its own budget (see `captureCurrent`), because its cost is
 * proportional to the conversation length and a fixed ceiling is exactly what
 * made a long conversation fail with a timeout.
 */
const EXECUTE_TIMEOUT_MS = 65000
/** How often the element is re-read while the panel is mounted (safety net). */
const RECONCILE_INTERVAL_MS = 1000
/** How long a requested navigation may keep the panel from reporting the old page. */
const NAVIGATION_GUARD_MS = 8000

/** How far the saved login has come in this run. */
type RestoreState =
  /** Nothing saved (or nothing usable): the page's own state is authoritative. */
  | 'none'
  /** A saved login is waiting for the first document on the official origin. */
  | 'pending'
  /** The saved login is being written into that document. */
  | 'restoring'
  /** The saved login is in the page. */
  | 'done'
  /** The write was refused; the saved login stays on disk, untouched. */
  | 'failed'

/** Panel-visible guest lifecycle, mirrored from the element's own events. */
export type GuestPhase = 'idle' | 'starting' | 'loading' | 'ready' | 'error'

/** One immutable view of the guest, safe to hand to React. */
export interface GuestSnapshot {
  phase: GuestPhase
  url: string
  title: string
  /** The element's own URL report; '' while the guest has not committed a page. */
  rawUrl: string
  /** Bumped on every committed navigation so readers can detect page changes. */
  revision: number
  /** How many saved entries the guest wrote back before this run's first page. */
  restoredEntries: number
  /** True when the saved login could not be written back (saves are held off). */
  restoreFailed: boolean
  /** True while the guest sits on the site's sign-in page. */
  needsLogin?: boolean
  /**
   * Whether the reader allows their website login to be persisted on this
   * machine. False (the default) means the guest neither reads its storage for
   * a snapshot nor asks the host to hand a saved login back.
   */
  loginConsent: boolean
  error?: ArchiveError
}

/** A reservation the shell's browser bridge hands out. */
interface BridgeReservation {
  lease: string
  partition: string
}

/**
 * The shell's browser bridge, when this renderer is the desktop primary frame.
 *
 * See {@link GuestOpenRequest} for the payload {@link BrowserBridge.onOpenRequested}
 * delivers.
 */
interface BrowserBridge {
  acquire(identity: string): Promise<BridgeReservation>
  release?(lease: string): void
  /**
   * Subscribe to link activations the guest asked to open in a new window.
   *
   * The webview carries `allowpopups`, so the main process accepts such a
   * request, screens it, and forwards the URL here — but only to a subscriber.
   * With none, the request goes nowhere and the click silently does nothing,
   * which is exactly how this presented. This is the same public channel the
   * shell's own browser uses.
   */
  onOpenRequested?(lease: string, listener: (url: GuestOpenRequest['url']) => void): () => void
}

/** The webview element surface the guest code drives. */
interface WebviewElement extends HTMLElement {
  setUserAgent(userAgent: string): void
  loadURL(url: string): Promise<void>
  reload(): void
  getURL(): string
  getTitle(): string
  isLoading(): boolean
  executeJavaScript(code: string): Promise<unknown>
}

/** One navigation event as the renderer delivers it. */
interface GuestNavigationEvent {
  isMainFrame?: boolean
  errorCode?: number
}

/**
 * One link activation the guest asked to open in a new window.
 *
 * The site's citation chips are `window.open` / `target="_blank"` links, which
 * is why the webview carries `allowpopups`. Main screens the URL and forwards it
 * through the bridge below rather than opening a window itself; with no
 * subscriber the request went nowhere and the click looked dead.
 */
interface GuestOpenRequest {
  lease: string
  url: string
}

/** One persistent guest record; lives for the whole app run. */
interface GuestRecord {
  lease: string
  partition: string
  element: WebviewElement
  container: HTMLElement
  onUnload: () => void
  timer: ReturnType<typeof setInterval>
}

/** Storage the guest page can hand back and the host applies before navigation. */
interface GuestState {
  storage: [string, string][]
  cookie: string
}

export interface NativeGuest {
  readonly capability: CapabilityStatus
  /** Last acquisition/creation failure detail; '' when all is well. */
  readonly failure: string
  /** Resolves once the shell has attached the guest; rejects with a stable code. */
  ready(): Promise<Result<undefined>>
  mount(host: HTMLElement): () => void
  open(url: string): Result<undefined>
  reload(): void
  /** Record the reader's choice about persisting their website login. */
  setLoginConsent(consented: boolean): void
  dispose(): void
  /** Current guest view; the panel mirrors it through {@link subscribe}. */
  snapshot(): GuestSnapshot
  subscribe(listener: () => void): () => void
  /** Run one of the plugin's own reader scripts in the guest page. */
  execute(script: string, timeoutMs?: number): Promise<Result<unknown>>
}

/** Render any thrown value as a message. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Type guard for one `[key, value]` storage entry. */
function isStorageEntry(value: unknown): value is [string, string] {
  if (!Array.isArray(value) || value.length !== 2) return false
  return typeof value[0] === 'string' && typeof value[1] === 'string'
}

/** True when the guest sits on the site's own sign-in surface. */
function isSignIn(url: string): boolean {
  try { return new URL(url).pathname.startsWith('/sign_in') } catch { return false }
}

/** The shell's browser bridge, validated exactly like the reference plugin. */
function bridgeOf(global: unknown): BrowserBridge | undefined {
  if (global === null || typeof global !== 'object') return undefined
  const carrier = (global as Record<string, unknown>).dshDesktop
  if (carrier === null || typeof carrier !== 'object') return undefined
  const record = carrier as Record<string, unknown>
  if (record.protocolVersion !== 1) return undefined
  const browser = record.browser
  if (browser === null || typeof browser !== 'object') return undefined
  if (typeof (browser as Record<string, unknown>).acquire !== 'function') return undefined
  return browser as BrowserBridge
}

/**
 * A plain Chrome user agent for the guest, derived from this renderer's own so
 * the Chrome major version stays truthful. chat.deepseek.com greets an
 * `electron` token in the user agent with an "Abnormal usage environment"
 * dialog; not advertising Electron keeps the page clean.
 * @returns a Chrome user agent, or '' when this renderer reports none.
 */
function cleanUserAgent(): string {
  const ua = typeof navigator === 'object' && typeof navigator.userAgent === 'string' ? navigator.userAgent : ''
  const platform = (/^Mozilla\/5\.0 \([^)]*\)/.exec(ua) ?? [])[0]
  const chrome = (/Chrome\/([0-9]+)/.exec(ua) ?? [])[1]
  if (platform === undefined || chrome === undefined) return ''
  return `${platform} AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chrome}.0.0.0 Safari/537.36`
}

/** Read everything the guest page itself can reach: its storage and cookie string. */
function readGuestStateScript(): string {
  return 'JSON.stringify({ storage: Object.keys(localStorage).map(function (key) { return [key, localStorage.getItem(key)] }), cookie: document.cookie })'
}

/**
 * Write a guest state back into the page.
 *
 * The result counts the two halves separately because they can fail
 * independently: a document that rejects `localStorage` while still accepting
 * `document.cookie` must not look like a successful restore, or the panel would
 * boot signed out and the snapshot timer would record that page over the login.
 * @param state - the saved storage entries and cookie string.
 * @returns a script whose value is `{ storage, cookie }`, how many entries of
 * each half the page accepted. `storage: 0` while entries were there to write
 * means the document refused them (an opaque or storage-blocked origin), and
 * the caller must not treat that as a restored login.
 */
function writeGuestStateScript(state: GuestState): string {
  return '(function () { var state = ' + JSON.stringify(state) + ';'
    + ' var storageCount = 0; var cookieCount = 0;'
    + ' var entries = Array.isArray(state.storage) ? state.storage : [];'
    + ' for (var i = 0; i < entries.length; i++) { try { localStorage.setItem(entries[i][0], entries[i][1]); storageCount++ } catch (error) {} }'
    + ' if (typeof state.cookie === "string" && state.cookie !== "") {'
    + ' var parts = state.cookie.split("; ");'
    + ' for (var j = 0; j < parts.length; j++) {'
    + ' var pair = parts[j];'
    + ' if (pair.indexOf("=") === -1) continue;'
    + ' try { document.cookie = pair + "; path=/"; cookieCount++ } catch (error) {}'
    + ' } }'
    + ' return { storage: storageCount, cookie: cookieCount } })()'
}

/**
 * Read the per-half counts the write-back script returned.
 * @param raw - the value the guest document answered with.
 * @returns the counts, or null when the answer proves nothing about the write
 * (a shell that did not run the script, or a document that refused to reply).
 */
function readAppliedCounts(raw: unknown): { storage: number; cookie: number } | null {
  if (raw === null || typeof raw !== 'object') return null
  const record = raw as Record<string, unknown>
  const storage = record.storage
  const cookie = record.cookie
  if (typeof storage !== 'number' || typeof cookie !== 'number') return null
  return { storage, cookie }
}

/** A guest call that ran out of its time budget. */
class GuestTimeoutError extends Error {
  constructor(ms: number) {
    super(`guest call timed out after ${ms}ms`)
    this.name = 'GuestTimeoutError'
  }
}

/** Reject a guest promise that does not settle in time. */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => { reject(new GuestTimeoutError(ms)) }, ms)
    promise.then(
      value => { clearTimeout(timer); resolve(value) },
      (error: unknown) => { clearTimeout(timer); reject(error instanceof Error ? error : new Error(messageOf(error))) },
    )
  })
}

class NativeGuestImpl implements NativeGuest {
  private readonly bridge: BrowserBridge | undefined
  private guest: GuestRecord | undefined
  private acquiring: Promise<void> | undefined
  private failureDetail = ''
  private host: HTMLElement | undefined
  private reposition: (() => void) | undefined
  private observer: ResizeObserver | undefined
  private disposed = false
  private attached = false
  private pendingUrl: string = DEEPSEEK_WEB_URL
  /** The page the element has actually committed (unlike a requested URL). */
  private committedUrl = ''
  /** Requested navigation the element has not visibly performed yet. */
  private navPending = ''
  private navPendingUntil = 0
  private navSawLoading = false
  private reconcileTimer: ReturnType<typeof setInterval> | undefined
  /** The saved login waiting for (or being written into) the live document. */
  /** The most recent snapshot write, awaited before clearing saved login data. */
  private saving: Promise<void> = Promise.resolve()
  /** A clear requested before the guest had a lease to present; retried once it does. */
  private clearPending = false
  /** Whether this host session accepted the guest's lease+partition binding. */
  private sessionBound = false
  private pendingRestore: GuestState | undefined
  private restoreState: RestoreState = 'none'
  /** Transient write-back failures seen so far; bounds a retry loop. */
  private restoreAttempts = 0
  private state: GuestSnapshot = {
    phase: 'idle', url: DEEPSEEK_WEB_URL, title: '', rawUrl: '', revision: 0, restoredEntries: 0, restoreFailed: false,
    loginConsent: readLoginConsent(),
  }
  private readonly listeners = new Set<() => void>()
  private attachWaiters: ((attached: boolean) => void)[] = []
  /** Unsubscribes the shell's new-window forwarding for the live guest. */
  private offOpenRequested: (() => void) | undefined

  constructor() {
    this.bridge = bridgeOf(globalThis)
  }

  get capability(): CapabilityStatus {
    return this.bridge !== undefined
      ? { state: 'available', noteKey: 'capability.webCarrier.desktop' }
      : { state: 'unavailable', code: 'DESKTOP_REQUIRED', noteKey: 'capability.webCarrier.desktopRequired' }
  }

  get failure(): string { return this.failureDetail }

  snapshot(): GuestSnapshot { return { ...this.state } }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  ready(): Promise<Result<undefined>> {
    if (this.disposed || this.bridge === undefined) {
      return Promise.resolve(errCode('DESKTOP_REQUIRED', 'Desktop browser bridge unavailable'))
    }
    return this.ensureGuest().then(() => {
      if (this.guest === undefined) {
        return this.attachFailure(this.failureDetail === '' ? 'the desktop browser guest could not be created' : this.failureDetail)
      }
      if (this.attached) return ok(undefined)
      return this.waitForAttach(ATTACH_TIMEOUT_MS).then(attached => attached
        ? ok(undefined)
        : this.attachFailure(this.failureDetail === '' ? 'the desktop shell did not attach the browser guest' : this.failureDetail))
    })
  }

  /** Record an acquisition/attach failure in the snapshot and report it. */
  private attachFailure(message: string): Result<undefined> {
    if (this.failureDetail === '') this.failureDetail = message
    this.setState(this.base({ phase: 'error', error: errCode('WEB_LOAD_FAILED', message).error }))
    return errCode('WEB_LOAD_FAILED', message)
  }

  /** Resolve once the shell approves the attach, or false when it never does. */
  private waitForAttach(timeoutMs: number): Promise<boolean> {
    if (this.attached) return Promise.resolve(true)
    return new Promise<boolean>(resolve => {
      const settle = (attached: boolean): void => { clearTimeout(timer); resolve(attached) }
      const timer = setTimeout(() => {
        this.attachWaiters = this.attachWaiters.filter(waiter => waiter !== settle)
        if (this.failureDetail === '') this.failureDetail = 'the desktop shell did not attach the browser guest'
        resolve(false)
      }, timeoutMs)
      this.attachWaiters.push(settle)
    })
  }

  private settleAttach(attached: boolean): void {
    const waiters = this.attachWaiters
    this.attachWaiters = []
    for (const waiter of waiters) waiter(attached)
  }

  /** Acquire the guest and create its webview, once per app run. */
  private ensureGuest(): Promise<void> {
    if (this.guest !== undefined || this.disposed || this.bridge === undefined) return Promise.resolve()
    if (this.acquiring !== undefined) return this.acquiring
    this.acquiring = (async () => {
      const bridge = this.bridge
      if (bridge === undefined) { this.failureDetail = 'Desktop browser bridge unavailable'; return }
      try {
        const reservation = await bridge.acquire(STORAGE_IDENTITY)
        if (reservation === null || typeof reservation !== 'object'
          || typeof reservation.lease !== 'string' || typeof reservation.partition !== 'string') {
          throw new Error('the desktop browser bridge returned no reservation')
        }
        if (this.disposed) return
        // Bind the reservation to this authenticated host session first; every
        // snapshot route verifies the same host session and lease/partition pair.
        const bound = await this.bindGuestSession(reservation.partition, reservation.lease)
        this.sessionBound = bound
        if (this.disposed) return
        const restored = bound ? await this.restoreGuestSession(reservation.partition, reservation.lease) : null
        // While the saved login has not been put back, nothing on the page may
        // be recorded: the freshly loaded page is signed out by definition, and
        // saving it would erase the very snapshot this run is about to restore.
        this.pendingRestore = restored ?? undefined
        this.restoreState = restored === null ? 'none' : 'pending'
        const element = document.createElement('webview') as unknown as WebviewElement
        element.className = 'dshcb-webview'
        element.dataset.sidebarBrowserFrame = 'webview'
        element.setAttribute('name', reservation.lease)
        element.setAttribute('partition', reservation.partition)
        element.setAttribute('allowpopups', '')
        element.setAttribute('src', `about:blank#${reservation.lease}`)
        const userAgent = cleanUserAgent()
        if (userAgent !== '') element.setAttribute('useragent', userAgent)

        let active = true
        element.addEventListener('dom-ready', () => {
          // Attach approved: the shell configured the guest and nothing has been
          // navigated yet, so this is the user agent the page actually loads with.
          active = true
          this.attached = true
          this.settleAttach(true)
          this.wire(element, () => active, () => { active = false })
          // The site opens citation sources in a new window; main forwards the
          // (already screened) URL here. Subscribing is what makes the click do
          // something — an unsubscribed request is dropped silently.
          this.offOpenRequested = bridge.onOpenRequested?.(reservation.lease, url => {
            if (!active) return
            this.openExternally(url)
          }) ?? undefined
          if (userAgent !== '') {
            try { element.setUserAgent(userAgent) } catch { /* boot page already loaded */ }
          }
          element.loadURL(this.pendingUrl).catch(error => { this.failureDetail = messageOf(error) })
          this.beginNavigation(this.pendingUrl)
          this.setState(this.base({ phase: 'loading' }))
        }, { once: true })

        // Storage can only be written while the document is on the site's own
        // origin — the guest boots on `about:blank#lease`, whose opaque origin
        // would swallow every write — so the write happens on the first
        // committed official-origin document (see {@link applyRestore}) and the
        // page is then asked to load once more, this time already signed in.
        // Until that settles, snapshots are skipped (see {@link mayPersist}).
        element.addEventListener('did-finish-load', () => {
          if (!this.mayPersist(this.guest)) return
          void this.saveGuestSession(true)
        })
        const onUnload = (): void => {
          // Last chance to keep the login; the host already holds the partition.
          try {
            if (this.state.loginConsent === true) {
              navigator.sendBeacon?.(BROWSER_API.sessionSave, JSON.stringify({
                partition: reservation.partition, lease: reservation.lease, origin: OFFICIAL_ORIGIN, consent: true,
              }))
            }
          } catch { /* going away */ }
        }
        window.addEventListener('beforeunload', onUnload)
        const container = this.container()
        // The shell approves an attach for a guest inside a rendered container.
        // Show and place the container first, exactly like the shell's own
        // browser presentation, so the guest never boots inside a hidden box.
        this.positionContainer(container)
        container.appendChild(element)
        this.guest = {
          lease: reservation.lease,
          partition: reservation.partition,
          element,
          container,
          onUnload,
          timer: setInterval(() => { void this.saveGuestSession(true) }, SAVE_INTERVAL_MS),
        }
        this.failureDetail = ''
        if (this.clearPending) void this.clearSavedSession()
      } catch (error) {
        this.failureDetail = messageOf(error)
        this.settleAttach(false)
      } finally {
        this.acquiring = undefined
      }
    })()
    return this.acquiring
  }

  /** Mirror the guest element's own navigation events into {@link GuestSnapshot}. */
  private wire(element: WebviewElement, isActive: () => boolean, deactivate: () => void): void {
    const currentUrl = (): string | undefined => {
      try { return acceptedUrl(element.getURL()) } catch { return undefined }
    }
    const commit = (): void => {
      if (!isActive()) return
      // The boot page (`about:blank#lease`) reports loads too; never call the
      // guest ready until it is really on the official origin.
      const url = currentUrl()
      if (url === undefined) return
      // The first committed official-origin document is where the saved login
      // belongs; the boot page above can never receive it.
      this.applyRestore(element)
      this.settleNavigation()
      // One document commits once, no matter how many events announce it.
      //
      // Electron fires `did-navigate` *and* `did-finish-load` for a single load, and
      // each used to count as its own commit. Two commits meant two revisions, so the
      // carrier reported the settled document twice — and the sidebar's listener
      // treats each report of a document it did not request as "the reader navigated,
      // re-read the list". One reload therefore read the page twice, expanding and
      // folding the website's sidebar each time: the double open-and-close the reader
      // kept reporting, arriving through a route that counting `resync` calls could
      // never reveal.
      //
      // The distinction that matters: a *requested* navigation must always report,
      // even when it lands back on the same URL — that is how the site refuses a
      // deleted conversation, and the sidebar needs to see it. Only an unrequested
      // repeat of the document already committed is silent, and `navPending` is
      // exactly the flag that says a request is outstanding.
      const repeat = url === this.committedUrl && this.navPending === ''
      this.committedUrl = url
      let title = ''
      try { title = element.getTitle().trim() } catch { title = '' }
      let raw = ''
      try { raw = element.getURL() } catch { raw = '' }
      if (repeat && this.state.phase === 'ready' && this.state.title === title
        && this.state.rawUrl === raw) return
      this.setState(this.base({ phase: 'ready', url, title, rawUrl: raw, revision: this.state.revision + 1 }))
    }
    element.addEventListener('did-start-navigation', event => {
      if ((event as GuestNavigationEvent).isMainFrame === false) return
      this.setState(this.base({ phase: 'loading' }))
    })
    element.addEventListener('did-navigate', event => {
      if ((event as GuestNavigationEvent).isMainFrame === false) return
      const url = currentUrl()
      if (url === undefined) {
        // The boot page (`about:blank#lease`) is expected; anything else
        // off-origin is a blocked attempt: record it and bounce back.
        let raw = ''
        try { raw = element.getURL() } catch { raw = '' }
        if (raw.startsWith('about:blank')) return
        this.settleNavigation()
        this.setState(this.base({ phase: 'error', rawUrl: raw, error: errCode('WEB_NAVIGATION_BLOCKED', 'guest left the supported origin').error }))
        void element.loadURL(this.state.url).catch(() => {})
        return
      }
      commit()
    })
    element.addEventListener('did-navigate-in-page', event => {
      if ((event as GuestNavigationEvent).isMainFrame === false) return
      commit()
      // An in-page login (no full navigation) rewrites site storage without a
      // did-finish-load, so record the page here as well.
      if (this.mayPersist(this.guest)) void this.saveGuestSession(true)
    })
    element.addEventListener('did-finish-load', () => { commit() })
    element.addEventListener('page-title-updated', event => {
      let title = ''
      try { title = element.getTitle() } catch { title = '' }
      const reported = (event as { title?: unknown }).title
      if (typeof reported === 'string' && reported !== '') title = reported
      // chat.deepseek.com greets an abnormal environment with a "Request
      // Blocked" page; treat it as a hard navigation failure.
      if (title.includes('Request Blocked')) {
        this.setState(this.base({ phase: 'error', title, error: errCode('WEB_NAVIGATION_BLOCKED', 'guest request was blocked').error }))
        return
      }
      this.setState(this.base({ title }))
    })
    element.addEventListener('did-fail-load', event => {
      const detail = event as GuestNavigationEvent
      if (detail.isMainFrame === false) return
      if (detail.errorCode === -3) return // ERR_ABORTED: superseded by another load
      this.setState(this.base({ phase: 'error', error: errCode('WEB_LOAD_FAILED', 'guest page failed to load').error }))
    })
    element.addEventListener('render-process-gone', () => {
      this.setState(this.base({ phase: 'error', error: errCode('WEB_LOAD_FAILED', 'guest renderer exited').error }))
    })
    element.addEventListener('destroyed', () => {
      deactivate()
      this.teardownGuest()
    })
  }

  /** Drop the record when the shell destroyed the guest (release, window navigation). */
  private teardownGuest(): void {
    const guest = this.guest
    if (guest === undefined || this.disposed) return
    this.guest = undefined
    this.attached = false
    this.committedUrl = ''
    this.pendingRestore = undefined
    this.restoreState = 'none'
    this.restoreAttempts = 0
    this.offOpenRequested?.()
    this.offOpenRequested = undefined
    this.settleNavigation()
    clearInterval(guest.timer)
    window.removeEventListener('beforeunload', guest.onUnload)
    guest.container.remove()
    this.settleAttach(false)
    this.setState(this.base({ phase: 'idle', revision: this.state.revision + 1 }))
  }

  /**
   * Open a link the guest asked to show in a new window.
   *
   * The guest's own popups are denied by the main process (`action: 'deny'`),
   * which forwards the URL here instead. Main has already screened it — http or
   * https, no credentials, not the application's own host — so this only has to
   * hand it to the opener.
   *
   * `window.open` is the mechanism on purpose: the desktop app installs a
   * `setWindowOpenHandler` on the main window that runs `shell.openExternal` for
   * http/https and denies everything else. The renderer has no direct access to
   * `shell`, so this call is the supported way to reach the system browser.
   */
  private openExternally(url: string): void {
    let target: URL
    try { target = new URL(url) } catch { return }
    // Re-check what main guarantees: never trust the string alone, and never
    // hand anything but a plain web address to the OS.
    if (target.protocol !== 'https:' && target.protocol !== 'http:') return
    if (target.username !== '' || target.password !== '') return
    // Read the opener off `window` at call time: a bare global would be captured
    // by the module scope and could not be substituted in a headless test.
    try { window.open(target.href, '_blank', 'noopener,noreferrer') } catch { /* opener unavailable */ }
  }

  /**
   * Announce the shell-issued guest reservation to the host session.
   *
   * The route also checks the authenticated host session itself; a false answer
   * means login persistence cannot be verified on this host and is left off.
   * @param partition - the guest partition the shell issued.
   * @param lease - the lease minted with that partition.
   * @returns whether the host accepted the binding.
   */
  private async bindGuestSession(partition: string, lease: string): Promise<boolean> {
    try {
      const response = await fetch(BROWSER_API.sessionBind, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ partition, lease }),
        signal: AbortSignal.timeout(SESSION_TIMEOUT_MS),
      })
      if (!response.ok) return false
      const payload: unknown = await response.json()
      return payload !== null && typeof payload === 'object' && (payload as Record<string, unknown>).ok === true
    } catch { return false }
  }

  /**
   * Ask the host for the saved session of this partition.
   *
   * `ok` describes the cookie half only, and the host can never restore cookies:
   * this plugin's host half runs in the harness utility process, which has no
   * Electron main-process access, so `ok` is `false` with an error on every real
   * run. The login itself travels in the site storage the guest handed over, so
   * the payload is used whenever it carries anything — gating it on `ok` is what
   * made every restart start signed out.
   * @param partition - the guest partition the shell issued.
   * @param lease - the lease the host session bound to that partition.
   * @returns the saved state, or null when there is nothing to put back.
   */
  private async restoreGuestSession(partition: string, lease: string): Promise<GuestState | null> {
    try {
      if (this.state.loginConsent !== true) return null
      const response = await fetch(BROWSER_API.sessionRestore, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ partition, lease, consent: true }),
        signal: AbortSignal.timeout(SESSION_TIMEOUT_MS),
      })
      const payload: unknown = await response.json()
      if (payload === null || typeof payload !== 'object') return null
      const record = payload as Record<string, unknown>
      const storage = Array.isArray(record.storage) ? record.storage.filter(isStorageEntry) : []
      const cookie = typeof record.cookie === 'string' ? record.cookie : ''
      if (storage.length === 0 && cookie === '') return null
      return { storage, cookie }
    } catch {
      // Deliberately silent. The reader is told through the panel: a restore that
      // did not apply reports `restoreFailed` and the loading note says so. A
      // console line here would be a diagnostic nobody reads, and this module runs
      // in the renderer where a stray log is the only thing the reader could find.
      return null
    }
  }

  /**
   * Put the saved login into the live document, once, and boot again with it.
   *
   * Called from every path that observes an official-origin commit, so the write
   * lands on the real page whichever event the shell happens to deliver. A write
   * the document refuses leaves the snapshot on disk untouched instead of
   * pretending the run starts signed out.
   * @param element - the guest element the write runs in.
   */
  private applyRestore(element: WebviewElement): void {
    const state = this.pendingRestore
    if (state === undefined || this.restoreState !== 'pending') return
    this.restoreState = 'restoring'
    Promise.resolve(element.executeJavaScript(writeGuestStateScript(state))).then(raw => {
      const applied = readAppliedCounts(raw)
      // A document that answered nothing usable (the shell did not run the
      // script, or the page navigated mid-write) is transient: the next
      // committed document can still take the login, so retry there. A document
      // that ran the script and accepted none of the storage is a real refusal,
      // and no retry can change it.
      if (applied === null) {
        this.retryRestore()
        return
      }
      // Only the storage half proves the login landed: an opaque origin or
      // blocked storage reports 0 there, and a document that accepts nothing but
      // cookies must not be mistaken for a restored session.
      if (state.storage.length > 0 && applied.storage === 0) {
        this.restoreState = 'failed'
        this.publishRestore(0, true)
        return
      }
      this.restoreAttempts = 0
      this.restoreState = 'done'
      this.publishRestore(applied.storage + applied.cookie, false)
      if (applied.storage > 0) {
        // The page's first load ran before the write, so only a fresh load shows
        // it signed in; the navigation it supersedes aborts harmlessly.
        element.reload()
        return
      }
      // Nothing but cookies went in: there is no signed-in page to reveal, and a
      // reload would only spend the load. Snapshots stay allowed either way.
    }, () => {
      this.retryRestore()
    })
  }

  /**
   * Step a transient write-back failure toward a retry, or settle it as failed.
   *
   * The first document on the official origin routinely redirects (a signed-out
   * visit bounces to the sign-in route), and a write racing that redirect comes
   * back with nothing. Treating that one answer as final is what left a run
   * permanently unable to record storage — including a login typed in right
   * after it.
   */
  private retryRestore(): void {
    this.restoreAttempts += 1
    if (this.restoreAttempts >= MAX_RESTORE_ATTEMPTS) {
      this.restoreState = 'failed'
      this.publishRestore(0, true)
      return
    }
    this.restoreState = 'pending'
  }

  /** Publish the restore outcome so the panel can report it while it loads. */
  private publishRestore(entries: number, failed: boolean): void {
    if (failed) this.failureDetail = 'the saved login could not be written into the guest page'
    this.setState(this.base({ restoredEntries: entries, restoreFailed: failed }))
  }

  /**
   * True when the live page may be recorded over the saved session.
   *
   * Two refusals, both of which have cost a login before: a run that has not put
   * the saved login back yet must not record the page it is looking at (that
   * page is signed out by definition), and a guest on the site's own sign-in
   * surface can only ever describe a signed-out session, so it never overwrites
   * what is on disk.
   * @param guest - the guest whose page would be recorded.
   * @returns whether a snapshot may be written.
   */
  private mayPersist(guest: GuestRecord | undefined): boolean {
    if (guest === undefined) return false
    // Without the reader's explicit consent the guest never opens the storage
    // reader at all, so no login data is ever handed to the host.
    if (this.state.loginConsent !== true) return false
    // A host that could not verify the bound guest gets no snapshots at all.
    if (!this.sessionBound) return false
    if (this.restoreState === 'pending' || this.restoreState === 'restoring' || this.restoreState === 'failed') return false
    try { return !isSignIn(guest.element.getURL()) } catch { return false }
  }

  /**
   * Ask the host to refresh the snapshot; `withState` ships the guest's own state.
   *
   * Tracked in {@link saving}: withdrawing consent has to wait for a save that is
   * already in flight before clearing the file, or that save would put the login
   * back after the reader removed it.
   */
  private saveGuestSession(withState: boolean, target?: GuestRecord): Promise<void> {
    const run = this.writeGuestSession(withState, target)
    this.saving = run.catch(() => undefined)
    return run
  }

  private async writeGuestSession(withState: boolean, target?: GuestRecord): Promise<void> {
    const guest = target ?? this.guest
    if (guest === undefined || !this.mayPersist(guest)) return
    const body: { partition: string; lease: string; origin: string; consent: boolean; storage?: [string, string][]; cookie?: string } = {
      partition: guest.partition, lease: guest.lease, origin: OFFICIAL_ORIGIN, consent: this.state.loginConsent === true,
    }
    if (withState) {
      try {
        const raw: unknown = await withTimeout(Promise.resolve(guest.element.executeJavaScript(readGuestStateScript())), SESSION_TIMEOUT_MS)
        const state: unknown = typeof raw === 'string' ? JSON.parse(raw) : undefined
        if (state !== null && typeof state === 'object') {
          const record = state as Record<string, unknown>
          if (Array.isArray(record.storage)) {
            const storage = record.storage.filter(isStorageEntry)
            if (storage.length > 0) body.storage = storage
          }
          if (typeof record.cookie === 'string' && record.cookie !== '') body.cookie = record.cookie
        }
      } catch { /* not ready; the host still snapshots whatever it can reach */ }
    }
    try {
      await fetch(BROWSER_API.sessionSave, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(SESSION_TIMEOUT_MS),
      })
    } catch { /* best effort: a failed snapshot costs a login, not the page */ }
  }

  /** The document-root container that keeps the guest alive across mounts. */
  private container(): HTMLElement {
    const existing = document.querySelector<HTMLElement>(`[${CONTAINER_ATTR}]`)
    if (existing !== null) return existing
    const box = document.createElement('div')
  box.setAttribute('data-dsh-webchat-bridge-plus', 'guest')
    // The stylesheet owns placement (fixed, above the panel, hidden until mounted).
    box.className = 'dshcb-guest'
    document.body.appendChild(box)
    return box
  }

  /** Position the persistent container over the panel's host element and show it. */
  private positionContainer(container: HTMLElement): void {
    const host = this.host
    if (host === undefined) return
    const rect = host.getBoundingClientRect()
    const style = container.style
    style.left = `${rect.left}px`
    style.top = `${rect.top}px`
    style.width = `${rect.width}px`
    style.height = `${rect.height}px`
    style.display = 'block'
  }

  /** Follow the panel host's own bounds (mount, resize, layout changes). */
  private syncBounds(): void {
    if (this.host === undefined) return
    this.positionContainer(this.container())
  }

  mount(host: HTMLElement): () => void {
    if (this.disposed) return () => {}
    // Drop a previous mount's observer and resize listener before re-observing.
    this.hide()
    this.host = host
    const reposition = (): void => { this.syncBounds() }
    this.reposition = reposition
    if (typeof ResizeObserver === 'function') {
      this.observer = new ResizeObserver(reposition)
      this.observer.observe(host)
    }
    window.addEventListener('resize', reposition)
    // Re-showing a live guest is not a new load: the page is still there, so the
    // panel keeps its committed state instead of reporting a fresh start (a
    // panel remount must never leave the loading note on a rendered page).
    if (this.attached) this.reconcile()
    else this.setState(this.base({ phase: 'starting' }))
    this.reconcileTimer ??= setInterval(() => { this.reconcile() }, RECONCILE_INTERVAL_MS)
    void this.ensureGuest().then(() => {
      if (this.disposed || this.host !== host) return
      this.syncBounds()
      this.reconcile()
    })
    return () => { this.hide() }
  }

  private hide(): void {
    if (this.observer !== undefined) { this.observer.disconnect(); this.observer = undefined }
    if (this.reposition !== undefined) window.removeEventListener('resize', this.reposition)
    this.reposition = undefined
    this.host = undefined
    if (this.reconcileTimer !== undefined) { clearInterval(this.reconcileTimer); this.reconcileTimer = undefined }
    // Hidden, never detached: the guest keeps its page and its login.
    if (this.guest !== undefined) this.guest.container.style.display = 'none'
  }

  /** Forget a requested navigation once the element has performed it. */
  private settleNavigation(): void {
    this.navPending = ''
    this.navPendingUntil = 0
    this.navSawLoading = false
  }

  /** Record that a navigation was requested, so a poll cannot report the old page. */
  private beginNavigation(url: string): void {
    this.navPending = url
    this.navPendingUntil = Date.now() + NAVIGATION_GUARD_MS
    this.navSawLoading = false
  }

  /**
   * Derive the panel state from the element itself.
   *
   * Navigation events are the primary signal, but a shell or page that delivers
   * none of them (or a panel remount that performs no navigation at all) must
   * still end up showing the page that is really there: two synchronous element
   * reads settle that, without touching the revision unless the guest moved.
   */
  private reconcile(): void {
    const guest = this.guest
    if (this.disposed || guest === undefined || !this.attached) return
    let raw = ''
    try { raw = guest.element.getURL() } catch { return }
    const accepted = acceptedUrl(raw)
    if (accepted === undefined) {
      if (raw !== this.state.rawUrl) this.setState(this.base({ rawUrl: raw }))
      return
    }
    let loading = false
    try { loading = guest.element.isLoading() } catch { loading = false }
    let title = ''
    try { title = guest.element.getTitle().trim() } catch { title = '' }
    // A shell that delivers no navigation event at all still has to get its
    // saved login back: the element is on the official origin right here.
    this.applyRestore(guest.element)
    // An anti-bot page is a real failure, not a state the poll may clear.
    if (title.includes('Request Blocked')) return
    // Compared against the page the guest actually committed, not against a URL
    // a caller only requested: a request in flight must not look like a move.
    const moved = accepted !== this.committedUrl
    // Errors stay until the guest actually navigates somewhere else.
    if (this.state.phase === 'error' && !moved) return
    if (this.navPending !== '' && Date.now() < this.navPendingUntil) {
      if (loading) this.navSawLoading = true
      // The requested load has neither moved the guest nor been seen loading:
      // stay on the requested state instead of reporting the previous page.
      if (!moved && !(this.navSawLoading && !loading)) {
        if (raw !== this.state.rawUrl) this.setState(this.base({ rawUrl: raw }))
        return
      }
      if (!loading) this.settleNavigation()
    }
    const phase: GuestPhase = loading ? 'loading' : 'ready'
    if (!moved && phase === this.state.phase && title === this.state.title && raw === this.state.rawUrl) return
    const next = { phase, url: accepted, title, rawUrl: raw }
    if (moved) this.committedUrl = accepted
    this.setState(moved
      ? this.base({ ...next, revision: this.state.revision + 1 })
      : this.base(next))
  }

  open(url: string): Result<undefined> {
    const accepted = acceptedUrl(url)
    if (accepted === undefined) return errCode('UNSAFE_SOURCE_URL', 'web carrier target is outside the supported origin')
    if (this.disposed) return errCode('DESKTOP_REQUIRED', 'Desktop browser bridge unavailable')
    this.pendingUrl = accepted
    this.beginNavigation(accepted)
    this.setState(this.base({ phase: 'loading', url: accepted, revision: this.state.revision + 1 }))
    const element = this.guest?.element
    if (element !== undefined) {
      element.loadURL(accepted).catch(error => { this.failureDetail = messageOf(error) })
    }
    return ok(undefined)
  }

  reload(): void {
    const guest = this.guest
    if (guest === undefined || !this.attached) {
      // The guest never attached (or was destroyed): retry acquisition instead
      // of doing nothing, so a transient shell refusal is recoverable.
      if (!this.disposed) void this.ready()
      return
    }
    // Reloading invalidates any read in flight against the old document.
    this.beginNavigation(this.state.url)
    this.setState(this.base({ phase: 'loading', revision: this.state.revision + 1 }))
    guest.element.reload()
  }

  async execute(script: string, timeoutMs: number = EXECUTE_TIMEOUT_MS): Promise<Result<unknown>> {
    const guest = this.guest
    if (this.disposed || guest === undefined || !this.attached) {
      return errCode('WEB_CAPTURE_UNAVAILABLE', 'the guest page is not attached')
    }
    const started = Date.now()
    try {
      return ok(await withTimeout(Promise.resolve(guest.element.executeJavaScript(script)), timeoutMs))
    } catch (error: unknown) {
      if (error instanceof GuestTimeoutError) {
        // Report the budget it actually had and how long it ran: that pair is
        // what tells a long conversation apart from a stuck page, and it is
        // the only diagnostic the reader can act on.
        return errCode('WEB_CAPTURE_TIMEOUT', 'the guest script exceeded its time budget', {
          detail: { budgetMs: timeoutMs, elapsedMs: Date.now() - started },
        })
      }
      return errCode('WEB_CAPTURE_UNAVAILABLE', 'guest script evaluation failed')
    }
  }

  /**
   * Record the reader's explicit choice about persisting the website login.
   *
   * Turning it off stops all further snapshot reads and writes; a saved snapshot
   * already on disk is left alone. Turning it on lets the next restore and the
   * next save carry it.
   * @param consented - true when the reader agreed to keep their login on this machine.
   */
  setLoginConsent(consented: boolean): void {
    if (this.disposed) return
    if (this.state.loginConsent === consented) return
    writeLoginConsent(consented)
    if (!consented) this.pendingRestore = undefined
    this.setState(this.base({ loginConsent: consented }))
    // The choice takes effect on the spot, not at the next timer tick: checking
    // records the page the reader is already signed in on, and unchecking stops
    // all writing and removes the snapshot that is already on disk.
    if (consented) void this.saveGuestSession(true)
    else void this.clearSavedSession()
  }

  /**
   * Delete what was saved, once consent is withdrawn.
   *
   * An in-flight save is awaited first: it was started while consent was still
   * true, and letting it land after the clear would silently recreate the file
   * the reader just asked to remove.
   */
  private async clearSavedSession(): Promise<void> {
    if (this.guest === undefined) { this.clearPending = true; return }
    await this.saving.catch(() => undefined)
    const guest = this.guest
    if (guest === undefined) { this.clearPending = true; return }
    try {
      const response = await fetch(BROWSER_API.sessionClear, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ partition: guest.partition, lease: guest.lease }),
        signal: AbortSignal.timeout(SESSION_TIMEOUT_MS),
      })
      const payload: unknown = await response.json().catch(() => null)
      this.clearPending = !(response.ok && payload !== null && typeof payload === 'object'
        && (payload as Record<string, unknown>).ok === true)
    } catch { /* nothing to remove, or the host is gone; the file is the only copy */ }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.hide()
    this.attachWaiters = []
    const releasing = this.guest
    if (releasing !== undefined) {
      this.guest = undefined
      this.attached = false
      clearInterval(releasing.timer)
      window.removeEventListener('beforeunload', releasing.onUnload)
      // Last chance to keep the login: the page is about to be torn down.
      void this.saveGuestSession(true, releasing)
      releasing.container.remove()
      if (this.bridge !== undefined) {
        try { this.bridge.release?.(releasing.lease) } catch { /* already gone */ }
      }
    }
    this.listeners.clear()
  }

  /** Build the next snapshot, keeping unmentioned fields and clearing stale errors. */
  private base(part: {
    phase?: GuestPhase
    url?: string
    title?: string
    rawUrl?: string
    revision?: number
    restoredEntries?: number
    restoreFailed?: boolean
    loginConsent?: boolean
    needsLogin?: boolean
    error?: ArchiveError
  }): GuestSnapshot {
    const phase = part.phase ?? this.state.phase
    const next: GuestSnapshot = {
      phase,
      url: part.url ?? this.state.url,
      title: part.title ?? this.state.title,
      rawUrl: part.rawUrl ?? this.state.rawUrl,
      revision: part.revision ?? this.state.revision,
      restoredEntries: part.restoredEntries ?? this.state.restoredEntries,
      restoreFailed: part.restoreFailed ?? this.state.restoreFailed,
      loginConsent: part.loginConsent ?? this.state.loginConsent,
    }
    const needsLogin = part.needsLogin ?? isSignIn(next.url)
    if (needsLogin) next.needsLogin = true
    const error = part.error ?? (phase === 'error' ? this.state.error : undefined)
    if (error !== undefined) next.error = error
    return next
  }

  private setState(next: GuestSnapshot): void {
    if (this.disposed) return
    if (sameSnapshot(this.state, next)) return
    this.state = next
    for (const listener of this.listeners) {
      try { listener() } catch { /* a listener must not break the guest */ }
    }
  }
}

/** Cheap structural comparison: snapshots are flat and small. */
function sameSnapshot(left: GuestSnapshot, right: GuestSnapshot): boolean {
  if (left.phase !== right.phase || left.url !== right.url || left.title !== right.title) return false
  if (left.rawUrl !== right.rawUrl) return false
  if (left.restoredEntries !== right.restoredEntries || left.restoreFailed !== right.restoreFailed) return false
  if (left.revision !== right.revision || left.needsLogin !== right.needsLogin) return false
  if (left.loginConsent !== right.loginConsent) return false
  return left.error?.code === right.error?.code && left.error?.message === right.error?.message
}

/** Create the native-guest carrier; the host half owns the session snapshot. */
export function createNativeGuest(): NativeGuest {
  return new NativeGuestImpl()
}
