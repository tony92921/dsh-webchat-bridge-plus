/**
 * Managed native-browser-guest carrier.
 *
 * The guest is a real `<webview>` mounted by {@link NativeGuest}: real input
 * (working Chinese IME) and the real page rendered natively. This adapter owns
 * the panel-visible state machine — mirrored from the guest element's own
 * navigation events — and the capture/history reads, which run through the
 * guest element itself. The plugin's host half runs in the harness utility
 * process and has no Electron main-process access, so nothing out there can
 * reach this guest's `webContents`.
 */

import type {
  CapabilityStatus, CaptureProgress, WebCaptureOptions, WebCarrierPort, WebCarrierTarget, WebConversationCapture,
} from '../shared/contracts'
import { errCode, ok, type ArchiveError, type ErrorCode, type Result } from '../shared/errors'
import { LEGACY_WEB_CAPTURE_CANCEL_KEYS, validateWebCapture, WEB_CAPTURE_CANCEL_KEY } from '../import/web-capture'
import { isPlainObject } from '../import/guard'
import {
  captureCancelScript, captureProgressScript, currentConversationScript, waitForReaderClearScript, WALK_BUDGET_MS,
} from './deepseek-page-reader'
import { webHistoryScript } from './deepseek-history-reader'
import { webDeleteScript, type ToggleHints } from './deepseek-delete-reader'
import { WebHistoryMonitor, type WebHistoryPort } from './web-history-monitor'
import { validateWebHistory, WEB_HISTORY_LIMITS, type WebHistoryPage, webConversationUrl } from '../shared/web-history'
import { acceptedUrl, DEEPSEEK_WEB_URL } from '../shared/browser-protocol'
import { createNativeGuest, type GuestPhase, type NativeGuest } from './native-guest'

export { DEEPSEEK_WEB_URL } from '../shared/browser-protocol'

export interface WebCarrierState {
  phase: GuestPhase
  url: string
  /** The guest element's own URL report ('' until it reports one). */
  rawUrl: string
  /** How many saved login entries the guest wrote back before its first page. */
  restoredEntries: number
  /** True when that write was refused, so the saved session is being kept safe. */
  restoreFailed: boolean
  /** True while the guest shows the site's sign-in surface. */
  needsLogin?: boolean
  /** Whether the reader allows their website login snapshot to be persisted. */
  loginConsent?: boolean
  error?: ArchiveError
  /** What the delete reader observed on the page when it refused, for the panel. */
  probe?: string
  /**
   * The guest page's own `document.title`.
   *
   * Carried because it is the only signal the site emits when it *names* a
   * conversation: sending the first message titles it in place, with no navigation
   * and no reload, so no URL change ever happens and the list would otherwise keep
   * showing 新对话 until the idle poll. A changed title is re-read below.
   */
  title?: string
}
/** DOM-facing adapter is separate from the portable business Port. */
export interface PresentedWebCarrier extends WebCarrierPort {
  readonly history: WebHistoryPort
  /** Record the reader's choice about persisting their website login. */
  setLoginConsent(consented: boolean): void
  getSnapshot(): WebCarrierState
  subscribe(listener: () => void): () => void
  mount(host: HTMLElement): () => void
  reload(): void
  /**
   * Where a conversation the reader asked to open actually landed.
   *
   * The website answers an id it no longer has by sending the reader back to the
   * front page and saying the conversation does not exist — so nothing about the
   * deleted row can be settled until the guest stops navigating, and nothing but
   * the carrier knows what was *requested*. Listeners see both.
   * @param listener - receives the requested conversation URL and the guest's URL once it settled.
   * @returns an unsubscribe function.
   */
  onOpened(listener: (requested: string, landed: string) => void): () => void
  /**
   * Ask the website to delete one conversation, by pressing its own controls.
   *
   * This is the only write the plugin performs on the guest, and it is always an
   * explicit one-row request from the reader. No endpoint is called and no
   * credential is read: the page deletes its own conversation the way a click
   * would. A guest that refuses, or a row that survives, is reported rather than
   * assumed.
   * @param url - the conversation route to delete.
   * @returns whether the row is gone, or why it could not be removed.
   */
  deleteConversation(url: string): Promise<Result<{ deleted: true }>>
  /**
   * Ask the website to pin or unpin one conversation, by pressing its own menu.
   *
   * The same journey as {@link deleteConversation} — open the conversation so its
   * row menu exists, open that menu, press the entry — and for the same reason: no
   * endpoint, no credential, the page's own control. Success is never assumed from
   * the press; it is read back from the menu the site now shows.
   * @param url - the conversation route to pin or unpin.
   * @param pinned - true to pin, false to unpin.
   * @returns whether the page now shows the requested state, or why not.
   */
  setPinned(url: string, pinned: boolean): Promise<Result<{ pinned: boolean; group?: string }>>
}

function captureCanceled(): Result<never> {
  return errCode('WEB_CAPTURE_CANCELED', 'guest capture was canceled or timed out')
}

/**
 * Transport ceiling for one capture script.
 *
 * Three budgets are layered, and the order matters: the in-page walk stops
 * itself at `WALK_BUDGET_MS` (5 min) and returns what it collected, this
 * transport timeout backs that up (6 min) for a script that never yields, and
 * the outer `AbortSignal.timeout` below is the last resort (10 min). A walk
 * that runs out of time therefore produces a *partial capture*, not a failed
 * one — which is the difference between "the conversation is short of its
 * tail" and "nothing was captured at all".
 */
const CAPTURE_TRANSPORT_TIMEOUT_MS = 360000

/**
 * How often the panel asks the walking reader for its counts.
 *
 * Slower than one scroll step (which settles for ~140 ms), so a poll never
 * competes with the walk for the guest, and frequent enough that the displayed
 * number visibly moves on a long conversation.
 */
const PROGRESS_POLL_INTERVAL_MS = 700
/** A progress poll must never hold the guest; it is a read of a plain object. */
const PROGRESS_POLL_TIMEOUT_MS = 4000

/** The reader's own result envelope, as the guest page returns it. */
type ReaderEnvelope = { ok?: unknown; code?: unknown; value?: unknown; probe?: unknown; hints?: unknown; detail?: unknown }

/** History-reader codes the carrier passes through unchanged. */
const HISTORY_CODES = [
  'WEB_NAVIGATION_BLOCKED', 'WEB_HISTORY_UNSUPPORTED', 'WEB_HISTORY_LOAD_FAILED', 'WEB_HISTORY_TOO_LARGE',
] as const
/** Capture-reader codes the carrier passes through unchanged. */
const CAPTURE_CODES = [
  'WEB_NAVIGATION_BLOCKED', 'WEB_CAPTURE_UNSUPPORTED', 'WEB_CAPTURE_EMPTY',
  'WEB_CAPTURE_BUSY', 'WEB_CAPTURE_DRAFT_PRESENT', 'INPUT_TOO_LARGE',
  // The reader reports this when it observes the cancel flag mid-scroll; the
  // caller aborted in that same instant, so `stop.aborted` is checked first.
  'WEB_CAPTURE_CANCELED',
  // The guest script outran its budget (see `walkBudget`): a conversation too
  // long to finish, not an unreadable page. Passed through so the reader is
  // told to retry rather than shown "cannot be read".
  'WEB_CAPTURE_TIMEOUT',
] as const
/** The reported code when it is one the carrier may pass through, else `fallback`. */
function readerCode(reported: unknown, allowed: readonly ErrorCode[], fallback: ErrorCode): ErrorCode {
  if (typeof reported !== 'string') return fallback
  return allowed.find(candidate => candidate === reported) ?? fallback
}

/**
 * Delete-reader codes the carrier passes through unchanged.
 *
 * Each one names a distinct refusal the reader observed in the page — a
 * collapsed sidebar, a row that is no longer rendered, a menu that never
 * appeared, an action that could not be told apart from a safe one. Passing them
 * through is what lets the panel say which of those happened instead of a
 * generic failure.
 */
const DELETE_CODES = [
  'WEB_NAVIGATION_BLOCKED', 'WEB_HISTORY_UNAVAILABLE', 'WEB_SIDEBAR_COLLAPSED',
  'WEB_DELETE_ROW_NOT_FOUND', 'WEB_DELETE_NO_ROW_MENU', 'WEB_DELETE_NO_MENU',
  'WEB_DELETE_AMBIGUOUS_ACTION', 'WEB_DELETE_NOT_CONFIRMED',
] as const

/** Pin/unpin reader codes the carrier passes through, for the same reason. */
const PIN_CODES = [
  'WEB_NAVIGATION_BLOCKED', 'WEB_HISTORY_UNAVAILABLE', 'WEB_SIDEBAR_COLLAPSED',
  'WEB_PIN_ROW_NOT_FOUND', 'WEB_PIN_NO_MENU', 'WEB_PIN_NOT_CONFIRMED',
  'WEB_UNPIN_ROW_NOT_FOUND', 'WEB_UNPIN_NO_MENU', 'WEB_UNPIN_NOT_CONFIRMED',
] as const

/**
 * Settle timings for the delete script: generous enough for the site's menus,
 * and enough patience to page the website's own list back to an old row.
 *
 * The measured batch is ~99 rows about 2.5 s after reaching the end, and the
 * plugin's mirror holds at most 5000 rows. The search budget covers that whole
 * mirror; a list with nothing more to offer ends after `quietLoadRounds` empty
 * waits (2 × 4.5 s) instead of using the budget.
 */
const DELETE_TIMINGS = {
  settleAttempts: 12, settleDelay: 250, maxCandidates: 40,
  rowSearchMs: 240000, rowWaitMs: 4500, rowPollMs: 200, quietLoadRounds: 2,
  // One scroll round performs the same number of reach gestures as the history
  // reader's explicit "load more" (the function the sidebar auto-load uses).
  reachRounds: WEB_HISTORY_LIMITS.reachRounds,
} as const

/**
 * One deletion must finish or report; a hung guest is a refusal, not a wait.
 *
 * Raised from 45 s because opening the conversation resets the website's list to
 * its first batch: deleting a very old conversation first has to scroll the site
 * back through its batches. The script itself stops much earlier when the list
 * stops growing.
 */
const DELETE_TIMEOUT_MS = 300000

/**
 * How long the delete waits for the guest to finish opening the conversation.
 *
 * The whole deletion now starts with a navigation, so this is the budget for that
 * navigation alone; the delete steps have their own, smaller, settle timings.
 */
const OPEN_SETTLE_MS = 15000

/**
 * Whether a value from the guest is a usable toggle hint.
 *
 * Every field is checked for type and range, because this arrives from the page: a
 * hint is only ever a place to look, but a malformed one would make every later run
 * start looking in the wrong spot. A rejection means the next delete falls back to
 * the full scan, which is the safe direction to fail in.
 * @param value - whatever the guest envelope carried.
 * @returns true when every field is present and consistent.
 */
function isToggleHint(value: unknown): value is NonNullable<ToggleHints['open']> {
  if (!isPlainObject(value)) return false
  const { width, height, x, y, label } = value
  return typeof width === 'number' && Number.isFinite(width) && width > 0
    && typeof height === 'number' && Number.isFinite(height) && height > 0
    && typeof x === 'number' && Number.isFinite(x) && x >= 0 && x <= width
    && typeof y === 'number' && Number.isFinite(y) && y >= 0 && y <= height
    && typeof label === 'string' && label.length <= 60
}

/** Owns the panel state machine and one persistent native-guest session. */
class DesktopWebCarrier implements PresentedWebCarrier {
  readonly history = new WebHistoryMonitor((more, signal, expandSidebar) => this.readHistory(more, signal, expandSidebar))
  private readonly guest: NativeGuest = createNativeGuest()
  private readonly offGuest: () => void
  private state: WebCarrierState = {
    phase: 'idle', url: DEEPSEEK_WEB_URL, rawUrl: '', restoredEntries: 0, restoreFailed: false,
  }
  private listeners = new Set<() => void>()
  private lifetime: AbortController | undefined
  private available: boolean
  private generation = 0
  private disposed = false
  private pending = DEEPSEEK_WEB_URL
  private host: HTMLElement | undefined
  /** A conversation the reader asked for, waiting for the guest to settle. */
  private awaiting: string | undefined
  /** The guest revision already answered, so one commit is reported once. */
  private settledRevision = -1
  private readonly openedListeners = new Set<(requested: string, landed: string) => void>()
  /**
   * Where the website's sidebar toggle was found, remembered across deletes.
   *
   * Held in memory for this page session rather than persisted. It is a shortcut to
   * a *question* — the control standing there is still asked to name itself before
   * anything is pressed — so a stale entry can only cost a wasted hover, and never
   * a press on the wrong control. Keeping it out of storage also keeps the plugin's
   * claim honest: no geometry of the reader's page is written to disk.
   */
  private toggleHints: ToggleHints = {}
  /**
   * The last page title seen, so a *change* to it can be told from the load itself.
   *
   * The site titles a conversation in place after the first message — no
   * navigation, no reload, no URL change. A title that differs from this one is
   * therefore the only evidence that a conversation was named, and the list is
   * re-read to pick the new name up.
   */
  private settledTitle = ''
  /**
   * A reload the reader asked for, whose list read still has to happen.
   *
   * Set by `reload` and cleared once the guest reaches `ready` after it, because
   * that is the first moment the page can answer a history read at all. Without it
   * the read attempted at press time is refused as transient and the list waits out
   * the idle poll.
   */
  private resyncPending = false
  /**
   * True from a reader's reload until the list has been read once for it.
   *
   * The reader's report, measured on the live page: pressing refresh produced five
   * reads on the "the reader navigated themselves, re-read the list" path, and zero
   * presses of the sidebar toggle. So the double open-and-close was never this
   * plugin pressing anything: it was the website restoring its own folded-sidebar
   * preference across a reload, with five background reads queued behind it.
   *
   * Those reads come from `onOpened`, which reports every settled document — and a
   * reload settles more than once (`did-navigate`, then `did-finish-load`). While this
   * flag is set the reports are the reload's own noise, not the reader navigating, and
   * the single read that `resync` performs already covers it.
   */
  private reloading = false
  /**
   * The pending re-read for a burst of title changes, or undefined.
   *
   * Mounting a page walks through several titles, and the site also renames a
   * conversation in place. Only the last title of a burst describes the page, so the
   * read waits for the burst to settle instead of running once per step.
   */
  private retitleTimer: ReturnType<typeof setTimeout> | undefined

  constructor() {
    this.available = this.guest.capability.state === 'available'
    this.offGuest = this.guest.subscribe(() => { this.mirror() })
  }

  get capability(): CapabilityStatus {
    return this.available
      ? { state: 'available', noteKey: 'capability.webCarrier.desktop' }
      : { state: 'unavailable', code: 'DESKTOP_REQUIRED', noteKey: 'capability.webCarrier.desktopRequired' }
  }
  getSnapshot = (): WebCarrierState => this.state
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  private patch(state: WebCarrierState): void {
    if (this.disposed || JSON.stringify(state) === JSON.stringify(this.state)) return
    this.state = state
    if (state.phase === 'ready') this.history.resume()
    // Opening a conversation swaps the guest's document, and the guest passes
    // through phases that are not `ready` on the way (idle between documents,
    // then loading). Emptying the rows on any of those is what made a click look
    // like the list was refreshing: the mirror went empty, the sidebar dropped
    // every row, and the next read rebuilt them from the top. Rows are now kept
    // for every phase the guest reports; only teardown/dispose drops them, since
    // that is the one case where they describe a page that no longer exists.
    else if (state.phase === 'error') {
      // A reload that never settles must not silence the navigation reports forever.
      this.reloading = false
      this.resyncPending = false
      this.history.hold('unavailable')
    }
    else this.history.hold('loading')
    for (const listener of this.listeners) listener()
  }
  private fail(code: 'WEB_LOAD_FAILED' | 'WEB_NAVIGATION_BLOCKED' | 'DESKTOP_REQUIRED', message?: string): void {
    // An error says nothing about whether that conversation exists, so the request
    // is dropped rather than answered.
    this.awaiting = undefined
    const failure = errCode(code, message ?? 'managed web carrier operation failed')
    this.patch({
      phase: 'error', url: this.pending, rawUrl: this.state.rawUrl,
      restoredEntries: this.state.restoredEntries, restoreFailed: this.state.restoreFailed, error: failure.error,
    })
  }

  /** Mirror the guest's own view; the guest is the single source of truth. */
  private mirror(): void {
    const guest = this.guest.snapshot()
    const next: WebCarrierState = {
      phase: guest.phase, url: guest.url, rawUrl: guest.rawUrl,
      restoredEntries: guest.restoredEntries, restoreFailed: guest.restoreFailed,
    }
    if (guest.title !== '') next.title = guest.title
    if (guest.needsLogin === true) next.needsLogin = true
    next.loginConsent = guest.loginConsent === true
    if (guest.error !== undefined) next.error = guest.error
    if (guest.phase === 'ready') this.pending = guest.url
    this.patch(next)
    // The guest bumps its revision every time it commits a document, even when the
    // commit lands on the URL it was already showing — which is exactly what
    // happens when the site refuses a conversation id and bounces the reader back
    // to where they started. Our mirrored state cannot see that (it is unchanged),
    // so the answer is read from the guest's own commit count.
    if (guest.phase === 'ready' && guest.revision !== this.settledRevision) {
      this.settledRevision = guest.revision
      // A reload settles more than once, and every settlement is reported. While the
      // reader's own reload is in flight those reports are its own noise: reporting
      // them as "the reader navigated" is what queued five extra list reads behind one
      // press, each of which the panel then had to reconcile against the sidebar the
      // website was still restoring.
      if (!this.reloading) this.reportOpened(guest.url)
    }

    // A reload the reader pressed: `ready` is the first moment the page can answer
    // a history read, so that is when the read they asked for actually happens.
    if (guest.phase === 'ready' && this.resyncPending) {
      this.resyncPending = false
      this.reloading = false
      this.history.resync()
    }
    // A conversation being *named* is not a navigation: the site titles it in place
    // after the first message, the URL does not change, nothing reloads. The one
    // thing that moves is the page's own title, so that is the signal — and it means
    // the sidebar now holds a title the mirror does not, which is why a fresh
    // conversation used to sit there reading 新对话.
    if (guest.phase === 'ready' && guest.title !== '' && guest.title !== this.settledTitle) {
      const first = this.settledTitle === ''
      this.settledTitle = guest.title
      // Not on the first title of a page: that is the load itself, and the open
      // report above already re-reads for a navigation.
      //
      // The reader's probe showed this firing three times on one mount
      // (#1:retitle #2:retitle #3:retitle): a page being mounted walks through its
      // own titles — the browser name, the panel name, the settled one — and each
      // step read the whole list. Same shape as the navigation flood above, same
      // cure: only the last title of a burst is a fact worth a read.
      if (!first) {
        if (this.retitleTimer !== undefined) clearTimeout(this.retitleTimer)
        this.retitleTimer = setTimeout(() => {
          this.retitleTimer = undefined
          if (!this.disposed) void this.history.refresh(false, false)
        }, 400)
      }
    }
  }

  open(target: WebCarrierTarget = {}): Result<undefined> {
    if (this.disposed) return errCode('DESKTOP_REQUIRED', 'Desktop browser bridge unavailable')
    const url = acceptedUrl(target.url ?? DEEPSEEK_WEB_URL)
    if (url === undefined) return errCode('UNSAFE_SOURCE_URL', 'web carrier target is outside the supported origin')
    this.pending = url
    // Only a conversation can turn out to be gone; opening the front page cannot.
    this.awaiting = webConversationUrl(url) === undefined ? undefined : url
    return this.guest.open(url)
  }

  onOpened(listener: (requested: string, landed: string) => void): () => void {
    this.openedListeners.add(listener)
    return () => { this.openedListeners.delete(listener) }
  }

  /**
   * Wait for an in-flight page load to settle before driving a row menu.
   *
   * Row operations run one at a time, and the previous deletion can make the
   * website navigate, leaving the guest loading at the instant the next queued
   * request starts. The page is ready again a moment later; refusing the
   * reader's request during that moment made back-to-back deletes fail. Only a
   * navigation in flight is waited for: an idle or errored guest is not ready,
   * and says so immediately.
   * @param stop - the operation's abort signal.
   * @param generation - the mount generation the request was made in.
   * @returns whether the guest reached `ready` in this request's lifetime.
   */
  private async settleRowAction(stop: AbortSignal, generation: number): Promise<boolean> {
    const deadline = Date.now() + OPEN_SETTLE_MS
    while (Date.now() < deadline) {
      if (stop.aborted || this.disposed || this.generation !== generation) return false
      if (this.state.phase === 'ready') return true
      if (this.state.phase !== 'loading' && this.state.phase !== 'starting') return false
      // oxlint-disable-next-line eslint/no-await-in-loop -- waiting on the guest's own phase.
      await new Promise(resolve => setTimeout(resolve, 120))
    }
    return this.state.phase === 'ready'
  }

  /**
   * Delete one conversation by pressing the website's own controls.
   *
   * Deliberately narrower than `readHistory`: no retry, no chaining, no batch.
   * A deletion the reader asked for either happens once or reports why not.
   */
  async deleteConversation(url: string): Promise<Result<{ deleted: true }>> {
    const generation = this.generation
    const lifetime = this.lifetime?.signal
    const stop = AbortSignal.any([...(lifetime === undefined ? [] : [lifetime]), AbortSignal.timeout(DELETE_TIMEOUT_MS)])
    if (stop.aborted) return errCode('WEB_DELETE_CANCELED', 'delete canceled')
    if (this.state.phase !== 'ready') {
      const settled = await this.settleRowAction(stop, generation)
      if (this.disposed || this.generation !== generation) return errCode('WEB_DELETE_CANCELED', 'delete superseded')
      if (stop.aborted) return errCode('WEB_DELETE_CANCELED', 'delete canceled')
      if (!settled) return errCode('WEB_HISTORY_UNAVAILABLE', 'guest is not ready to delete')
    }

    // The website only offers a conversation's own menu once that conversation is
    // the open one — measured on the reader's page: the row's "…" appears after
    // the conversation is opened, and its menu is drawn pre-rendered and merely
    // revealed. So the delete opens the conversation first, exactly as the reader
    // does, and only then looks for the menu.
    const opened = await this.openAndSettle(url, stop)
    if (!opened.ok) return opened
    if (this.disposed || this.generation !== generation) return errCode('WEB_DELETE_CANCELED', 'delete superseded')

    const outcome = await this.runDelete(url, stop)
    if (this.disposed || this.generation !== generation) return errCode('WEB_DELETE_CANCELED', 'delete superseded')
    if (!outcome.ok) return errCode(readerCode(outcome.error.code, DELETE_CODES, 'WEB_DELETE_FAILED'), 'guest refused the delete')
    if (!isPlainObject(outcome.value)) return errCode('WEB_DELETE_FAILED', 'invalid delete envelope')
    const envelope = outcome.value as { ok?: unknown; code?: unknown; value?: unknown; probe?: unknown; hints?: unknown }
    // Carry any probe the reader attached: it is the only way the menu the
    // plugin cannot otherwise see gets described back to the reader.
    if (typeof envelope.probe === 'string') this.patch({ ...this.state, probe: envelope.probe })
    // Keep the measured toggle position for the next delete. It is accepted only
    // after validation: a malformed hint would otherwise sit here forever and make
    // every later run start by looking in the wrong place.
    this.rememberHints(envelope.hints)
    if (envelope.ok === true && isPlainObject(envelope.value) && envelope.value.deleted === true) {
      return ok({ deleted: true } as const)
    }
    const code = typeof envelope.code === 'string' ? envelope.code : 'WEB_DELETE_FAILED'
    return errCode(readerCode(code, DELETE_CODES, 'WEB_DELETE_FAILED'), 'guest could not delete that conversation')
  }

  /**
   * Pin or unpin one conversation through the website's own row menu.
   *
   * Deliberately the same shape as a delete, and for the same measured reasons: the
   * site only offers a conversation's menu once that conversation is the open one,
   * and its menu is pre-rendered and merely revealed. So this opens the
   * conversation first, then presses the entry. One action per call, no retry, no
   * batch — the reader asked for one conversation.
   * @param url - the conversation route.
   * @param pinned - true to pin, false to unpin.
   * @returns the state the page now shows, or why it could not be reached.
   */
  async setPinned(url: string, pinned: boolean): Promise<Result<{ pinned: boolean }>> {
    const action = pinned ? 'pin' : 'unpin'
    const fallback: ErrorCode = pinned ? 'WEB_PIN_FAILED' : 'WEB_UNPIN_FAILED'
    const generation = this.generation
    const lifetime = this.lifetime?.signal
    const stop = AbortSignal.any([...(lifetime === undefined ? [] : [lifetime]), AbortSignal.timeout(DELETE_TIMEOUT_MS)])
    if (stop.aborted) return errCode(pinned ? 'WEB_PIN_CANCELED' : 'WEB_UNPIN_CANCELED', 'pin canceled')
    if (this.state.phase !== 'ready') {
      const settled = await this.settleRowAction(stop, generation)
      if (this.disposed || this.generation !== generation) {
        return errCode(pinned ? 'WEB_PIN_CANCELED' : 'WEB_UNPIN_CANCELED', 'pin superseded')
      }
      if (stop.aborted) return errCode(pinned ? 'WEB_PIN_CANCELED' : 'WEB_UNPIN_CANCELED', 'pin canceled')
      if (!settled) return errCode('WEB_HISTORY_UNAVAILABLE', 'guest is not ready to pin')
    }

    const opened = await this.openAndSettle(url, stop)
    if (!opened.ok) return opened
    if (this.disposed || this.generation !== generation) {
      return errCode(pinned ? 'WEB_PIN_CANCELED' : 'WEB_UNPIN_CANCELED', 'pin superseded')
    }

    const outcome = await this.runDelete(url, stop, action)
    if (this.disposed || this.generation !== generation) {
      return errCode(pinned ? 'WEB_PIN_CANCELED' : 'WEB_UNPIN_CANCELED', 'pin superseded')
    }
    if (!outcome.ok) return errCode(readerCode(outcome.error.code, PIN_CODES, fallback), 'guest refused the pin')
    if (!isPlainObject(outcome.value)) return errCode(fallback, 'invalid pin envelope')
    const envelope = outcome.value as { ok?: unknown; code?: unknown; value?: unknown; probe?: unknown; hints?: unknown }
    if (typeof envelope.probe === 'string') this.patch({ ...this.state, probe: envelope.probe })
    this.rememberHints(envelope.hints)
    if (envelope.ok === true && isPlainObject(envelope.value) && envelope.value.pinned === pinned) {
      // The heading the page now prints above that row travels with the result. The
      // sidebar needs it, and only the page knows it: after a pin the row moves into
      // 置顶, after an unpin it moves under 今天 or 昨天. Without it the row is left
      // with whatever heading it had, so a freshly pinned conversation renders as the
      // first row of 今天 — which is exactly what the reader reported seeing.
      const group = envelope.value.group
      return ok(typeof group === 'string' && group !== ''
        ? { pinned, group }
        : { pinned })
    }
    const code = typeof envelope.code === 'string' ? envelope.code : fallback
    return errCode(readerCode(code, PIN_CODES, fallback), 'guest could not change that conversation')
  }

  /**
   * Navigate to one conversation and wait for the guest to stop moving.
   *
   * The wait is on the guest's own revision counter rather than on a timer: the
   * site commits its document, and the menu this plugin needs only exists after
   * that commit.
   */
  private async openAndSettle(url: string, stop: AbortSignal): Promise<Result<undefined>> {
    const before = this.guest.snapshot().revision
    const opened = this.open({ url })
    if (!opened.ok) return opened
    const deadline = Date.now() + OPEN_SETTLE_MS
    while (Date.now() < deadline) {
      if (stop.aborted) return errCode('WEB_DELETE_CANCELED', 'delete was interrupted')
      const guest = this.guest.snapshot()
      // A changed revision means the guest moved; landing on the same route means
      // it moved where we asked.
      if (guest.revision !== before && guest.phase === 'ready') return ok(undefined)
      // oxlint-disable-next-line eslint/no-await-in-loop -- waiting on the guest's own commit.
      await new Promise(resolve => setTimeout(resolve, 120))
    }
    return errCode('WEB_DELETE_FAILED', 'the conversation did not finish opening')
  }

  /** Run the delete/pin script, mapping a thrown guest failure to a refusal. */
  private async runDelete(url: string, stop: AbortSignal, action: 'delete' | 'pin' | 'unpin' = 'delete'): Promise<Result<unknown>> {
    let off: (() => void) | undefined
    try {
      const canceled = new Promise<never>((_resolve, reject) => {
        const listener = (): void => { reject(new Error('delete canceled')) }
        stop.addEventListener('abort', listener, { once: true })
        off = () => { stop.removeEventListener('abort', listener) }
      })
      const script = webDeleteScript(url, DELETE_TIMINGS, this.toggleHints, action)
      // The guest transport gets a slightly larger ceiling than the operation, so a
      // timeout is reported by the abort signal above (with the right code) rather
      // than as a generic failed script evaluation.
      return await Promise.race([this.guest.execute(script, DELETE_TIMEOUT_MS + 5000), canceled])
    } catch { return errCode('WEB_DELETE_CANCELED', 'delete was interrupted') } finally { off?.() }
  }

  /**
   * Accept the toggle positions the reader's run reported, and merge them.
   *
   * The two states are learned separately and at different times: a delete that
   * starts with the sidebar open learns the *open* slot, while a refresh that has to
   * uncover a folded list learns the *folded* one. Replacing the whole record with
   * whatever the latest run happened to report threw the other half away, so the
   * next run of the other kind scanned from scratch again — which is why one shared
   * button kept being re-searched.
   *
   * Every field is validated rather than trusted: this arrives from a guest page. A
   * rejected half is dropped and the merge continues with the other, so the failure
   * direction is always "scan again", never "aim at a bad point".
   * @param raw - whatever the guest envelope carried under `hints`.
   */
  private rememberHints(raw: unknown): void {
    if (!isPlainObject(raw)) return
    const next: ToggleHints = { ...this.toggleHints }
    const open = raw.open
    if (isToggleHint(open)) next.open = open
    const folded = raw.folded
    if (isToggleHint(folded)) next.folded = folded
    if (next.open === undefined && next.folded === undefined) return
    // The viewport check that used to be here compared the hint's size against
    // *this* window's size — but a hint is measured inside the guest page, whose
    // viewport is the embedded webview, not the panel around it. The two are never
    // equal, so every hint was rejected as "measured at another size" and the memory
    // was always empty: the reader's "it walks the whole list every single time" was
    // exactly this. The size is validated where it can be validated truthfully — in
    // the reader, against the page it is about to search (`nearRemembered`).
    this.toggleHints = {
      ...(next.open === undefined ? {} : { open: next.open }),
      ...(next.folded === undefined ? {} : { folded: next.folded }),
    }
  }

  /**
   * Report the settled destination once, to everyone listening.
   *
   * Called from `patch` when the guest reaches `ready`, which is the only moment
   * the reported URL means "this is where it ended up". A load failure clears the
   * request instead: an error is not an answer about the conversation.
   * @param landed - the URL the guest reports after settling.
   */
  /**
   * Report a settled document to everyone listening.
   *
   * Called from `mirror` when the guest reaches `ready`, which is the only moment
   * the reported URL means "this is where it ended up".
   *
   * The reader asked why a brand-new conversation keeps showing 新对话 instead of
   * the title the website gives it. The answer was here: this used to return unless
   * the plugin had *requested* the navigation, so a conversation created by the
   * reader inside the page — pressing the site's own New Chat — notified nobody,
   * and the list was not re-read until the 30-second idle poll. The notification is
   * now sent for any settled document; `requested` is simply empty when the reader
   * navigated themselves, which the listener already treats as "unexpected landing".
   * @param landed - the URL the guest reports after settling.
   */
  private reportOpened(landed: string): void {
    const requested = this.awaiting ?? ''
    this.awaiting = undefined
    for (const listener of this.openedListeners) listener(requested, landed)
  }

  mount(host: HTMLElement): () => void {
    if (this.disposed) return () => {}
    this.detach()
    this.host = host
    const generation = this.generation
    this.lifetime = new AbortController()
    const offGuest = this.guest.mount(host)
    void this.bringUp(host, generation)
    return () => {
      // A stale unmount must neither hide the newer mount's view nor tear it down.
      if (this.current(host, generation)) offGuest()
      if (this.current(host, generation)) this.detach()
    }
  }

  private current(host: HTMLElement, generation: number): boolean {
    return !this.disposed && this.host === host && this.generation === generation
  }

  private async bringUp(host: HTMLElement, generation: number): Promise<void> {
    const ready = await this.guest.ready()
    if (!this.current(host, generation)) return
    if (!ready.ok) {
      if (ready.error.code === 'DESKTOP_REQUIRED') {
        this.available = false
        this.fail('DESKTOP_REQUIRED', ready.error.message)
        return
      }
      // The guest already recorded the attach failure; show it and let the
      // reload control retry acquisition.
      this.mirror()
      return
    }
    this.available = true
    this.mirror()
  }

  /**
   * Reload the webpage, and bring the conversation list back in step with it.
   *
   * The reader asked for this: the button says 刷新 / 重试, so pressing it should
   * refresh what they are looking at — including the list, which is the half that
   * was missing. It only reloaded the guest, and because a reload passes through
   * phases that are not `ready`, the list could not be read for a moment and then
   * waited out the 30-second idle poll before trying again.
   *
   * So the read is asked for twice, on purpose: once now, which is immediate when
   * the page is already settled and refuses as transient when it is not; and once
   * from `mirror` when the guest reports `ready` again, which is the moment the
   * page can actually answer. A transient refusal now retries in a second rather
   * than thirty, so the first attempt heals itself even if the second never fires.
   */
  /**
   * Reload the webpage, and bring the conversation list back in step with it.
   *
   * The reader asked for this: the button says 刷新 / 重试, so pressing it should
   * refresh what they are looking at — including the list.
   *
   * The read happens **once**, when the guest is `ready` again, and deliberately not
   * at press time. The reader reported the sidebar opening and closing **twice** per
   * press, and this was why: reading at press time hit the document that was still
   * on screen, so it expanded the sidebar, read, and folded it — and then the reload
   * finished and the same cycle ran again on the new document. One press, two
   * cycles. Since the reload is going to produce a `ready` within a second anyway,
   * the press-time read bought nothing and cost a visible flicker.
   */
  setLoginConsent(consented: boolean): void {
    if (this.disposed) return
    this.guest.setLoginConsent(consented)
    // The guest mirrors the new value through subscribe; mirror once so an
    // immediate repaint sees it even when the guest snapshot is unchanged.
    this.mirror()
  }

  reload(): void {
    if (this.disposed) return
    this.resyncPending = true
    this.reloading = true
    this.guest.reload()
  }

  private async readHistory(more: boolean, signal: AbortSignal, expandSidebar: boolean): Promise<Result<WebHistoryPage>> {
    if (this.state.phase !== 'ready') {
      return errCode('WEB_HISTORY_UNAVAILABLE', 'guest history read unavailable')
    }
    const generation = this.generation
    const revision = this.guest.snapshot().revision
    const lifetime = this.lifetime?.signal
    const stop = AbortSignal.any([signal, ...(lifetime === undefined ? [] : [lifetime]), AbortSignal.timeout(30000)])
    let off: (() => void) | undefined
    try {
      if (stop.aborted) return errCode('WEB_HISTORY_UNAVAILABLE', 'guest history read canceled')
      const canceled = new Promise<never>((_resolve, reject) => {
        const listener = (): void => { reject(new Error('history read canceled')) }
        stop.addEventListener('abort', listener, { once: true })
        off = () => { stop.removeEventListener('abort', listener) }
      })
      const script = webHistoryScript(more, expandSidebar, this.toggleHints)
      const outcome = await Promise.race([this.guest.execute(script), canceled])
      if (stop.aborted || this.generation !== generation || this.state.phase !== 'ready'
        || this.guest.snapshot().revision !== revision) {
        return errCode('WEB_HISTORY_UNAVAILABLE', 'guest history read superseded')
      }
      if (!outcome.ok) {
        return errCode(readerCode(outcome.error.code, HISTORY_CODES, 'WEB_HISTORY_UNAVAILABLE'), 'guest history could not be read')
      }
      if (!isPlainObject(outcome.value)) return errCode('WEB_HISTORY_UNSUPPORTED', 'invalid history envelope')
      const envelope = outcome.value as ReaderEnvelope
      // A read that found the toggle teaches the next one where it was. Validated
      // like any other guest value: a malformed hint is dropped, and the next run
      // simply scans again.
      this.rememberHints(envelope.hints)
      if (envelope.ok === true) {
        const validated = validateWebHistory(envelope.value)
        if (!validated.ok) return validated
        const current = new URL(this.state.url)
        if (validated.value.pageUrl !== current.origin + current.pathname) {
          return errCode('WEB_HISTORY_UNAVAILABLE', 'guest history route changed')
        }
        return validated
      }
      return errCode(readerCode(envelope.code, HISTORY_CODES, 'WEB_HISTORY_UNAVAILABLE'), 'guest history could not be read')
    } catch { return errCode('WEB_HISTORY_UNAVAILABLE', 'guest history read failed') }
    finally { off?.() }
  }

  /** Compare two bounded reads; abort on navigation, draft input, streaming, or changing content. */
  async captureCurrent(
    signal: AbortSignal,
    onProgress?: (progress: CaptureProgress) => void,
    options: WebCaptureOptions = {},
  ): Promise<Result<WebConversationCapture>> {
    if (this.state.phase !== 'ready') {
      return errCode('WEB_CAPTURE_UNAVAILABLE', 'guest page read is unavailable')
    }
    const revision = this.guest.snapshot().revision
    const generation = this.generation
    const lifetime = this.lifetime?.signal
    // The injected reader scrolls the virtual list to load every message, so
    // the budget must cover long conversations (each read walks the list twice).
    // The outer signal bounds the whole capture; the per-walk budget below is
    // what stops one walk and reports a timeout with its own detail.
    const stop = AbortSignal.any([signal, ...(lifetime === undefined ? [] : [lifetime]), AbortSignal.timeout(600000)])
    // One walk's budget cannot be derived from DOM rows: a virtual list only
    // renders the visible window, so the row count is a handful whatever the
    // conversation length. The outer 600 s abort is the real ceiling; this
    // budget only has to sit under it so a walk that cannot finish is stopped
    // here with a timeout detail instead of the outer abort.
    // One walk's budget is a constant: the DOM cannot size the walk (a virtual
    // list renders a fixed window, so row count says nothing about the
    // conversation). The outer 600 s abort is the hard ceiling and this sits
    // just under it, so a walk that cannot finish stops here with a timeout
    // detail instead of the outer abort with none.
    /**
     * Poll the reader's live counts while it walks.
     *
     * `executeJavaScript` cannot report anything until it finishes, so the only
     * way to show progress is to ask the page for the numbers it publishes. The
     * poll is deliberately slower than a step (steps settle for ~140 ms) so it
     * never competes with the walk for the guest, and it stops the moment the
     * walk ends — a poll left running against a finished reader would report the
     * previous capture's last numbers as if they were current.
     * @returns a disposer that stops the polling.
     */
    const startProgressPolling = (): (() => void) => {
      if (onProgress === undefined) return () => {}
      let stopped = false
      const tick = (): void => {
        if (stopped || stop.aborted) return
        void this.guest.execute(captureProgressScript(WEB_CAPTURE_CANCEL_KEY), PROGRESS_POLL_TIMEOUT_MS)
          .then((result): void => {
            if (stopped || !result.ok) return
            const value = result.value
            if (value === null || typeof value !== 'object') return
            onProgress(value as CaptureProgress)
          })
          .catch(() => { /* a poll that cannot read changes nothing */ })
      }
      const timer = setInterval(tick, PROGRESS_POLL_INTERVAL_MS)
      tick()
      return () => { stopped = true; clearInterval(timer) }
    }
    const unchanged = (): boolean => this.state.phase === 'ready'
      && this.guest.snapshot().revision === revision && this.generation === generation
    const read = async (staticOnly = false): Promise<Result<WebConversationCapture>> => {
      if (stop.aborted) return captureCanceled()
      if (!unchanged()) return errCode('WEB_CAPTURE_CHANGED', 'guest changed during capture')
      let off: (() => void) | undefined
      try {
        // Stopping the wait is not enough: the reader runs *inside* the guest
        // and keeps scrolling until it finishes. Tripping its in-page flag is
        // what actually makes the scrolling stop.
        const cancel = (): void => { void this.guest.execute(captureCancelScript(WEB_CAPTURE_CANCEL_KEY)) }
        const aborted = new Promise<never>((_resolve, reject) => {
          const listener = (): void => { cancel(); reject(new Error('capture canceled')) }
          stop.addEventListener('abort', listener, { once: true })
          off = () => { stop.removeEventListener('abort', listener) }
        })
        if (stop.aborted) { cancel(); return captureCanceled() }
        // Wait out a previous (possibly canceled) reader before this one starts
        // scrolling, so two walks never fight over the same virtual list. Raced
        // with the abort so a cancel/disposal never hangs on this poll.
    // Wait for every slot this plugin has published: a reader left polling the
    // pre-rename key still holds the page, and starting a second one over it is
    // the state this guard exists to prevent.
    await Promise.race([
      this.guest.execute(waitForReaderClearScript([WEB_CAPTURE_CANCEL_KEY, ...LEGACY_WEB_CAPTURE_CANCEL_KEYS])),
      aborted,
    ])
        if (stop.aborted) return captureCanceled()
        const outcome = await Promise.race([
          this.guest.execute(currentConversationScript(staticOnly, WALK_BUDGET_MS, options.captureReasoning === true), CAPTURE_TRANSPORT_TIMEOUT_MS),
          aborted,
        ])
        if (stop.aborted) return captureCanceled()
        if (!unchanged()) return errCode('WEB_CAPTURE_CHANGED', 'guest changed during capture')
        if (!outcome.ok) {
          // Keep the detail the guest attached (a timeout's budget and elapsed
          // time): it is what distinguishes "too long to finish" from "page
          // unreadable", and it is safe to log because it holds no user content.
          const detail = outcome.error.detail
          return errCode(readerCode(outcome.error.code, CAPTURE_CODES, 'WEB_CAPTURE_UNAVAILABLE'), 'guest page read failed',
            detail === undefined ? {} : { detail })
        }
        if (!isPlainObject(outcome.value)) return errCode('WEB_CAPTURE_UNSUPPORTED', 'page returned invalid capture envelope')
        const envelope = outcome.value as ReaderEnvelope
        if (envelope.ok === false) {
          // The page-side envelope carries the same structural detail (a
          // timeout's budget and elapsed time); keep it so the two failure kinds
          // stay distinguishable after the crossing.
          const detail = isPlainObject(envelope.detail) ? envelope.detail as Record<string, string | number | boolean> : undefined
          return errCode(readerCode(envelope.code, CAPTURE_CODES, 'WEB_CAPTURE_UNSUPPORTED'), 'page capture could not complete',
            detail === undefined ? {} : { detail })
        }
        return envelope.ok === true ? validateWebCapture(envelope.value)
          : errCode('WEB_CAPTURE_UNSUPPORTED', 'page returned invalid capture status')
      } catch { return stop.aborted ? captureCanceled() : errCode('WEB_CAPTURE_UNAVAILABLE', 'guest page read failed') }
      finally { off?.() }
    }
    // One poll for the whole capture: both reads run inside it, so the panel
    // keeps its counts across the pause and the comparison instead of resetting.
    const stopPolling = startProgressPolling()
    try {
      const first = await read()
      if (!first.ok) return first
      // A cancellable pause catches normal streaming updates; explicit Stop/loader checks also run in both reads.
      await new Promise<void>(resolve => {
        if (stop.aborted) { resolve(); return }
        const done = (): void => { clearTimeout(timer); stop.removeEventListener('abort', done); resolve() }
        const timer = setTimeout(done, 800)
        stop.addEventListener('abort', done, { once: true })
      })
      // The second read is STATIC: the first already walked the whole list, so a
      // second top→bottom scroll was the "scrolls twice" the user saw. The static
      // read sees only the currently-rendered window (the bottom), so it cannot be
      // compared for full equality. Instead it must be a *consistent subset*: every
      // message it sees must match the first read's record of that message id. If
      // any visible message changed (streaming rewrite) or a new id appeared, fail.
      const second = await read(true)
      if (!second.ok) return second
      const firstById = new Map(first.value.messages.map(m => [m.id, m]))
      const consistentSubset = second.value.messages.every(seen => {
        const prior = firstById.get(seen.id)
        return prior !== undefined && prior.role === seen.role && prior.content === seen.content
          && JSON.stringify(prior.reasoningSteps ?? []) === JSON.stringify(seen.reasoningSteps ?? [])
      })
      return consistentSubset ? first
        : errCode('WEB_CAPTURE_CHANGED', 'rendered conversation changed between reads')
    } finally { stopPolling() }
  }

  private detach(): void {
    this.history.pause('paused', false)
    this.generation++
    this.lifetime?.abort()
    this.lifetime = undefined
    this.host = undefined
  }
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    if (this.retitleTimer !== undefined) clearTimeout(this.retitleTimer)
    this.retitleTimer = undefined
    this.detach()
    this.offGuest()
    this.guest.dispose()
    this.history.dispose()
    this.listeners.clear()
  }
}

/** Creates the native-guest carrier; the host half owns the session snapshot. */
export function createDesktopWebCarrier(): PresentedWebCarrier {
  return new DesktopWebCarrier()
}
