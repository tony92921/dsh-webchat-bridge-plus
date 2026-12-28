/**
 * The chat-mode sidebar region: while the chat panel is in front, the host's
 * workspace/session browsing area is replaced by the website's loaded
 * conversation titles.
 *
 * Three decisions are worth stating because they constrain everything below.
 *
 * 1. **Our own nodes only.** The host owns the sidebar tree, so this module
 *    never reparents, rewrites or removes a host element. It inserts one
 *    container next to the host's region and marks that region, which the
 *    stylesheet hides while the marker is present. Leaving chat mode removes
 *    the marker and the container, and the host renders exactly what it did
 *    before — its state (scroll offset, filters, expansion) was never touched
 *    because a hidden element stays mounted.
 * 2. **Vanilla DOM, not React.** The same reason the mode switch is built this
 *    way: a React root mounted inside a host-managed container competes with
 *    the host's reconciler, and `createRoot` is not part of the shared client
 *    module table. Plain `createElement` keeps that boundary unambiguous.
 * 3. **A mirror, never a source of truth.** Rows come from the validated
 *    `loaded-sidebar` snapshot, so the region can only ever show what the
 *    website has actually loaded. Every phase keeps an explicit note; nothing
 *    here pretends to be the account's full history, and nothing is persisted.
 *
 * @module dsh-webchat-bridge-plus/client/sidebar-region
 */

import { webConversationUrl, type WebHistoryItem } from '../shared/web-history'
import type { WebHistoryPort, WebHistoryState } from '../adapters/web-history-monitor'
import { errorText, type Translate } from './presentation'
import { ERROR_KEYS } from './locales'
import type { ErrorCode } from '../shared/errors'
import { DEEPSEEK_WEB_URL } from '../shared/browser-protocol'

/** The only origin a row may ever point at; also the "front page" that means gone. */
const WEB_ORIGIN = new URL(DEEPSEEK_WEB_URL).origin

/** Marker set on the host region while this module owns that slot. */
export const REGION_REPLACED_ATTRIBUTE = 'data-dshcb-region-replaced'

/** How close to the bottom counts as "wants more", in px. */
const BOTTOM_SLACK_PX = 24

/** Minimum gap between two automatic "load more" requests, in ms. */
const AUTO_COOLDOWN_MS = 800

/**
 * How long a one-off failure note stays on screen, in ms.
 *
 * A refusal is news: it says what just went wrong, and the reader has read it after
 * a few seconds. Leaving it up forever made a transient refusal look like the
 * panel's permanent state, and because it outranks the phase note, a list that had
 * recovered still showed the old complaint above it.
 *
 * Only *one-off* messages expire. A phase note ("the webpage sidebar is folded",
 * "the list has ended") describes a state that is still true, so hiding it would
 * leave the reader with an unexplained panel and no way to know why it is empty.
 */
const FAILURE_NOTE_MS = 5000

/** Marker identifying our own region container. */
export const REGION_ATTRIBUTE = 'data-dshcb-region'

/**
 * What the sync pass should do with the sidebar region this tick.
 *
 * Extracted so the decision is testable without a host, a renderer or a live
 * sidebar: it is the whole of the "when do we take over the slot" rule.
 *
 * @param chat - whether the chat panel is the active main panel.
 * @param collapsed - whether the host reports the sidebar as the 56px rail.
 * @param regions - how many host region anchors were found.
 * @param useDshSidebar - whether the reader enabled the DSH-sidebar conversation list.
 * @returns `visible` takes the slot, `hidden` keeps it out of sight, `idle`
 * leaves everything exactly as it is, `release` hands the slot back.
 */
export function regionAction(
  chat: boolean,
  collapsed: boolean,
  regions: number,
  useDshSidebar = true,
): 'visible' | 'hidden' | 'idle' | 'release' {
  // Leaving chat mode or turning off the DSH-sidebar list hands the slot back.
  // The website sidebar remains available in both cases.
  if (!chat || !useDshSidebar) return 'release'
  // A host re-render unmounts and remounts the region, so for a tick or two the
  // anchor simply is not there. Treating that as "this host has no such slot"
  // disposed the list and built another — which is exactly what "the titles start
  // from the top after I click, while the highlight is right" looks like: a fresh
  // list at scroll 0 with the current conversation marked. Absence is transient,
  // so the only correct response is to change nothing and look again.
  if (regions === 0) return 'idle'
  // More than one anchor means we cannot tell which column is the sidebar.
  // Doing nothing is safer than guessing, and far safer than tearing down.
  if (regions > 1) return 'idle'
  // A collapsed rail keeps the list alive but invisible: disposing it there would
  // throw away the reader's scroll position on every collapse/expand cycle.
  return collapsed ? 'hidden' : 'visible'
}

/** Identity translator: the key itself until the first locale-bound update. */
const RAW_KEY: Translate = key => key

/** One row operation the reader asked for, waiting for or holding the guest. */
interface RowAction {
  kind: 'delete' | 'pin'
  url: string
  /** Meaningful for a pin: true pins the row, false unpins it. */
  pinned: boolean
  /** Identity used to drop only an exact duplicate request. */
  key: string
}

export interface SidebarWebRegionPorts {
  /** The validated website list; already cancellable and rate-limited. */
  readonly history: WebHistoryPort
  /** URL the guest currently shows, for the current-row marker. */
  guestUrl(): string
  /** Subscribe to guest navigation so the marker follows the embedded page. */
  subscribeGuest(listener: () => void): () => void
  /** Explicit user action: open one validated website conversation. */
  open(url: string): void
  /**
   * Explicit user action: read the page again, optionally scrolling its list.
   *
   * @param more - ask the page for its next batch.
   * @param expand - the click came from the reader, so a collapsed sidebarl on the
   * webpage may be opened for the duration of the read.
   */
  refresh(more: boolean, expand: boolean): void
  /**
   * Where a conversation the reader just opened actually landed.
   *
   * The website answers an id it no longer has by returning to the front page, so
   * a click is the first moment the mirror can learn a row is gone.
   * @param listener - requested conversation URL plus the guest's settled URL.
   * @returns an unsubscribe function.
   */
  onOpened(listener: (requested: string, landed: string) => void): () => void
  /**
   * Explicit user action: delete one conversation through the website's controls.
   *
   * Always one row, always triggered by the reader. Resolves to nothing because
   * the result is reported through the history mirror (a deleted row disappears)
   * or through the panel's error surface.
   * @param url - the validated conversation URL to delete.
   * @returns a promise that settles when the attempt finished.
   */
  deleteConversation(url: string): Promise<unknown>
  /**
   * Explicit user action: pin or unpin one conversation through the website.
   *
   * Same contract as {@link deleteConversation}: one row, reader-triggered, and
   * the result observed rather than assumed.
   * @param url - the validated conversation URL.
   * @param pinned - true to pin, false to unpin.
   * @returns a promise that settles when the attempt finished.
   */
  setPinned(url: string, pinned: boolean): Promise<unknown>
  /**
   * What the delete reader observed on the page when it refused, shown under the note.
   *
   * Only the delete produces this: it drives controls it cannot see, so when it
   * cannot identify one, the labels it did read are the only account of the page.
   */
  probe?(): string | undefined
}

export interface SidebarWebRegion {
  /** Our container; the caller inserts it next to the host's region. */
  readonly element: HTMLElement
  /** Apply labels for the current locale and render the current snapshot. */
  update(t: Translate): void
  /**
   * Put the reader back where they were after the caller had to re-attach the
   * container (a host re-render can move or replace the node we hang from).
   */
  restoreScroll(): void
  /** Show or hide the list without throwing its state away. */
  setVisible(visible: boolean): void
  dispose(): void
}

/** Write only when the value actually changes (see the note inside `render`). */
function setText(node: HTMLElement, value: string): void {
  if (node.textContent !== value) node.textContent = value
}

/** Set an attribute only when it differs, for the same reason as {@link setText}. */
function setAttr(node: HTMLElement, name: string, value: string): void {
  if (node.getAttribute(name) !== value) node.setAttribute(name, value)
}

/**
 * Build the region.
 * @param ports - data and actions this region needs.
 * @param scope - document used to create elements (injectable for tests).
 * @returns the region handle.
 */
export function createSidebarWebRegion(ports: SidebarWebRegionPorts, scope: Document = document): SidebarWebRegion {
  const element = scope.createElement('div')
  element.className = 'dshcb-web-region'
  element.setAttribute(REGION_ATTRIBUTE, 'active')

  const head = scope.createElement('div')
  head.className = 'dshcb-web-region-head'
  const title = scope.createElement('span')
  title.className = 'dshcb-web-region-title'
  const count = scope.createElement('span')
  count.className = 'dshcb-web-region-count'
  // No refresh button. The list now reaches the website's own end in one request,
  // and the "load more" row at the foot of the list already re-reads on demand, so a
  // second control in the header only offered a way to do the same thing twice.
  head.append(title, count)

  const search = scope.createElement('input')
  search.className = 'dshcb-web-region-search'
  search.setAttribute('type', 'search')

  const list = scope.createElement('div')
  list.className = 'dshcb-web-region-list'

  const note = scope.createElement('p')
  note.className = 'dshcb-note dshcb-web-region-note'

  // The "load more" control lives *inside* the scroller, as the last row. Two
  // toolbar-looking buttons stacked at the bottom read as duplicates; one row at
  // the end of the list is where a reader looks for more, and it scrolls away
  // once the list grows.
  const more = scope.createElement('button')
  more.className = 'dshcb-web-region-more'
  more.setAttribute('type', 'button')
  list.append(more)

  // No "only the loaded list" disclaimer either. It was true while one request
  // fetched one batch and the rest stayed behind a scroll; now a request keeps
  // pulling until the website itself stops, so the line described a limitation
  // that no longer exists and only made the reader distrust a complete list.
  /**
   * The row menu currently expanded, if any.
   *
   * At most one is open at a time, mirroring the site, so opening another closes
   * this one instead of leaving several floating over the list.
   */
  let openMenu: HTMLElement | undefined

  element.append(head, search, list, note)

  /**
   * Close an open row menu when the reader presses anywhere else.
   *
   * Registered on the document in the capture phase so a press on another row is
   * seen before that row's own handler opens its menu — otherwise two menus would
   * be open for an instant and the reader would see one flicker.
   */
  const closeMenuOnOutsidePress = (event: Event): void => {
    if (openMenu === undefined || disposed) return
    const path = event.composedPath()
    if (path.includes(openMenu)) return
    const owner = openMenu.parentElement
    if (owner !== null && path.includes(owner)) return
    openMenu.hidden = true
    owner?.querySelector('.dshcb-web-region-rowmenu-trigger')?.setAttribute('aria-expanded', 'false')
    openMenu = undefined
  }
  scope.addEventListener('pointerdown', closeMenuOnOutsidePress, true)

  /** Rows built by the last render, removed by the next one. */
  let rows: HTMLElement[] = []
  /**
   * Section headers currently in the list, keyed by the website's own label.
   *
   * Kept between renders so a header is moved rather than rebuilt: replacing it
   * on every render would flash the label each time a row settled.
   */
  const headings = new Map<string, HTMLElement>()
  /** Everything the last render put on screen, so an unchanged tick is a no-op. */
  let lastRowKey = ''
  let translate: Translate = RAW_KEY
  let query = ''
  let disposed = false
  /**
   * Item count at the moment the last automatic "load more" was asked for, or
   * -1 when none is outstanding. If the count has not grown by the next settle,
   * the page has nothing further to give and auto-loading stops until the user
   * asks again explicitly.
   */
  let askedAt = -1
  /** Consecutive settles that brought no new rows while a request was outstanding. */
  let staleSettles = 0
  let exhausted = false
  /** Earliest time another automatic request may fire, in ms. */
  let nextAutoAt = 0
  /** Scroll events before this instant came from our own offset restore. */
  let ignoreScrollUntil = 0
  /** Where the reader was, kept so a re-attach can put them back. */
  let rememberedOffset = 0
  /**
   * Row operations the reader asked for, waiting their turn.
   *
   * A delete or a pin drives the website's own menu and may navigate the guest,
   * so two can never run at once. The reader may still ask for another row while
   * one is in flight: that request queues here and starts once the previous one
   * settles. Dropping it silently is what made a second delete appear to do
   * nothing at all.
   */
  const rowQueue: RowAction[] = []
  /** The row operation running right now, or undefined when the queue is idle. */
  let activeRowAction: RowAction | undefined
  /**
   * The code of the last failed delete, shown under the list until the next one.
   *
   * A deletion the reader asked for must never fail silently: the whole point of
   * the named codes is that they say which step refused, so they are surfaced
   * rather than logged.
   */
  let deleteError: string | undefined
  /** The timer that clears a one-off failure note, or undefined. */
  let deleteErrorTimer: ReturnType<typeof setTimeout> | undefined

  const render = (): void => {
    if (disposed) return
    const state: WebHistoryState = ports.history.getSnapshot()
    const t = translate
    const items = state.items
    const needle = query.trim().toLocaleLowerCase()
    const visible = needle === '' ? items : items.filter(item => item.title.toLocaleLowerCase().includes(needle))
    const current = ports.guestUrl()
    const busy = state.loadingMore || state.refreshing
    // A failed delete outranks the phase note: the reader just pressed a button
    // and got nothing, so the reason is the most useful thing this line can say.
    // While a delete runs, say so: a queued request must not look like a dead
    // button just because the website's own menu is still busy with the previous one.
    const deleteNote = deleteError !== undefined
      ? t(ERROR_KEYS[deleteError as ErrorCode])
      : activeRowAction?.kind === 'delete' ? t('history.deleting') : ''
    const noteText = deleteNote !== '' ? deleteNote : phaseNote(state, visible.length, needle !== '', t)

    // Labels, note and button state are written in place, and each write is
    // guarded. That guard is not micro-optimisation: these writes are DOM
    // mutations, the host's observer reports them, and an unconditional write
    // would keep re-arming the sync pass.
    setText(title, t('history.title'))
    setText(count, String(items.length))
    setAttr(count, 'aria-label', t('history.count', { count: items.length }))
    setAttr(search, 'aria-label', t('history.search'))
    setAttr(search, 'placeholder', t('history.search'))
    // A request that came back with nothing new means the page has reached its end;
    // asking again on every scroll would just hammer it.
    //
    // But one quiet settle is not proof. The website fetches its next batch *after*
    // its own list scrolls, so the first read of a request can easily arrive before
    // the batch does — and concluding "ended" from that read is what made the second
    // bottom-reach do nothing forever: the rows appeared a moment later, but the
    // verdict had already been recorded. Two consecutive quiet settles are required,
    // and a settle while the page reports it is still loading never counts.
    if (askedAt >= 0 && !busy) {
      // Progress is measured on what the page rendered, not on the rows on screen.
      // Rows now outlive a narrower read, so after opening a conversation the site
      // has its first batch and the mirror has more: comparing lengths there would
      // call every batch the site *did* deliver "nothing new" and end the list at
      // whatever the reader had already loaded.
      if (state.rendered > askedAt) {
        askedAt = -1
        staleSettles = 0
        exhausted = false
      } else if (!state.loadingMore) {
        staleSettles++
        if (staleSettles >= 2) {
          askedAt = -1
          staleSettles = 0
          exhausted = true
        }
      }
    }
    setText(more, t(busy ? 'history.loadingMore'
      // A collapsed sidebar on the webpage is not "the list ended": nothing can be
      // read or scrolled there, so the control has to say what would fix it. The
      // row is the control, so the instruction belongs in the row.
      : state.phase === 'sidebar-closed' ? 'history.openSidebarToLoad'
        : exhausted ? 'history.retry' : 'history.loadMore'))
    const probe = ports.probe?.() ?? ''
    setText(note, probe === '' ? noteText : (noteText === '' ? probe : noteText + ' / ' + probe))
    // The search field is noise until there is something to search.
    const hideSearch = items.length === 0
    if (search.hidden !== hideSearch) search.hidden = hideSearch
    const hideNote = noteText === '' && (ports.probe?.() ?? '') === ''
    if (note.hidden !== hideNote) note.hidden = hideNote
    // Reaching the end does not disable the control: the end state *is* the
    // retry, so the reader gets one click instead of "read this, then go press
    // that other button". Nor is it disabled for a phase that cannot be read yet
    // (a collapsed webpage sidebar, a reloading page): the click then re-reads,
    // which is exactly how it becomes useful again the moment the reader expands
    // that sidebar. A disabled control here read as "the button is broken".
    if (more.disabled !== busy) more.disabled = busy
    setAttr(more, 'data-state', exhausted ? 'end' : 'more')

    // Order policy, and the whole reason this list no longer jumps:
    //
    //  - At the top, the website's own order wins. Nothing can be disturbed there
    //    because the reader is already at the beginning.
    //  - Once the reader has scrolled, the order is FROZEN: rows stay exactly
    //    where they are, gone conversations disappear, and genuinely new ones are
    //    appended at the end, where they cannot shift what is on screen.
    //
    // The site reorders its list around the active conversation on every
    // navigation, so "the titles start from the top again" was the reader's
    // position being re-derived from an order that had changed underneath it.
    // Freezing removes that whole class of problem instead of compensating for it:
    // no scroll arithmetic, nothing to restore, nothing to get wrong.
    const target = atTop() ? visible : frozenOrder(visible)
    // The section label belongs in the key: a rename that only changes which
    // section a row is filed under still has to redraw the headers.
    const key = JSON.stringify(target.map(item => [item.url, item.title, item.group ?? '', item.pinned === true]))
    if (key !== lastRowKey) {
      lastRowKey = key
      reconcile(target)
    }
    markCurrent(current)
  }

  /** Whether the reader is still at the beginning of the list. */
  const atTop = (): boolean => (list.scrollTop ?? 0) <= 4

  /**
   * The order the reader is already looking at, with only the edges changing.
   *
   * Existing rows keep their relative positions; conversations that vanished are
   * dropped; conversations that are new go to the end so that inserting them
   * cannot push anything the reader is watching out of view.
   * @param visible - what the website now reports, in its own order.
   * @returns the order to render.
   */
  const frozenOrder = (visible: WebHistoryItem[]): WebHistoryItem[] => {
    const pending = new Map(visible.map(item => [item.url, item]))
    const kept: WebHistoryItem[] = []
    for (const node of rows) {
      const item = pending.get(node.dataset.webUrl ?? '')
      if (item === undefined) continue
      // A row the page has since *pinned* does not stay where it was: pinning is the
      // reader saying "put this on top", so it moves to the front even while the
      // rest of the order is frozen. Leaving it to be appended at the tail (the
      // normal rule for a row that is new to the reader) put a freshly pinned
      // conversation at the bottom of a hundred rows, which reads as "pinning did
      // nothing" — and was reported exactly that way.
      if (item.pinned === true) continue
      kept.push(item)
      pending.delete(item.url)
    }
    const pinned = visible.filter(item => item.pinned === true)
    for (const item of pinned) pending.delete(item.url)
    return [...pinned, ...kept, ...pending.values()]
  }

  /**
   * Bring the rendered rows in line with `visible`, reusing every node it can.
   *
   * Nodes are matched by URL, so a moved conversation keeps its element: the
   * browser can move a node without the text flickering. Only genuinely new
   * titles get new nodes and only vanished ones are removed.
   * @param visible - the rows that should be on screen, in order.
   */
  /**
   * Rebuild the list to match `visible`, reusing rows that are still present.
   *
   * `rows` holds the *wrapper* of each row rather than the row button itself,
   * because the wrapper is what the list positions and what carries the sibling
   * delete control. The row button inside is found again by attribute, so a
   * renamed conversation updates the same node instead of being rebuilt.
   */
  const reconcile = (visible: WebHistoryItem[]): void => {
    // The current state of every row on screen, for the menu's pin entry to read at
    // press time rather than from a stale closure.
    pinState.clear()
    for (const item of visible) pinState.set(item.url, item)
    const sequence: HTMLElement[] = []
    /**
     * The section currently being emitted.
     *
     * Headers are emitted from *runs* rather than per row: a header appears when
     * the section changes, so a list whose rows carry the same label never
     * repeats it. That also keeps the frozen order honest — a conversation
     * appended at the end while the reader is scrolled can still open a new run
     * without duplicating a header that is already above them.
     */
    let shown: string | undefined
    const used = new Set<string>()
    for (const item of visible) {
      const group = item.group
      if (group !== undefined && group !== '' && group !== shown) {
        shown = group
        used.add(group)
        let heading = headings.get(group)
        if (heading === undefined) {
          heading = scope.createElement('div')
          heading.className = 'dshcb-web-region-group'
          // A presentational label, not a heading level: the column already has a
          // title, and a nested `h2` set would be read out as document structure
          // that this mirror does not actually have.
          heading.setAttribute('role', 'presentation')
          headings.set(group, heading)
        }
        // The text is the website's own — 今天, 昨天, 7 天内, 30 天内, or a month.
        setText(heading, group)
        sequence.push(heading)
      }
      const reused = rows.find(node => node.dataset.webUrl === item.url)
      if (reused === undefined) {
        const wrapper = rowWithMenu(item)
        wrapper.dataset.webUrl = item.url
        sequence.push(wrapper)
        continue
      }
      const button = reused.querySelector<HTMLElement>('.dshcb-web-region-row')
      if (button !== null) {
        // A reused node still has to reflect a renamed conversation, otherwise the
        // list would keep showing the title it was created with.
        setText(button, item.title)
        setAttr(button, 'title', item.title)
      }
      // The menu's pin entry follows the page too. Without this a reused row kept
      // the label it was built with, so a conversation pinned on the website — or
      // pinned from this very menu — kept offering "置顶" and could never be
      // unpinned from here. That is a state the reader changes while watching, so
      // it has to be able to change back.
      const pin = reused.querySelector<HTMLElement>('.dshcb-web-region-menu-pin')
      if (pin !== null) labelPinEntry(pin, item)
      sequence.push(reused)
    }
    const next = sequence.filter(node => node.classList.contains('dshcb-web-region-rowwrap'))
    // Headers for sections the page no longer reports are dropped with their rows.
    for (const [text, node] of headings) {
      if (used.has(text)) continue
      headings.delete(text)
      node.remove()
    }
    const keep = new Set(next)
    for (const node of rows) if (!keep.has(node)) node.remove()
    // Walk the target order, moving only what is out of place.
    for (const [index, node] of sequence.entries()) {
      const current = list.children[index]
      if (current !== node) list.insertBefore(node, current ?? more)
    }
    // Rows that are no longer wanted were removed above; a header left over from
    // the previous render is only reachable here.
    // The control always closes the list.
    list.appendChild(more)
    rows = next
    // Nothing to restore: while the reader is scrolled the order is frozen, and at
    // the top the scroll offset is 0 by definition. Writing a scroll offset here
    // was the fragile part of this feature — it depended on layout being current,
    // on the anchor row still existing, and on no other code touching the
    // scroller. Not needing it is stronger than getting it right.
  }

  /**
   * Put the reader back where they were after the container was re-attached.
   *
   * Only ever called for a *re-attach* — the host detached our element and put it
   * back, which resets a scroller to 0. It must never be called on an ordinary
   * render: writing `scrollTop` while the reader is mid-gesture is what made the
   * wheel appear dead, because every sync pass put the offset back to a value
   * captured moments earlier.
   */
  const restoreScroll = (offset: number): void => {
    ignoreScrollUntil = Date.now() + 300
    list.scrollTop = offset
  }

  /** Move the current-conversation marker without rebuilding a single row. */
  const markCurrent = (current: string): void => {
    for (const wrapper of rows) {
      // The marker belongs on the row button — that is the element the stylesheet
      // highlights — while the wrapper is what `rows` holds.
      const button = wrapper.querySelector<HTMLElement>('.dshcb-web-region-row')
      if (button === null) continue
      const isCurrent = wrapper.dataset.webUrl === current
      if (isCurrent) {
        if (button.getAttribute('aria-current') !== 'page') button.setAttribute('aria-current', 'page')
      } else if (button.hasAttribute('aria-current')) button.removeAttribute('aria-current')
    }
  }

  /**
   * Put one row operation in line, or ignore an exact repeat already waiting.
   *
   * A different conversation is a new request and is kept even while another one
   * is running. The same entry asked for twice in a row is a repeat of the same
   * sentence — for a delete it would only find the row already gone.
   */
  const enqueueRowAction = (kind: RowAction['kind'], item: WebHistoryItem, pinned: boolean): void => {
    if (disposed) return
    const key = kind === 'delete' ? `delete:${item.url}` : `pin:${item.url}:${pinned ? 'true' : 'false'}`
    if (activeRowAction?.key === key || rowQueue.some(queued => queued.key === key)) return
    rowQueue.push({ kind, url: item.url, pinned, key })
    if (activeRowAction === undefined) void drainRowActions()
    else render()
  }

  /**
   * Run queued row operations strictly one after another.
   *
   * Each one drives the website's own menu and may navigate between rows, so
   * overlapping them would race the guest; waiting their turn is the only shape
   * the site supports. Every request still gets its own result, in the order the
   * reader asked. A refusal is reported through the note line and the queue
   * continues: one refused row must not cancel the others the reader asked for.
   */
  const drainRowActions = async (): Promise<void> => {
    while (rowQueue.length > 0) {
      if (disposed) break
      const next = rowQueue.shift()
      if (next === undefined) break
      activeRowAction = next
      deleteError = undefined
      render()
      const fallback = next.kind === 'delete' ? 'WEB_DELETE_FAILED' : (next.pinned ? 'WEB_PIN_FAILED' : 'WEB_UNPIN_FAILED')
      try {
        // oxlint-disable-next-line eslint/no-await-in-loop -- row operations must run one at a time.
        const result = await Promise.resolve(next.kind === 'delete'
          ? ports.deleteConversation(next.url)
          : ports.setPinned(next.url, next.pinned))
        // A refusal has to be visible. Reporting it through the note line is what
        // turns "nothing happened" into "here is why nothing happened".
        const failure = describeDeleteFailure(result, fallback)
        if (failure !== undefined) reportDeleteError(failure)
      } catch {
        reportDeleteError(fallback)
      }
      activeRowAction = undefined
    }
    activeRowAction = undefined
    if (!disposed) render()
  }

  /**
   * Delete one row.
   *
   * The reader asked for this: pressing delete in the row menu now deletes, with
   * no second question. The menu entry is the whole decision. What replaces the
   * confirmation is recoverability of information, not a prompt: the row is only
   * removed once the website confirms, a refusal is shown in the note line, and
   * the website's own undo/history remains what it was.
   *
   * A second delete asked for while this one is running is queued, not dropped.
   */
  const deleteNow = (item: WebHistoryItem): void => {
    enqueueRowAction('delete', item, false)
  }

  /** Publish the reason a delete failed so the note line can show it. */
  const reportDeleteError = (code: string): void => {
    deleteError = code
    // The note is news, not a state: it says what just refused, and the reader has
    // read it long before five seconds are up. Re-arming on every new failure keeps
    // the latest one visible for its full time instead of expiring mid-sentence.
    if (deleteErrorTimer !== undefined) clearTimeout(deleteErrorTimer)
    deleteErrorTimer = setTimeout(() => {
      deleteErrorTimer = undefined
      deleteError = undefined
      if (!disposed) render()
    }, FAILURE_NOTE_MS)
    if (!disposed) render()
  }

  /**
   * Pin or unpin one row, immediately.
   *
   * No confirmation, for the same reason as delete: the menu entry is the decision.
   * The difference is that this one is reversible, so the risk is lower still.
   * @param item - the row.
   * @param pinned - the state the reader asked for.
   */
  const togglePin = (item: WebHistoryItem, pinned: boolean): void => {
    enqueueRowAction('pin', item, pinned)
  }

  /**
   * Read the failure code out of whatever the port returned.
   *
   * The port resolves rather than rejecting on a refusal, so the code has to be
   * unpacked from the result envelope. Anything unrecognisable still counts as a
   * failure — an unknown shape must not be mistaken for success.
   * @param result - whatever the port resolved to.
   * @param fallback - the code to use when the refusal names none.
   */
  const describeDeleteFailure = (result: unknown, fallback = 'WEB_DELETE_FAILED'): string | undefined => {
    if (typeof result !== 'object' || result === null) return fallback
    const envelope = result as { ok?: unknown; error?: { code?: unknown } }
    if (envelope.ok === true) { deleteError = undefined; return undefined }
    return typeof envelope.error?.code === 'string' ? envelope.error.code : fallback
  }

  /**
   * The rows exactly as the last render saw them, by URL.
   *
   * The menu's pin entry needs the row's *current* state at press time, and a click
   * handler closes over the row it was built with. Reading through this map means a
   * conversation pinned a moment ago offers Unpin immediately, without rebuilding
   * its row — and the label and the action can never disagree.
   */
  const pinState = new Map<string, WebHistoryItem>()

  /**
   * Point the menu's pin entry at the action the page now shows for this row.
   * @param entry - the row menu's pin/unpin button.
   * @param item - the row as the latest read describes it.
   */
  const labelPinEntry = (entry: HTMLElement, item: WebHistoryItem): void => {
    const pinned = item.pinned === true
    setText(entry, translate(pinned ? 'history.unpinRow' : 'history.pinRow'))
    setAttr(entry, 'aria-label', translate(pinned ? 'history.unpinRowLabel' : 'history.pinRowLabel', { title: item.title }))
    setAttr(entry, 'data-pinned', pinned ? 'true' : 'false')
  }

  const row = (item: WebHistoryItem): HTMLElement => {
    const button = scope.createElement('button')
    button.className = 'dshcb-web-region-row'
    button.setAttribute('type', 'button')
    button.setAttribute('title', item.title)
    // The row carries its own target: `markCurrent` identifies the current one by
    // comparing this attribute, so no rebuild is needed when the page navigates.
    button.setAttribute('data-web-url', item.url)
    button.textContent = item.title
    button.addEventListener('click', () => { ports.open(item.url) })
    return button
  }

  /**
   * One row plus its delete control.
   *
   * The control is a sibling of the row rather than a child because the row is a
   * single button: nesting a button inside a button is invalid HTML and the inner
   * one would never receive the click. It stays hidden until the row is hovered or
   * focused, so the list still reads as a list of conversations.
   */
  /**
   * One row plus its "…" menu, mirroring the website's own row chrome.
   *
   * The reader asked for the same shape as the site: a small ellipsis button that
   * opens a short menu, rather than a permanent red "delete" label on every row.
   * That is also the calmer surface — a list where every row advertises deletion
   * reads as a management screen.
   *
   * Right-click opens the same menu rather than deleting. With the confirmation
   * gone, a stray right-click must still not be able to remove a conversation:
   * it opens the menu, and the menu entry is the deliberate act.
   */
  const rowWithMenu = (item: WebHistoryItem): HTMLElement => {
    const wrapper = scope.createElement('div')
    wrapper.className = 'dshcb-web-region-rowwrap'
    const button = row(item)
    wrapper.append(button)

    const menu = scope.createElement('div')
    menu.className = 'dshcb-web-region-menu'
    menu.hidden = true
    const menuDelete = scope.createElement('button')
    menuDelete.className = 'dshcb-web-region-menu-delete'
    menuDelete.setAttribute('type', 'button')
    menuDelete.textContent = translate('history.deleteRow')
    menuDelete.setAttribute('aria-label', translate('history.deleteRowLabel', { title: item.title }))
    menuDelete.addEventListener('click', event => {
      event.stopPropagation()
      menu.hidden = true
      openMenu = undefined
      // The menu entry *is* the decision: the reader opened a menu and picked
      // Delete from it. There is no second question.
      deleteNow(item)
    })
    menu.append(menuDelete)

    /**
     * Pin or unpin, whichever the website says applies to this row.
     *
     * The label is read from the mirror's own knowledge of the page, not guessed:
     * `pinned` is only set when the reader observed the row in the website's pinned
     * section. A row whose state is unknown therefore offers 置顶, which is the safe
     * direction — offering 取消置顶 on a row that may already be unpinned would be
     * an action the reader never asked for.
     */
    const menuPin = scope.createElement('button')
    menuPin.className = 'dshcb-web-region-menu-pin'
    menuPin.setAttribute('type', 'button')
    labelPinEntry(menuPin, item)
    menuPin.addEventListener('click', event => {
      event.stopPropagation()
      menu.hidden = true
      openMenu = undefined
      // Read the direction at press time from the row's current state rather than
      // from the closure: the reader may have pinned it a moment ago, and the label
      // and the action must never disagree.
      const nowPinned = pinState.get(item.url)?.pinned === true
      togglePin(item, !nowPinned)
    })
    // Above Delete: pinning is reversible, deleting is not, so the permanent action
    // sits last where a mis-click is least likely.
    menu.prepend(menuPin)

    const trigger = scope.createElement('button')
    trigger.className = 'dshcb-web-region-rowmenu-trigger'
    trigger.setAttribute('type', 'button')
    trigger.setAttribute('aria-haspopup', 'menu')
    trigger.setAttribute('aria-expanded', 'false')
    trigger.setAttribute('aria-label', translate('history.rowMenuLabel', { title: item.title }))
    trigger.textContent = '⋯'
    /** Open this row's menu, closing any other. */
    const openThisMenu = (): void => {
      if (openMenu !== undefined && openMenu !== menu) {
        openMenu.hidden = true
        openMenu.previousElementSibling?.setAttribute?.('aria-expanded', 'false')
      }
      menu.hidden = false
      trigger.setAttribute('aria-expanded', 'true')
      openMenu = menu
    }
    // Right-click opens the menu instead of deleting: with no confirmation left,
    // the deliberate act has to be the menu entry, not a stray right-click.
    button.addEventListener('contextmenu', event => {
      event.preventDefault()
      openThisMenu()
    })
    trigger.addEventListener('click', event => {
      event.stopPropagation()
      if (openMenu !== undefined && openMenu !== menu) {
        openMenu.hidden = true
        openMenu.previousElementSibling?.setAttribute?.('aria-expanded', 'false')
      }
      menu.hidden = !menu.hidden
      trigger.setAttribute('aria-expanded', String(!menu.hidden))
      openMenu = menu.hidden ? undefined : menu
    })

    wrapper.append(trigger, menu)
    return wrapper
  }

  /**
   * Ask the page for one more batch; shared by the row and the scroll trigger.
   *
   * Both paths may open a collapsed webpage sidebar, because both are the reader
   * asking for more: clicking the end row, or scrolling to the bottom of the list
   * they are already using. Nothing behind their back does it — a background poll
   * never asks for more at all.
   *
   * @param force - true when the reader clicked the row. A click must always reach
   * the page even in a bad phase, because re-reading is the only thing that can
   * change that phase; the scroll trigger stays gated on a readable list.
   */
  const askForMore = (force = false): void => {
    const state = ports.history.getSnapshot()
    if (exhausted || state.loadingMore || state.refreshing) return
    if (!force && state.phase !== 'ready') return
    askedAt = state.rendered
    staleSettles = 0
    nextAutoAt = Date.now() + AUTO_COOLDOWN_MS
    ports.refresh(true, true)
  }

  more.addEventListener('click', () => {
    // An ended list is retried by asking for more *again*, because that is what
    // ended: the previous "more" came back with nothing new. Re-reading the same
    // list would return the same rows and leave the reader clicking twice — which
    // is the second step this control exists to remove.
    if (exhausted) {
      exhausted = false
      askedAt = -1
    }
    askForMore(true)
  })
  /**
   * Take the wheel directly, instead of relying on the browser to scroll.
   *
   * The reader reported twice that the wheel did nothing over this list, and the
   * scrollbar *was* visible both times — so the list could scroll, the gesture just
   * never reached it. The sidebar around us is host chrome: a scroll column that
   * will happily claim a wheel for itself, and the plugin has no say over what it
   * does with the event.
   *
   * `passive: false` plus `preventDefault` is what makes this list the owner of the
   * gesture: the scroll is performed here, explicitly, from `deltaY`, and no
   * ancestor gets to act on the same wheel. Keyboard and scrollbar dragging are
   * untouched — this only adds a listener, it does not replace the scroller.
   */
  list.addEventListener('wheel', event => {
    // Normalise line/page deltas to pixels, because a wheel in "line" mode reports
    // a count of lines rather than a distance and would move the list by ~3px.
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? list.clientHeight : 1
    const delta = event.deltaY * unit
    if (delta === 0 || list.scrollHeight <= list.clientHeight) return
    const before = list.scrollTop
    list.scrollTop = before + delta
    // Only claim the gesture when the list actually moved. At either end it must
    // stay unclaimed, so the sidebar behind can do whatever it normally would
    // rather than the reader hitting a dead zone at the top and bottom.
    if (list.scrollTop !== before) {
      event.preventDefault()
      rememberedOffset = list.scrollTop
    }
  }, { passive: false })
  // Reaching the bottom of the loaded list is the same intent as pressing "more",
  // so it does that instead of making the reader hunt for a button. It is still
  // purely reader-driven: no timer, no background polling of the page.
  list.addEventListener('scroll', () => {
    rememberedOffset = list.scrollTop
    if (Date.now() < ignoreScrollUntil) return
    if (Date.now() < nextAutoAt) return
    const room = list.scrollHeight - list.scrollTop - list.clientHeight
    if (room > BOTTOM_SLACK_PX) return
    askForMore()
  })
  search.addEventListener('input', () => {
    // Read the element rather than the event: the value is what the field holds
    // after the browser's own editing, including IME composition results. The
    // type check also covers a host DOM that reports no value at all.
    const value: unknown = (search as HTMLInputElement).value
    query = typeof value === 'string' ? value : ''
    render()
  })

  const offHistory = ports.history.subscribe(render)
  const offGuest = ports.subscribeGuest(render)
  // A row that navigates but lands somewhere else is a conversation the website
  // deleted: it answers an unknown id by going back to the front page. Dropping the
  // row is not a guess — the click is the evidence — and the re-read that follows
  // brings the rest of the list back in step, which is what the reader asked for
  // after seeing "该对话不存在".
  /**
   * One pending re-read for a run of self-navigations, or undefined.
   *
   * A mount commits several documents in a row, and each one would otherwise read
   * the list. Collapsing them needs exactly one timer, and it must die with the
   * element or a collapsed panel would keep reading a page nobody is showing.
   */
  let navigatedReadTimer: ReturnType<typeof setTimeout> | undefined
  const offOpened = ports.onOpened((requested, landed) => {
    if (disposed) return
    // The reader navigated the page themselves — the site's own New Chat, or a
    // conversation opened inside the webview. The list is re-read, because that is
    // how a conversation the website just titled stops reading 新对话: the title
    // exists only on the page, and the mirror's idle poll is 30 seconds away.
    if (requested === '') {
      // One settling document, one read.
      //
      // The reader's own probe showed seven `:navigated` reads clustered in 1.8
      // seconds when entering chat mode. Mounting the guest commits a run of
      // documents — the boot page, the real page, the post-login reload — and each
      // commit is a new revision, so each one was reported here as "the reader
      // navigated" and immediately read the list. Seven reads per mount, each one
      // landing while the website was still restoring its own sidebar.
      //
      // Coalescing at this end is the honest fix: the reports are all true, and each
      // read is *correct* on its own — there are simply more of them than the fact
      // needs. The first report schedules the read, the rest join it, and the read
      // happens once the page has stopped committing documents.
      if (navigatedReadTimer !== undefined) return
      navigatedReadTimer = setTimeout(() => {
        navigatedReadTimer = undefined
        if (!disposed) void ports.history.refresh(false, false)
      }, 400)
      return
    }
    if (landed === requested) return
    let landing: URL
    try { landing = new URL(landed) } catch { return }
    if (landing.origin !== WEB_ORIGIN) return
    // Only "the site sent me to its own front page or another conversation" counts.
    // Landing on sign-in says the session ended, not that the row is wrong.
    const refused = landing.pathname === '/' || webConversationUrl(landed) !== undefined
    if (!refused) return
    ports.history.forget(requested)
    void ports.history.refresh(false, false)
  })

  return {
    element,
    update(t) {
      if (disposed) return
      translate = t
      render()
    },
    restoreScroll() {
      if (disposed || rememberedOffset <= 0) return
      restoreScroll(rememberedOffset)
    },
    setVisible(visible) {
      if (disposed || element.hidden === !visible) return
      element.hidden = !visible
      if (visible) this.restoreScroll()
    },
    dispose() {
      if (disposed) return
      disposed = true
      if (navigatedReadTimer !== undefined) clearTimeout(navigatedReadTimer)
      navigatedReadTimer = undefined
      if (deleteErrorTimer !== undefined) clearTimeout(deleteErrorTimer)
      deleteErrorTimer = undefined
      offHistory()
      offGuest()
      offOpened()
      scope.removeEventListener('pointerdown', closeMenuOnOutsidePress, true)
      openMenu = undefined
      for (const rowNode of rows) rowNode.remove()
      rows = []
      headings.clear()
      element.remove()
    },
  }
}

/**
 * The one note line for the current phase.
 *
 * Ordered so a failure outranks an empty list: "we could not read it" and
 * "the website shows nothing" are different facts and must not be merged.
 *
 * @param state - current mirror state.
 * @param matching - rows left after the local filter.
 * @param filtering - whether the search field has text.
 * @param t - translator.
 * @returns the note text, or `''` for "nothing to say".
 */
function phaseNote(state: WebHistoryState, matching: number, filtering: boolean, t: Translate): string {
  // While rows are still on screen, a transient phase is not news: the page is
  // re-loading behind a list the reader is already using. Announcing it made the
  // note blink on every navigation, which is the other half of what "the sidebar
  // refreshes on every click" looked like. A terminal phase still speaks — except
  // a collapsed webpage sidebar, which the end row itself reports, so saying it
  // twice would just be noise above the list.
  if (state.items.length > 0 && (state.phase === 'loading' || state.phase === 'paused'
    || state.phase === 'sidebar-closed')) return ''
  if (state.error !== undefined) return errorText(t, state.error)
  if (state.phase === 'signed-out') return t('history.signIn')
  if (state.phase === 'sidebar-closed') return t('history.openSidebar')
  if (state.phase === 'loading') return t('history.loading')
  if (state.phase === 'unavailable') return t('error.WEB_HISTORY_UNAVAILABLE')
  if (state.phase === 'paused') return t('history.paused')
  if (state.phase === 'error') return t('error.WEB_HISTORY_UNAVAILABLE')
  if (state.phase === 'ready' && matching === 0) return t(filtering ? 'history.noMatch' : 'history.empty')
  return ''
}
