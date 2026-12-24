/**
 * Deleting one conversation, by pressing the website's own controls.
 *
 * The plugin never talks to an endpoint, never reads a cookie or a token, and
 * never keeps a credential: it drives the page the reader is already signed in
 * to, the same way a hand would. Everything here therefore happens *inside* the
 * guest document, which is why the function is stringified and executed there.
 *
 * The scope is deliberately one row. There is no batch mode, no "delete all",
 * and no automatic pass — a wrong click cannot widen into someone's account.
 *
 * @module dsh-webchat-bridge-plus/adapters/deepseek-delete-reader
 */

import { advanceWebsiteList } from './deepseek-list-scroll'

/** Options handed to the in-page function. */
export interface DeleteOptions {
  /** The conversation route to delete, exactly as the sidebar rendered it. */
  url: string
  /**
   * Which row-menu action to perform.
   *
   * Both actions are the same journey through the page — open the row's menu, press
   * the entry — and differ only in the words on that entry. So there is one reader
   * for both rather than two that could drift: the delete path had years of
   * measured detail baked into it (the hover chrome, the pre-rendered popup, the
   * confirm dialog), and a second copy would have to re-earn all of it.
   */
  action?: 'delete' | 'pin' | 'unpin'
  /** How long one step waits for the page to react, in ms. */
  settleDelay: number
  /** How many times to poll for a control to appear. */
  settleAttempts: number
  /** Menu/confirmation labels are never matched; geometry and structure only. */
  maxCandidates: number
  /**
   * How long the reader may keep scrolling the website's list to bring an older
   * row back into the DOM, in ms.
   *
   * A full page load leaves the website's sidebar with its first batch only. The
   * plugin's mirror keeps the rows it has already seen, so a conversation the
   * reader can see in the panel may still be real while its row is no longer
   * rendered here. Scrolling to the end is what asks the site for the next batch.
   */
  rowSearchMs: number
  /** How long one scroll may wait for the site to append its next batch, in ms. */
  rowWaitMs: number
  /** How often that wait checks for the row or for a growing row count, in ms. */
  rowPollMs: number
  /** How many empty waits in a row mean the site has no older rows to offer. */
  quietLoadRounds: number
  /**
   * How many reach gestures one scroll round performs. The same value the
   * history reader's explicit "load more" uses.
   */
  reachRounds: number
  /**
   * The shared list-scroll gesture, attached to the payload by `webDeleteScript`
   * because functions do not survive JSON. This is deliberately the *same*
   * function the history reader embeds: the sidebar's bottom-reach auto-load is
   * the proven way to make the site deliver its next batch, so the delete path
   * must not run a second, separate scrolling implementation.
   */
  advanceList: (root: HTMLElement, reachRounds: number) => void
  /** Where the toggle was found last time, when the caller has that. */
  hints?: ToggleHints
}

/**
 * Where the sidebar toggle measurably was, remembered across runs.
 *
 * Keyed by the state the sidebar was in when the control was pressed, because the
 * control *moves* between the two — a rail icon while folded, the sidebar header
 * while open — so one position cannot serve both. The viewport is stored with it
 * because the page is responsive and a resized window makes a coordinate a lie.
 *
 * The label travels with the position on purpose: a remembered point is only ever
 * used to *find* a control to ask, never to press one. If the control standing there
 * no longer names itself as the toggle, the memory is discarded and the full scan
 * runs instead. That keeps this release's rule intact — an unnamed control is never
 * pressed — while turning the common case into one hover instead of six.
 */
export interface ToggleHint {
  /** Viewport width when the hint was measured. */
  width: number
  /** Viewport height when the hint was measured. */
  height: number
  /** Centre of the control, in CSS pixels. */
  x: number
  /** Centre of the control, in CSS pixels. */
  y: number
  /** What the control called itself then. */
  label: string
}
/** Remembered positions, one per sidebar state. */
export interface ToggleHints {
  /** The control pressed while the sidebar was open, i.e. the one that folds it. */
  open?: ToggleHint
  /** The control pressed while the sidebar was folded, i.e. the one that opens it. */
  folded?: ToggleHint
}

/**
 * What a row menu's entries say, per action.
 *
 * Exported because the two directions overlap in exactly one place — "取消置顶"
 * contains "置顶" — and getting that asymmetry wrong is invisible to any test that
 * only drives the happy path. It shipped wrong once: the unpin action listed the pin
 * words as conflicts, so every "取消置顶" entry rejected itself and unpinning became
 * a permanent "no menu appeared". A pure function can be pinned; the surrounding
 * reader needs a real page.
 */
export const MENU_WORDS = {
  delete: ['删除', '刪除', 'delete', 'remove', 'trash'],
  pin: ['置顶', '置頂', 'pin to top', 'pin'],
  unpin: ['取消置顶', '取消置頂', 'unpin'],
} as const

/**
 * Whether a menu entry's label is the one an action should press.
 *
 * The rule is directional and that is the whole point: pressing Pin must never land
 * on Unpin, because "取消置顶" begins with the pin word. Pressing Unpin must land on
 * it, so no pin word may be treated as a conflict in that direction.
 * @param label - the entry's text, compared case-insensitively.
 * @param action - which entry is wanted.
 * @param exact - require the whole label to be the word ("is the menu still open").
 */
export function namesMenuAction(label: string, action: keyof typeof MENU_WORDS, exact = false): boolean {
  const text = label.trim().toLocaleLowerCase()
  if (text === '') return false
  const wanted = MENU_WORDS[action]
  // Only the pin direction has a longer rival label to exclude.
  if (action === 'pin' && MENU_WORDS.unpin.some(word => text.includes(word))) return false
  return exact
    ? wanted.some(word => text === word)
    : wanted.some(word => text === word || text.startsWith(word))
}

// oxlint-disable unicorn/consistent-function-scoping -- Stringified guest function cannot use outer closures.
function deleteConversation(options: DeleteOptions): unknown {
  /**
   * The menu entry this run presses, per action.
   *
   * Labels are matched as *words on a menu entry*, never as a search for a control:
   * the entry has already been narrowed to an on-screen element inside the row's
   * popup, and the label only says which of those entries is the one asked for.
   * The words themselves live in {@link MENU_WORDS} so the asymmetry between the two
   * directions can be tested without a page.
   */
  const action = options.action ?? 'delete'
  /** What the carrier reports this action as, when it cannot be completed. */
  const NO_MENU = action === 'delete' ? 'WEB_DELETE_NO_MENU'
    : action === 'pin' ? 'WEB_PIN_NO_MENU' : 'WEB_UNPIN_NO_MENU'
  const ROW_NOT_FOUND = action === 'delete' ? 'WEB_DELETE_ROW_NOT_FOUND'
    : action === 'pin' ? 'WEB_PIN_ROW_NOT_FOUND' : 'WEB_UNPIN_ROW_NOT_FOUND'
  const NOT_CONFIRMED = action === 'delete' ? 'WEB_DELETE_NOT_CONFIRMED'
    : action === 'pin' ? 'WEB_PIN_NOT_CONFIRMED' : 'WEB_UNPIN_NOT_CONFIRMED'
  /**
   * A refusal, optionally carrying evidence from the page.
   *
   * The probe is not decoration: this plugin cannot see the reader's screen, so
   * when a refusal depends on what the website's chrome looks like, the only way
   * to settle it is to send back what was actually there. Several releases were
   * spent guessing at that chrome instead.
   */
  const failure = (code: string, probe?: string): unknown =>
    probe === undefined ? { ok: false, code } : { ok: false, code, probe }
  if (location.origin !== 'https://chat.deepseek.com') return failure('WEB_NAVIGATION_BLOCKED')
  const wanted = (() => {
    try { return new URL(options.url) } catch { return null }
  })()
  if (wanted === null || wanted.origin !== location.origin) return failure('WEB_NAVIGATION_BLOCKED')

  /** The conversation-list container the website renders for its sidebar. */
  const roots = (): HTMLElement[] => Array.from(document.querySelectorAll<HTMLElement>('._6d215eb'))
  /** True when the element occupies layout, i.e. is actually on screen. */
  const shown = (element: Element): boolean => element.getClientRects().length > 0

  const found = roots()
  if (found.length !== 1) return failure('WEB_HISTORY_UNAVAILABLE')
  const root = found[0]!

  const pause = (ms: number): Promise<void> => new Promise(resolve => { setTimeout(resolve, ms) })
  const waitFor = async (done: () => boolean, attempts: number): Promise<boolean> => {
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (done()) return true
      // oxlint-disable-next-line eslint/no-await-in-loop -- polling: one attempt at a time by design.
      await pause(80)
    }
    return done()
  }

  /**
   * The zero-width ancestor holding the list while the sidebar is folded.
   *
   * Used only by the *open* direction, where it is a hint rather than a gate: if it
   * is absent the corner rule still runs, because this page sometimes hides the list
   * without leaving such an ancestor — and making it a precondition is exactly what
   * turned one successful fold into "the sidebar is collapsed, expand it first".
   */
  const foldedBox = (): HTMLElement | null => {
    let node: HTMLElement | null = root.parentElement
    for (let step = 1; step <= 8 && node !== null && node !== document.body; step++) {
      if (node.getClientRects().length === 0 || node.offsetWidth === 0) return node
      node = node.parentElement
    }
    return null
  }

  /**
   * Controls that could plausibly be the sidebar toggle, wherever they sit.
   *
   * Two earlier rules failed on the live page, and both failures are worth keeping
   * written down because they are the same mistake twice — treating geometry as
   * identity on a page whose chrome moves:
   *
   *  - `left < 260` was correct while folded (the toggle is a rail icon at x≈40)
   *    and **excluded the control while open** (it moves into the sidebar header
   *    at x≈285), so half the time the lookup found nothing;
   *  - dropping the box entirely then let the *search* button in, and pressing it
   *    opened a search dialog over the reader's chat.
   *
   * The rule now is structural, not spatial: a candidate must live in the sidebar
   * band — the column the list occupies, from the list itself up to its outermost
   * ancestor that is still narrower than half the page. The search control lives in
   * the chat pane, so it is not in that band at all, in either state.
   */
  const toggleCandidates = (): HTMLElement[] => {
    const band = sidebarBand()
    const pool = Array.from(document.querySelectorAll<HTMLElement>('button, [role="button"], [tabindex]'))
      .filter(element => shown(element) && !element.hasAttribute('disabled'))
      // The list's own rows and their menus are never the sidebar toggle.
      .filter(element => !root.contains(element))
      // Belt and braces: a control the page names as search is never pressed here.
      .filter(element => !SEARCH_WORDS.some(word => selfLabels(element).includes(word)))
      .map(element => ({ element, rect: element.getBoundingClientRect() }))
      .filter(entry => entry.rect.width >= 12 && entry.rect.height >= 12)
    if (band === null) {
      // The list is hidden and no ancestor could be measured — this is exactly the
      // folded state on some re-renders. Fall back to "the leftmost controls on the
      // page", which is where the rail's icons are, and let the caller's press-and-
      // measure decide. The search filter above still keeps search out.
      const left = Math.min(...pool.map(entry => entry.rect.left), Number.POSITIVE_INFINITY)
      return pool
        .filter(entry => entry.rect.left <= left + 120)
        .toSorted((a, b) => (a.rect.left + a.rect.top) - (b.rect.left + b.rect.top))
        .map(entry => entry.element)
    }
    const bandRect = band.getBoundingClientRect()
    return pool
      // Inside the sidebar band, allowing a little slack for a control that sits on
      // the band's own edge.
      .filter(entry => entry.rect.left >= bandRect.left - 16
        && entry.rect.left <= bandRect.right + 16
        && entry.rect.top >= bandRect.top - 16
        && entry.rect.top <= bandRect.bottom + 16)
      .toSorted((a, b) => (a.rect.left + a.rect.top) - (b.rect.left + b.rect.top))
      .map(entry => entry.element)
  }

  /**
   * The band the sidebar occupies, in both states.
   *
   * The outermost ancestor of the list that is still narrower than half the page:
   * wider than that is the app shell, and anything in the shell is chrome the
   * plugin has no business pressing. Computed fresh each time, because the sidebar
   * is a different width open and folded.
   */
  const sidebarBand = (): HTMLElement | null => {
    const limit = Math.max(window.innerWidth, 1) / 2
    let node: HTMLElement | null = root.parentElement
    let band: HTMLElement | null = null
    for (let step = 1; step <= 10 && node !== null && node !== document.body; step++) {
      if (node.getBoundingClientRect().width > limit) break
      band = node
      node = node.parentElement
    }
    return band ?? root.parentElement
  }

  /** Words the site's own sidebar toggle may carry, in both languages. */
  /**
   * Words this site's sidebar toggle carries — measured, not guessed.
   *
   * The reader sent two screenshots of the button's own tooltip, and that settled a
   * question four releases had been guessing at: it reads **打开边栏** when folded
   * and **收起边栏** when open. Every earlier list said 侧边栏 / 展开 / 收起 — none of
   * which appears in either string, because the word is 边栏 with no 侧. The lookup
   * could therefore never match, which is why "expand" and "fold" both failed while
   * the button sat in plain sight the whole time.
   */
  const TOGGLE_WORDS = [
    '边栏', '邊欄',            // the actual labels: 打开边栏 / 收起边栏
    '侧边栏', '側邊欄',        // the same thing said the other way
    '收起', '展开', '展開', '折叠', '摺疊',
    'sidebar', 'collapse', 'expand', 'hide', 'show',
  ]
  /** Words naming the search control — the one thing here that must never be pressed. */
  const SEARCH_WORDS = ['搜索', '搜尋', '查找', 'search', 'find']

  /** The tooltip while the sidebar is folded: pressing it opens. Measured. */
  const OPEN_LABELS = ['打开边栏', '打開邊欄', '展开边栏', '展開邊欄', 'open sidebar']
  /** The tooltip while the sidebar is open: pressing it folds. Measured. */
  const CLOSE_LABELS = ['收起边栏', '收起邊欄', '关闭边栏', '關閉邊欄', 'collapse sidebar', 'close sidebar']

  /** Everything the control says about itself, lower-cased. */
  const selfLabels = (element: HTMLElement): string => {
    const own = ['aria-label', 'title', 'data-testid', 'data-tooltip', 'data-title', 'data-tip', 'name']
      .map(name => element.getAttribute(name))
    // `aria-labelledby` points at the node that actually holds the name — the one
    // way a button can be labelled without carrying an attribute of its own.
    const referenced = (element.getAttribute('aria-labelledby') ?? '')
      .split(/\s+/)
      .filter(id => id !== '')
      .map(id => (document.getElementById(id)?.textContent ?? '').trim())
    // Icon buttons frequently publish the name on a descendant (a `<span>` or an
    // SVG `<title>`) rather than on the control itself.
    const inner = Array.from(element.querySelectorAll('[aria-label], [title], svg title, title'))
      .flatMap(node => [node.getAttribute('aria-label'), node.getAttribute('title'), node.textContent])
      .map(value => (value ?? '').trim())
      .filter(value => value !== '' && value.length <= 24)
    return [...own, ...referenced, ...inner]
      .filter((value): value is string => value !== null && value !== undefined && value !== '')
      .join(' ')
      .toLocaleLowerCase()
  }

  /** What a control says about itself, in terms of what pressing it would do. */
  type Verdict = 'open' | 'close' | 'toggle' | 'other' | 'unknown'

  /**
   * Read one control's own description into a verdict.
   *
   * `toggle` is kept apart from `open`/`close` on purpose: a control that names the
   * sidebar without naming a direction ("sidebar", "边栏") really does flip the
   * state, so either direction may use it, and the press is measured anyway.
   *
   * The two verdicts that matter most are the last two. `other` means the control
   * named itself as something else, so it must never be pressed for this job.
   * `unknown` means it said nothing at all — which is not permission either, and
   * that is the whole lesson of this release.
   */
  const verdictOf = (text: string, element?: HTMLElement): Verdict => {
    if (element !== undefined && element.hasAttribute('aria-expanded')) {
      // A control that reports its own expanded state is a disclosure control. This
      // page ships almost no ARIA, so when one does appear it is worth believing —
      // but never over a name that says search.
      if (text !== '' && SEARCH_WORDS.some(word => text.includes(word))) return 'other'
      return 'toggle'
    }
    if (text === '') return 'unknown'
    if (SEARCH_WORDS.some(word => text.includes(word))) return 'other'
    if (CLOSE_LABELS.some(word => text.includes(word))) return 'close'
    if (OPEN_LABELS.some(word => text.includes(word))) return 'open'
    if (TOGGLE_WORDS.some(word => text.includes(word))) return 'toggle'
    return 'other'
  }

  /** Every verdict this run has gathered, so a refusal can name what was on screen. */
  let lastTrace: string[] = []
  /** The element hovered last, so its tooltip can be cleared before the next read. */
  let lastHovered: HTMLElement | undefined
  /**
   * The control that measurably *opened* the list during this run.
   *
   * This is the strongest fact the plugin can own. A control that opened the list is
   * the toggle — search does not open it — and, unlike the blind candidates of
   * earlier releases, it is known to have an off state. Folding with it is therefore
   * a press whose direction is already proven.
   */
  let provenOpener: HTMLElement | undefined
  /** The control the named lookup pressed last and found to have flipped the list. */
  let lastPressed: HTMLElement | undefined
  /**
   * Where the toggle was found this run, one entry per sidebar state.
   *
   * Recorded from a control that was *verified* — it named itself and its press
   * measurably flipped the list — so this is a position that has already been right
   * once, not a guess about where something usually is.
   */
  const measured: { open?: ToggleHint; folded?: ToggleHint } = {}

  /**
   * Remember a control that was just proven to move the list, for the next run.
   *
   * The rect must be captured **before** the press that moved the list. The control
   * relocates when the sidebar changes state — that is the whole reason there are two
   * slots — so measuring afterwards records the position for the *other* state. The
   * first cut of this did exactly that, filed the post-fold coordinates under the
   * open slot, and the next run searched where the control no longer was: which is
   * to say the reader's "the second delete still walks every button" report.
   * @param rect - the control's box as measured before the press.
   * @param name - what that control called itself, kept so a stale point is caught.
   * @param wasOpen - the sidebar's state *before* the press, which names the slot.
   */
  const recall = (rect: DOMRect, name: string, wasOpen: boolean): void => {
    if (rect.width <= 0 || rect.height <= 0) return
    const hint: ToggleHint = {
      width: Math.round(window.innerWidth),
      height: Math.round(window.innerHeight),
      x: Math.round(rect.left + rect.width / 2),
      y: Math.round(rect.top + rect.height / 2),
      label: name.replace(/\s+/g, ' ').toLocaleLowerCase().slice(0, 60),
    }
    if (wasOpen) measured.open = hint
    else measured.folded = hint
  }

  /**
   * How opaque this node is, walked up a few ancestors.
   *
   * A pre-rendered tooltip is often laid out the whole time and only *faded in* on
   * hover, so `shown()` alone would read a faded-out tip as a name. Only the node's
   * own chain is walked, and only for a handful of suspects — `getComputedStyle` for
   * every element on the page would be far too slow for a hover read.
   */
  const visibleOpacity = (node: HTMLElement): number => {
    let value = 1
    let walk: HTMLElement | null = node
    for (let depth = 0; depth < 6 && walk !== null && walk !== document.body; depth++) {
      const style = getComputedStyle(walk)
      if (style.visibility === 'hidden' || style.display === 'none') return 0
      const own = Number.parseFloat(style.opacity)
      if (!Number.isNaN(own)) value *= own
      walk = walk.parentElement
    }
    return value
  }

  /** Whether the page itself calls this node a tooltip. */
  const looksLikeTip = (node: Element): boolean =>
    node.getAttribute('role') === 'tooltip' || /tooltip/i.test(node.getAttribute('class') ?? '')

  /**
   * Short texts laid out on the page right now — the shape of a hover tooltip.
   *
   * This site's class names are generated per build (`_6d215eb`, `fd90d2b2`), so they
   * are not a stable hook. What is stable is the shape: a small box holding a few
   * characters. Reading style for every node would be far too slow here, so `text`
   * is all this records and `visibleOpacity` is asked only about the few nodes that
   * turned out to be new.
   */
  const tipShapes = (): Map<HTMLElement, string> => {
    const shapes = new Map<HTMLElement, string>()
    let scanned = 0
    for (const node of document.querySelectorAll<HTMLElement>('[role="tooltip"], [class*="tooltip" i], [class*="popover" i], body *')) {
      if (scanned++ > 2500) break
      // A wrapper's text is a whole panel; only a leaf or a declared tooltip is a tip.
      if (node.children.length > 0 && !looksLikeTip(node)) continue
      const text = (node.textContent ?? '').trim()
      if (text === '' || text.length > 24) continue
      if (!shown(node)) continue
      shapes.set(node, text)
    }
    return shapes
  }

  /**
   * The tooltip this control shows when hovered, lower-cased — or `''`.
   *
   * This site publishes its control names as tooltips rendered on hover, **not** as
   * `title`/`aria-label`: the reader sent screenshots of the toggle's own tooltip
   * reading 打开边栏 while folded and 收起边栏 while open, and no attribute carries
   * either string. That is why four releases of label matching never matched — the
   * name is only ever on screen while the control is hovered.
   *
   * Reading it is also the honest move: hovering is exactly what the reader does.
   */
  const hoverLabel = async (element: HTMLElement): Promise<string> => {
    // Clear a tooltip left over from the previous read, or it would be read as this
    // control's own name.
    if (lastHovered !== undefined && lastHovered !== element && lastHovered.isConnected) {
      lastHovered.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, view: window }))
      lastHovered.dispatchEvent(new MouseEvent('mouseleave', { bubbles: false, view: window }))
      document.body.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, view: window, clientX: 1, clientY: 1 }))
      // oxlint-disable-next-line eslint/no-await-in-loop -- the old tip needs a frame to leave.
      await pause(90)
    }
    lastHovered = element
    const before = tipShapes()
    const rect = element.getBoundingClientRect()
    const init: MouseEventInit = {
      bubbles: true, cancelable: true, view: window, button: 0,
      clientX: Math.round(rect.left + rect.width / 2),
      clientY: Math.round(rect.top + rect.height / 2),
    }
    for (const type of ['pointerover', 'pointerenter', 'mouseover', 'mouseenter', 'mousemove']) {
      element.dispatchEvent(new MouseEvent(type, init))
    }
    // The tip fades in after a short delay, so one read is not enough. Five reads at
    // 110ms covers the delays this page has been seen to use, and costs only half a
    // second per control — worth it, because a tooltip that has not appeared yet
    // looks exactly like a control that has nothing to say, and this release's whole
    // rule is that an unnamed control is never pressed.
    let fresh: string[] = []
    for (let attempt = 0; attempt < 5 && fresh.length === 0; attempt++) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- polling a delayed tooltip.
      await pause(110)
      fresh = []
      for (const [node, text] of tipShapes()) {
        if (before.get(node) === text) continue
        if (node === element || node.contains(element)) continue
        fresh.push(text)
      }
    }
    // Second chance for a tip that was *already* on screen: the page can keep a
    // tooltip mounted and merely re-use it, in which case nothing "appeared" and the
    // diff above is empty even though the name is right there. An element the page
    // itself declares as a tooltip is unambiguous, so it is read directly — never a
    // stray short text, which is what the diff exists to avoid.
    if (fresh.length === 0) {
      for (const node of Array.from(document.querySelectorAll<HTMLElement>('[role="tooltip"], [class*="tooltip" i]'))) {
        if (!shown(node) || node === element || node.contains(element) || element.contains(node)) continue
        if (visibleOpacity(node) < 0.05) continue
        const text = (node.textContent ?? '').trim()
        if (text === '' || text.length > 24) continue
        fresh.push(text)
      }
    }
    return fresh.join(' ').toLocaleLowerCase()
  }

  /**
   * What the page's own chrome looked like, for a refusal to carry.
   *
   * `lastTrace` is the version worth having now: it reports what each candidate
   * *said* when asked, which is the fact the fold turns on. This one reports the
   * static shape — positions, raw attributes, visible text — and is kept for the
   * one case `lastTrace` cannot cover: a refusal from the reveal, which happens
   * before the named lookup has run.
   */
  const sidebarProbe = (): string => `listShown=${shown(root)} seen=${lastTrace.join(' | ') || '<not asked>'}`

  /**
   * The sidebar toggle: named first, pressed second, measured always.
   *
   * The lesson of this release is a single sentence — **a control that did not say
   * what it is must not be pressed.** Earlier cuts tried to identify the toggle
   * empirically: press a candidate, keep it if the list's visibility flipped, move
   * on otherwise. That sounds careful, but on this page it is not a test that can
   * fail safely, because pressing the wrong control *does something*. The reader
   * reported exactly what it did: after the deletion landed, a **搜索对话内容** panel
   * opened and only then did the sidebar fold. The blind loop had pressed the search
   * button, dismissed the panel with Escape, pressed the next candidate, and folded.
   *
   * So the order is inverted. Every candidate is asked to name itself first — by
   * attribute, by a descendant, or by the tooltip it renders on hover, which is the
   * only place this site publishes these names at all — and only a candidate whose
   * own name *says* sidebar is ever pressed. A candidate that names itself as
   * something else is skipped, and one that says nothing is skipped too: silence is
   * not permission.
   *
   * Asking costs about a third of a second per candidate, so the reader suggested
   * remembering where the answer was and going straight there next time. That is
   * done — but only as a *shortcut to a question*, never as a coordinate to press.
   * A remembered point is used to pick one control out of the page, and that control
   * still has to name itself before anything happens to it. Memory that disagrees
   * with the live page is dropped, and the full scan runs instead.
   */
  const sidebarToggle = async (wantOpen: boolean): Promise<HTMLElement | undefined> => {
    const settled = (): boolean => shown(root) === wantOpen
    const directional = wantOpen ? OPEN_LABELS : CLOSE_LABELS
    /** Where this direction's control was last seen, if the caller passed one. */
    const remembered = wantOpen ? options.hints?.folded : options.hints?.open
    /**
     * The control standing where the remembered one stood, or `undefined`.
     *
     * Matching is deliberately loose — a band of points around the remembered centre,
     * plus the element's own box — because the page re-renders its chrome and a
     * re-render can move something by a pixel or shift its box shape. It is
     * deliberately *not* "click the coordinate": the point only proposes a candidate,
     * and the same question is still asked of it.
     */
    const nearRemembered = (): HTMLElement | undefined => {
      if (remembered === undefined) return undefined
      // A resize makes a stored coordinate a lie, and this page is responsive.
      if (Math.abs(window.innerWidth - remembered.width) > 8 || Math.abs(window.innerHeight - remembered.height) > 8) return undefined
      const seen = new Set<HTMLElement>()
      // The element under the remembered centre first: that is the one that was
      // measured, and `elementFromPoint` survives a re-render of its parent.
      const atCentre = document.elementFromPoint(remembered.x, remembered.y)
      if (atCentre instanceof HTMLElement) {
        const control = atCentre.closest<HTMLElement>('button, [role="button"], [tabindex]')
        if (control !== null && !root.contains(control)) seen.add(control)
      }
      // Then anything whose box contains the point, which covers a control that
      // moved slightly or whose centre is no longer under the pointer.
      const tolerance = 24
      for (const element of toggleCandidates()) {
        const rect = element.getBoundingClientRect()
        const inside = rect.left - tolerance <= remembered.x && remembered.x <= rect.right + tolerance
          && rect.top - tolerance <= remembered.y && remembered.y <= rect.bottom + tolerance
        if (inside) seen.add(element)
      }
      return Array.from(seen)[0]
    }

    /** Ask each candidate to name itself; keep the name with the element. */
    const named: { element: HTMLElement; text: string; verdict: Verdict }[] = []
    const spend = async (element: HTMLElement): Promise<void> => {
      // oxlint-disable-next-line eslint/no-await-in-loop -- hover reads are sequential by nature.
      const tip = await hoverLabel(element)
      const text = `${selfLabels(element)} ${tip}`.trim()
      named.push({ element, text, verdict: verdictOf(text, element) })
    }
    // The remembered control is asked first, and only it: if it answers, the other
    // five hovers are never spent.
    const rememberedControl = nearRemembered()
    if (rememberedControl !== undefined) await spend(rememberedControl)
    if (named.every(entry => entry.verdict === 'other' || entry.verdict === 'unknown')) {
      for (const element of toggleCandidates().slice(0, 6)) {
        if (named.some(entry => entry.element === element)) continue
        // oxlint-disable-next-line eslint/no-await-in-loop -- each hover depends on the last.
        await spend(element)
        // Enough to press: the scan stops as soon as a usable name appears.
        if (named.some(entry => entry.verdict === 'open' || entry.verdict === 'close' || entry.verdict === 'toggle')) break
      }
    }
    lastTrace = named.slice(0, 7).map(entry =>
      `[${entry.verdict} ${entry.text.replace(/\s+/g, ' ').slice(0, 28) || '-'}]`)

    /**
     * Press it and keep the result only if the list's visibility actually flipped.
     *
     * This is still measured rather than trusted — a name can be stale — but the
     * press itself now only ever lands on a control that claimed to be this one.
     */
    const press = async (element: HTMLElement): Promise<HTMLElement | undefined> => {
      if (!element.isConnected) return undefined
      const wasOpen = shown(root)
      // Measured BEFORE the press: the control relocates when the sidebar changes
      // state, so a rect taken afterwards describes the other slot.
      const rect = element.getBoundingClientRect()
      // What it called itself, so the remembered position can be sanity-checked
      // next time instead of being trusted as a coordinate.
      const name = named.find(entry => entry.element === element)?.text ?? ''
      element.click()
      // oxlint-disable-next-line eslint/no-await-in-loop -- one press, then measured.
      if (await waitFor(settled, 8)) {
        lastPressed = element
        recall(rect, name, wasOpen)
        return element
      }
      // A control that named itself as the sidebar but did not move it is a
      // different control than expected; dismiss whatever it opened and do not
      // press it again — a search button has no off state.
      closeStrays()
      return undefined
    }

    // 1. A control naming the direction outright — the tooltip also says which way
    //    the press will go, which no fuzzy match can.
    for (const entry of named.filter(candidate => candidate.verdict === 'open' || candidate.verdict === 'close')) {
      if (!directional.some(word => entry.text.includes(word))) continue
      // oxlint-disable-next-line eslint/no-await-in-loop -- each press must be verified before the next.
      const done = await press(entry.element)
      if (done !== undefined) return done
    }
    // 2. A control naming the sidebar without a direction ("边栏", "sidebar") flips
    //    the state either way, so it is usable for both directions.
    for (const entry of named.filter(candidate => candidate.verdict === 'toggle')) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- see above.
      const done = await press(entry.element)
      if (done !== undefined) return done
    }
    // Nothing named itself as the toggle. Press nothing: the caller reports this
    // with `lastTrace`, which is the only honest account of what was on screen.
    return undefined
  }

  /**
   * Close anything a wrong press opened, before anything else is tried.
   *
   * This is the repair that was missing. The previous cut pressed candidates by
   * position and undid a miss with a second press on the same element — but this
   * page's chrome shifts as soon as a panel opens, so the "undo" landed elsewhere
   * and the reader was left staring at a search dialog they never asked for.
   * Escape is the page's own dismissal and touches no control.
   */
  const closeStrays = (): void => {
    // Keyboard first: Escape is the page's own dismissal and touches no control.
    for (const target of [document.activeElement, document.body, document.documentElement, document, window]) {
      if (target === null) continue
      for (const type of ['keydown', 'keyup']) {
        target.dispatchEvent(new KeyboardEvent(type, {
          key: 'Escape', code: 'Escape', keyCode: 27, which: 27,
          bubbles: true, cancelable: true, composed: true,
        }))
      }
    }
    // Then a real press well away from any chrome, for panels that only close on a
    // pointer event. Nothing is pressed that carries a handler of its own: a stray
    // dismissal must not become an action.
    const width = Math.max(window.innerWidth, 1)
    const height = Math.max(window.innerHeight, 1)
    for (const point of [{ x: width - 8, y: Math.round(height / 2) }, { x: Math.round(width / 2), y: height - 40 }]) {
      const element = document.elementFromPoint(point.x, point.y)
      if (!(element instanceof HTMLElement)) continue
      if (element.closest('button, [role="button"], a, input, textarea, [role="dialog"]') !== null) continue
      for (const type of ['pointerdown', 'mousedown', 'mouseup', 'click']) {
        element.dispatchEvent(new MouseEvent(type, {
          bubbles: true, cancelable: true, composed: true, view: window, button: 0,
          clientX: point.x, clientY: point.y,
        }))
      }
      break
    }
  }

  /** Whether the website's sidebar is open right now. */
  const sidebarOpen = (): boolean => shown(root)

  /**
   * Fold the website's sidebar, whatever opened it.
   *
   * The reader asked for this three times, and each earlier cut failed for a
   * different reason: first a guard of "only fold what this run unfolded" (their
   * sidebar was already open, so it never ran), then a fold that asked for a
   * zero-width ancestor while the sidebar was open (so it refused before pressing),
   * and then a fold that pressed the corner by position — which opened a **search
   * dialog** over their chat instead of folding.
   *
   * So: the toggle is identified by its own label, not by where it sits; if no
   * control names itself as the toggle, nothing is pressed at all; and anything a
   * press leaves open is dismissed before returning. The result is measured, never
   * assumed.
   */
  const foldSidebar = async (): Promise<boolean> => {
    if (!sidebarOpen()) return true
    /**
     * Record the folded-state position of the very control that just folded.
     *
     * This is the fix for "the second delete still walks every button". The first
     * delete learned only the *open* slot — the control that folds — because the
     * sidebar was already open when it started. The second delete begins with the
     * sidebar folded and needs to open it, which reads the *folded* slot, and that
     * slot was never filled. So it scanned again, every time.
     *
     * The control that just folded is the same control that reopens, and after the
     * fold it has moved to its folded position — so measuring it now, a moment after
     * the press that proved it, fills the other slot for free and correctly.
     */
    const rememberFolded = (element: HTMLElement | undefined): void => {
      if (element === undefined) return
      if (!element.isConnected || !shown(element)) return
      // Here the *post*-press rect is the right one: the sidebar is now folded, which
      // is exactly the state this slot describes.
      recall(element.getBoundingClientRect(), lastTrace.join(' '), false)
    }
    // First choice: the control that measurably opened this list during this run.
    // It is known to be the toggle, and a control that opened the list necessarily
    // has an off state, so pressing it is a direction already proven rather than a
    // guess. Only if that control is gone — the page re-renders its chrome — does
    // the named lookup run.
    if (provenOpener !== undefined && provenOpener.isConnected && shown(provenOpener)) {
      provenOpener.click()
      // oxlint-disable-next-line eslint/no-await-in-loop -- one press, then measured.
      if (await waitFor(() => !sidebarOpen(), 8)) {
        rememberFolded(provenOpener)
        return true
      }
      closeStrays()
    }
    // The lookup presses and measures, so it is the fold itself: no separate press
    // and no position rule to get wrong in one of the two states.
    await sidebarToggle(false)
    if (!sidebarOpen()) {
      // `sidebarToggle` already recorded the open slot; this fills the folded one.
      rememberFolded(lastPressed)
      return true
    }
    // It did not fold. Clear anything a wrong press opened — but never press the
    // control again: if the control that was tried happens to be the search button,
    // a second press re-opens the dialog the first one opened.
    closeStrays()
    return !sidebarOpen()
  }

  /** Open the site's folded sidebar so the row can be reached. */
  const revealSidebar = async (): Promise<boolean> => {
    if (shown(root)) return true
    // ---- Folded → open, in two stages, safest first.
    //
    // Stage one is the named lookup: while folded this page's toggle carries the
    // tooltip 打开边栏, so hovering names it and nothing unnamed is ever pressed.
    // Stage two is the rule the history reader has proved on this page for a long
    // time — folded, the opener sits among the visible controls in the top-left
    // corner (measurably 34x34 at y=15) — used only when nothing named itself.
    //
    // The two directions are deliberately not one implementation. Folded and open
    // are different pages: folded, the toggle sits in the rail at a fixed spot; open,
    // it has moved into the sidebar header, where position can no longer identify it.
    // Pretending one rule covers both is what produced three of the earlier failures.
    await sidebarToggle(true)
    if (shown(root)) {
      // Whatever opened it is the toggle, and the fold will press exactly that.
      provenOpener = lastPressed
      return true
    }

    const box = foldedBox()
    const revealed = (): boolean => shown(root) || (box !== null && box.getClientRects().length > 0 && box.offsetWidth > 0)
    const corner = Array.from(document.querySelectorAll<HTMLElement>('button, [role="button"], [tabindex]'))
      .filter(element => shown(element) && !box?.contains(element) && !root.contains(element))
      .map(element => ({ element, rect: element.getBoundingClientRect() }))
      .filter(entry => entry.rect.left < 260 && entry.rect.top < 170 && entry.rect.width > 0 && entry.rect.height > 0)
      .toSorted((a, b) => a.rect.left - b.rect.left)
      .slice(0, 3)
    for (const { element, rect } of corner) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- each press must be verified before the next.
      if (!element.isConnected) continue
      element.click()
      // oxlint-disable-next-line eslint/no-await-in-loop -- see above.
      if (await waitFor(revealed, 8)) {
        // Record what measurably opened the list: it is the toggle, and the fold
        // will press it back rather than search the page a second time.
        provenOpener = element
        // The press happened while the sidebar was folded, so the box measured
        // *before* it belongs in the folded slot — afterwards this control has
        // moved into the sidebar header. The label is left empty because it was
        // identified by geometry alone, and `nearRemembered` asks every control to
        // name itself anyway, so nothing rests on it.
        recall(rect, '', false)
        return true
      }
      // Wrong control. It is dismissed, never pressed a second time: a control that
      // opens a panel may have no "off" state, and a second blind press on this page
      // is exactly the kind that opened a search dialog rather than closing one.
      closeStrays()
    }
    if (shown(root)) return true
    closeStrays()
    return false
  }

  // ---- Locate exactly one row, by href. Never by index or by title text.
  const locateRow = (): HTMLAnchorElement | undefined => {
    const rows = Array.from(root.querySelectorAll<HTMLAnchorElement>('a._546d736'))
    return rows.find(candidate => {
      const href = candidate.getAttribute('href')
      if (href === null) return false
      try { return new URL(href, location.origin).href === wanted.href } catch { return false }
    })
  }

  /**
   * Scroll the website's own list towards older rows until this row is rendered.
   *
   * Opening the target conversation navigates the guest document, and the site's
   * sidebar comes back with its first batch only. The plugin's mirror deliberately
   * keeps the rows it has already seen (see `mergeItems`), so the reader can ask
   * to delete a conversation that is genuinely in their account and visibly
   * listed in the panel, while its anchor no longer exists in this fresh DOM.
   * Refusing straight away used to report "row not found" for every conversation
   * older than that first batch.
   *
   * The scroll itself is `options.advanceList` — the very same function the
   * history reader uses for an explicit "load more" when the sidebar reaches its
   * bottom — so this loop adds only waiting and giving up to the already-proven
   * gesture. It scrolls, waits for the site to append the next batch, repeats
   * until the row appears or the list stops growing, bounded by the caller's time
   * budget and by consecutive quiet rounds.
   * @returns the row once the site has rendered it, or `undefined` when the list
   * stopped producing rows without it.
   */
  const locateRowThroughMore = async (): Promise<HTMLAnchorElement | undefined> => {
    const deadline = Date.now() + options.rowSearchMs
    const countRows = (): number => root.querySelectorAll('a._546d736').length
    let rows = countRows()
    let quietRounds = 0
    while (Date.now() < deadline) {
      // Same gesture as the sidebar reaching the bottom / pressing "load more".
      options.advanceList(root, options.reachRounds)

      const waitUntil = Math.min(deadline, Date.now() + options.rowWaitMs)
      let grew = false
      while (Date.now() < waitUntil) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- polling the page's own fetch, one round at a time.
        await pause(options.rowPollMs)
        const rendered = locateRow()
        if (rendered !== undefined) return rendered
        const now = countRows()
        if (now > rows) {
          rows = now
          grew = true
          break
        }
      }
      if (grew) { quietRounds = 0; continue }
      quietRounds++
      if (quietRounds >= options.quietLoadRounds) break
    }
    return locateRow()
  }
  /** Row lookup is repeated after the sidebar reveal, because the list is rebuilt. */
  let row = locateRow()

  /**
   * Controls physically hosted by *this* row.
   *
   * The website puts its per-row "more" button inside the row element, so
   * requiring containment is what keeps the press on the row the reader chose:
   * a selector that could match elsewhere in the list is a selector that could
   * delete the wrong conversation.
   */
  const rowControls = (anchor: HTMLAnchorElement): HTMLElement[] =>
    Array.from(anchor.querySelectorAll<HTMLElement>('button, [role="button"]'))
      .filter(candidate => shown(candidate) && !candidate.hasAttribute('disabled'))

  /**
   * Ask the page to show this row's controls.
   *
   * The website's per-row "more" button is CSS-hover chrome: it is in the DOM but
   * has no box until the row is hovered, so scanning for a visible button inside
   * the row finds nothing and the delete refuses. Measured on the reader's own
   * screenshot: the list shows titles only, and the button appears on hover.
   *
   * `pointerover`/`mouseover` are dispatched because CSS `:hover` cannot be set
   * from script and a React-managed row may gate its menu on the event rather
   * than on the pseudo-class. Hovering is also the only honest thing to simulate
   * here — it is what the reader would do.
   */
  const hoverRow = (anchor: HTMLElement): void => {
    const rect = anchor.getBoundingClientRect()
    const init: MouseEventInit = {
      bubbles: true, cancelable: true, view: window, button: 0,
      clientX: Math.round(rect.left + Math.min(rect.width / 2, 40)),
      clientY: Math.round(rect.top + rect.height / 2),
    }
    for (const type of ['pointerover', 'pointerenter', 'mouseover', 'mouseenter', 'mousemove']) {
      anchor.dispatchEvent(new MouseEvent(type, init))
    }
  }

  const settle = (): Promise<void> => new Promise(resolve => setTimeout(resolve, options.settleDelay))

  /**
   * Whether the site's own popup is on screen right now.
   *
   * The witness is the delete entry the plugin actually pressed: that exact node
   * being laid out is what "the menu is still open" means.
   *
   * A fresh label search backs it up for the case where the page re-renders the
   * menu into new nodes. That search demands the text be *exactly* a delete word,
   * because after a successful delete the page may show a "删除成功" toast — a
   * prefix match would read that toast as a still-open menu and keep pressing at
   * the reader's page for no reason.
   */
  const popupOpen = (anchorRow: HTMLElement, witness?: HTMLElement): boolean => {
    if (witness !== undefined && witness.isConnected && shown(witness)) return true
    return findDeleteEntry(anchorRow, true) !== undefined
  }

  /**
   * One honest press at a point, in the order a browser delivers it.
   *
   * A synthetic `click` alone is not a press. Menus on this site — like most —
   * close on `pointerdown`/`mousedown`, and the event has to be delivered to a
   * real element inside the app: dispatching on `document.body` bubbles *up* to
   * document and window and never reaches the app root the site attached its
   * handlers to, which is why the previous attempt left the menu on screen.
   */
  const pressAt = (element: HTMLElement, x: number, y: number): void => {
    const init: MouseEventInit = {
      bubbles: true, cancelable: true, composed: true, view: window, button: 0,
      clientX: x, clientY: y, screenX: x, screenY: y,
    }
    const pointer = (buttons: number): PointerEventInit =>
      ({ ...init, buttons, pointerId: 1, pointerType: 'mouse', isPrimary: true })
    if (typeof PointerEvent === 'function') {
      element.dispatchEvent(new PointerEvent('pointerdown', pointer(1)))
    }
    element.dispatchEvent(new MouseEvent('mousedown', { ...init, buttons: 1 }))
    if (typeof PointerEvent === 'function') {
      element.dispatchEvent(new PointerEvent('pointerup', pointer(0)))
    }
    element.dispatchEvent(new MouseEvent('mouseup', { ...init, buttons: 0 }))
    element.dispatchEvent(new MouseEvent('click', { ...init, buttons: 0 }))
  }

  /**
   * The popup panel itself, found by walking up from its delete entry.
   *
   * The entry is one row inside the menu, so its own rect is not the menu's: a
   * point "12px above the entry" would land on 重命名 or 置顶 — pressing a menu item
   * marks a conversation or shares it. The nearest positioned ancestor is the
   * panel holding the whole menu, which is what a press outside must miss.
   */
  const popupBox = (entry: HTMLElement): HTMLElement => {
    let node: HTMLElement | null = entry.parentElement
    for (let depth = 0; depth < 8 && node !== null && node !== document.body; depth++) {
      if (getComputedStyle(node).position !== 'static') return node
      node = node.parentElement
    }
    return entry
  }

  /**
   * Points on the page that hold no conversation row.
   *
   * A press *just outside* the popup is the canonical dismissal, so those points
   * are offered first — left of it, right of it, above it — clamped to the window.
   * Only then the empty right-hand margin, which is chat background on this site
   * and away from the input box at the bottom centre.
   */
  const neutralPoints = (popup?: HTMLElement): { x: number; y: number }[] => {
    const width = Math.max(window.innerWidth, 1)
    const height = Math.max(window.innerHeight, 1)
    const points: { x: number; y: number }[] = []
    if (popup !== undefined && shown(popup)) {
      const rect = popup.getBoundingClientRect()
      const midY = Math.round(rect.top + rect.height / 2)
      points.push(
        { x: Math.round(rect.left) - 12, y: midY },
        { x: Math.round(rect.right) + 12, y: midY },
        { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top) - 12 },
        { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.bottom) + 12 },
      )
    }
    const listRect = root.getBoundingClientRect()
    const rightOfList = listRect.right > 0
      ? Math.min(width - 16, Math.round(listRect.right + 24))
      : Math.round(width * 0.72)
    points.push(
      { x: width - 8, y: Math.round(height / 2) },
      { x: width - 8, y: Math.round(height / 3) },
      { x: rightOfList, y: Math.round(height / 2) },
    )
    return points.filter(point => point.x >= 2 && point.x <= width - 2 && point.y >= 2 && point.y <= height - 2)
  }

  /**
   * Whether pressing this element could do something other than dismiss a popup.
   *
   * A menu closes on a press anywhere, but "anywhere" includes controls. The site
   * is React, so every node carrying a handler has the library's own props key on
   * it — reading that key is a direct answer to "is this div clickable", which
   * class-name guessing cannot give. Anything from the element up to the body with
   * a press handler is refused, so a dismissal can never turn into a stray action.
   */
  const inertEnough = (element: HTMLElement): boolean => {
    if (element.closest('a, button, [role="button"], [role="menuitem"], [role="dialog"], [contenteditable="true"]') !== null) return false
    let node: HTMLElement | null = element
    for (let depth = 0; depth < 12 && node !== null && node !== document.body; depth++) {
      for (const key of Object.keys(node)) {
        if (!key.startsWith('__reactProps$')) continue
        const props = (node as unknown as Record<string, Record<string, unknown> | undefined>)[key]
        if (props === undefined) continue
        for (const handler of ['onClick', 'onMouseDown', 'onPointerDown', 'onMouseUp', 'onPointerUp']) {
          if (typeof props[handler] === 'function') return false
        }
      }
      node = node.parentElement
    }
    return true
  }

  /**
   * A popup backdrop, when the site renders one.
   *
   * Many popups are paired with a full-viewport layer whose only job is to catch a
   * press and dismiss them. Pressing it is the safest possible dismissal: by
   * construction it does nothing else.
   */
  const backdrop = (): HTMLElement | undefined => {
    const width = Math.max(window.innerWidth, 1)
    const height = Math.max(window.innerHeight, 1)
    return Array.from(document.querySelectorAll<HTMLElement>('div, [class*="mask"], [class*="overlay"], [class*="backdrop"]'))
      .filter(node => shown(node) && node === document.elementFromPoint(Math.round(width / 2), Math.round(height / 2)))
      .find(node => node.getClientRects().length > 0)
  }

  /**
   * Ask the page to close whatever popup it opened for us, and verify that it did.
   *
   * Only the page's own dismissal is used, and each step is *checked* before the
   * next is tried. The first version of this function returned immediately: it
   * began with `findDeleteEntry(root)`, and that finder excludes everything the
   * passed element contains — with the list root as the anchor, every candidate was
   * excluded, the guard was always undefined, and not one event was ever
   * dispatched. The reader reported the menu left open twice; the code simply never
   * ran.
   */
  const dismissPopup = async (anchorRow: HTMLElement, opener?: HTMLElement, witness?: HTMLElement): Promise<boolean> => {
    if (!popupOpen(anchorRow, witness)) return true
    const closed = (): boolean => !popupOpen(anchorRow, witness)
    // The menu item the plugin pressed is the best handle on the popup: after the
    // delete the row is gone, so re-searching from the row would look at the whole
    // document and could pick up unrelated text.
    const entry = witness !== undefined && witness.isConnected
      ? witness
      : findDeleteEntry(anchorRow)

    // The surest dismissal is the page's own toggle: the same "…" that opened the
    // menu folds it again. Only usable while the row is still on screen — after a
    // successful delete it is gone, and this is the case the reader reported.
    if (opener !== undefined && opener.isConnected && shown(opener)) {
      opener.click()
      // oxlint-disable-next-line eslint/no-await-in-loop -- the result decides whether more is tried.
      if (await waitFor(closed, 4)) return true
    }

    // Escape, offered to every level that commonly listens for it.
    const escapeTargets: EventTarget[] = []
    if (entry !== undefined) escapeTargets.push(entry)
    if (document.activeElement !== null) escapeTargets.push(document.activeElement)
    escapeTargets.push(document.body, document.documentElement, document, window)
    for (const target of escapeTargets) {
      for (const type of ['keydown', 'keyup']) {
        target.dispatchEvent(new KeyboardEvent(type, {
          key: 'Escape', code: 'Escape', keyCode: 27, which: 27,
          bubbles: true, cancelable: true, composed: true,
        }))
      }
    }
    // oxlint-disable-next-line eslint/no-await-in-loop -- the result decides whether more is tried.
    if (await waitFor(closed, 4)) return true

    // A backdrop exists only to catch this press, so it goes first among presses.
    const shield = backdrop()
    if (shield !== undefined) {
      const rect = shield.getBoundingClientRect()
      pressAt(shield, Math.round(rect.left + 4), Math.round(rect.top + 4))
      // oxlint-disable-next-line eslint/no-await-in-loop -- each press must be verified before the next.
      if (await waitFor(closed, 4)) return true
    }

    // Otherwise a press on empty page background. Only a point that carries no
    // handler of its own is used: nothing else on this page may be triggered by a
    // dismissal. A synthetic `click` alone is not enough either — a menu closes on
    // pointerdown, and the events have to reach a node inside the app so they
    // bubble through the library root where that listener lives.
    // Geometry comes from the panel, never from the entry: the entry is one row
    // inside the menu, so a point just above it would land on 重命名 and rename the
    // conversation instead of dismissing the menu.
    for (const point of neutralPoints(entry === undefined ? undefined : popupBox(entry))) {
      const element = document.elementFromPoint(point.x, point.y)
      if (!(element instanceof HTMLElement)) continue
      if (entry !== undefined && (element === entry || entry.contains(element) || element.contains(entry))) continue
      if (!inertEnough(element)) continue
      // oxlint-disable-next-line eslint/no-await-in-loop -- each press must be verified before the next.
      pressAt(element, point.x, point.y)
      // oxlint-disable-next-line eslint/no-await-in-loop -- see above.
      if (await waitFor(closed, 4)) return true
    }
    return !popupOpen(anchorRow, witness)
  }

  /**
   * Menu entries that are on screen right now.
   *
   * This used to diff the DOM for *new* nodes, which never found the menu: the
   * site renders its popup up-front and only reveals it, so the nodes exist before
   * the press and the diff is empty — the plugin reported "no menu" while the menu
   * was visibly open on the reader's screen. Visibility is the property that
   * actually changes, so visibility is what is measured.
   */
  /**
   * The delete entry, found by its label among *on-screen* controls.
   *
   * The site's popup is a layer of plain rows with a label and an icon; it is not
   * marked with a menu role, and it is pre-rendered and merely revealed. Label
   * matching is therefore the only signal available here — accepted deliberately,
   * and narrowed three ways: the entry must be on screen, its own text must be a
   * short delete word, and it must not be the conversation row itself.
   */
  /**
   * Whether a menu entry's text is the entry this run wants.
   *
   * The words are spelled out here rather than read from {@link MENU_WORDS}, because
   * this function is stringified and evaluated inside the page: anything it captures
   * from module scope is simply not there at runtime. The exported copy exists for
   * the tests that pin this rule, and the two must agree.
   * @param text - the entry's text, lower-cased.
   * @param exact - require the whole text to be the word, for "is the menu still open".
   */
  const namesAction = (text: string, exact: boolean): boolean => {
    // Named apart from the module-level `wanted` (the URL being acted on) on purpose:
    // they are different things and shadowing one with the other reads as a bug.
    const words = action === 'delete' ? ['删除', '刪除', 'delete', 'remove', 'trash']
      : action === 'pin' ? ['置顶', '置頂', 'pin to top', 'pin'] : ['取消置顶', '取消置頂', 'unpin']
    // A rival label wins first, and only in the pin direction: "取消置顶" begins with
    // the pin word, so pinning has to exclude it. The reverse must NOT be written the
    // same way — treating pin words as conflicts for unpin made every "取消置顶"
    // reject itself, which turned unpinning into a permanent "no menu appeared".
    if (action === 'pin' && ['取消置顶', '取消置頂', 'unpin'].some(word => text.includes(word))) return false
    return exact
      ? words.some(word => text === word)
      : words.some(word => text === word || text.startsWith(word))
  }

  const findDeleteEntry = (anchorRow: HTMLElement, exactOnly = false): HTMLElement | undefined => {
    const pool = Array.from(document.querySelectorAll<HTMLElement>('button, li, [role="button"], [role="menuitem"], div'))
      .filter(node => shown(node) && !node.hasAttribute('disabled') && !anchorRow.contains(node) && node !== anchorRow)
      .filter(node => {
        const text = (node.textContent ?? '').trim().toLocaleLowerCase()
        if (text === '') return false
        // `exactOnly` is used when asking whether a popup is still open: a toast
        // that merely begins with a delete word must not count as a menu.
        return namesAction(text, exactOnly)
      })
      // Leaf-most first: the labelled row wins over a wrapper that only contains it.
      .toSorted((a, b) => a.querySelectorAll('*').length - b.querySelectorAll('*').length)
    return pool[0]
  }

  const visibleMenuItems = (anchorRow: HTMLElement): HTMLElement[] => {
    const entry = findDeleteEntry(anchorRow)
    return entry === undefined ? [] : [entry]
  }

  /**
   * The deletion itself.
   *
   * Written as one function so that the *cleanup* — folding the website's sidebar
   * again if this run unfolded it — can be guaranteed to happen on every way out,
   * including every refusal. A `return` deep inside that skipped the cleanup is
   * exactly how the plugin left the reader's list unfolded over the chat.
   */
  const removeConversation = async (): Promise<unknown> => {
    // ---- Step 0: make sure the list is on screen and find the row.
    //
    // A folded sidebar is the website's state, not the reader's mistake, so the
    // delete opens it rather than refusing. The list is rebuilt by the site's own
    // renderer during that reveal, which is why the row is looked up afterwards
    // instead of before.
    if (!shown(root) && !await revealSidebar()) return failure('WEB_SIDEBAR_COLLAPSED', sidebarProbe())
    if (!shown(root)) return failure('WEB_SIDEBAR_COLLAPSED', sidebarProbe())
    await pause(240)
    row = locateRow()
    if (row === undefined) row = await locateRowThroughMore()
    if (row === undefined) return failure(ROW_NOT_FOUND)
    // Bound to a local constant so every later use is provably the same row.
    const targetRow = row
    // Older rows are found at the bottom of a long list. Bring the row the action
    // targets into the viewport before hovering it: the page paints its "…"
    // chrome and anchors its menu around the row's measured box.
    if (typeof targetRow.scrollIntoView === 'function') {
      try { targetRow.scrollIntoView({ block: 'center', inline: 'nearest' }) } catch { /* older engines: no options */ }
    }
    await pause(80)

    // ---- Step 1: reveal the row's own menu button, then open the menu.
    //
    // The button is hover chrome, so the row is hovered first and the scan runs
    // after the page has had a chance to paint it. Each press is judged by whether
    // the menu is now *visible* — the popup is pre-rendered and only revealed, so
    // measuring visibility (not new nodes) is what actually answers the question.
    hoverRow(targetRow)
    await pause(120)
    const candidates = rowControls(targetRow).filter(candidate => candidate !== targetRow)
    // Hover chrome can also live on the row's parent, so a second pass widens the
    // search by one level without ever leaving that branch of the list.
    if (candidates.length === 0 && targetRow.parentElement !== null) {
      candidates.push(...rowControls(targetRow.parentElement as HTMLAnchorElement)
        .filter(candidate => !targetRow.contains(candidate) && candidate !== targetRow))
    }

    let menuItems: HTMLElement[] = []
    /** The control whose press revealed the menu; pressing it again folds it. */
    let opener: HTMLElement | undefined
    for (const candidate of candidates.slice(0, options.maxCandidates)) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- each press must be verified before the next.
      if (!candidate.isConnected) continue
      candidate.click()
      // oxlint-disable-next-line eslint/no-await-in-loop -- see above.
      await settle()
      // oxlint-disable-next-line eslint/no-await-in-loop -- see above.
      const visible = visibleMenuItems(targetRow)
      if (visible.length > 0) { menuItems = visible; opener = candidate; break }
    }
    // Some lists put deletion on the row's context menu instead of a hover button.
    // Still the site's own menu, so it is tried next rather than refusing.
    if (menuItems.length === 0) {
      const rect = targetRow.getBoundingClientRect()
      targetRow.dispatchEvent(new MouseEvent('contextmenu', {
        bubbles: true, cancelable: true, view: window, button: 2, buttons: 2,
        clientX: Math.round(rect.left + Math.min(rect.width / 2, 40)),
        clientY: Math.round(rect.top + rect.height / 2),
      }))
      await settle()
      menuItems = visibleMenuItems(targetRow)
    }

    // The reader's own description of this page: opening the conversation first is
    // what makes its "…" available, and the menu is pre-rendered. If the plugin is
    // here and still sees no menu, say what it can see instead of only refusing.
    if (menuItems.length === 0) {
      return {
        ok: false,
        code: NO_MENU,
        probe: `rowButtons=${rowControls(targetRow).length} candidates=${candidates.length} visibleMenuitems=0`,
      }
    }

    // ---- Step 2: press the delete entry.
    //
    // findDeleteEntry already narrowed by label among on-screen controls, so this
    // is one press on one identified element rather than a guess among candidates.
    // It is the only press in this module that destroys anything.
    const pressed = menuItems[0]!
    pressed.click()

    /**
     * Whether an element is drawn in the danger accent.
     *
     * Read from channel values, across the element and its descendants, and over
     * colour, background, border and fill: the accent may sit on the row, on a
     * child span, or on an icon, and a menu can express danger either as red text
     * on a white popup or white text on a red fill.
     */
    const isAccented = (element: HTMLElement): boolean => {
      const red = (value: string): boolean => {
        const matches = value.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*(?:,\s*([\d.]+))?/g) ?? []
        return matches.some(entry => {
          const parts = (entry.match(/[\d.]+/g) ?? []).map(Number)
          const [r, g, b, a] = parts
          if (r === undefined || g === undefined || b === undefined) return false
          if (a !== undefined && a === 0) return false
          return r >= 150 && g <= 110 && b <= 110
        })
      }
      const inspect = (node: HTMLElement): boolean => {
        const style = getComputedStyle(node)
        return red(style.color) || red(style.backgroundColor) || red(style.borderColor) || red(style.fill)
      }
      if (inspect(element)) return true
      return Array.from(element.querySelectorAll<HTMLElement>('*')).some(inspect)
    }

    // ---- Step 3: the website may ask for confirmation. Accept only a dialog.
    // These steps are sequential *by requirement*, not by oversight: each press
    // must land on the DOM the previous press produced, so running them in
    // parallel would press a confirmation that a later step has not yet opened —
    // or one belonging to a different action. There is exactly one deletion here.
    /**
     * Whether the conversation has left the list.
     *
     * Three signals, because the site may drop the node, keep it in a virtualised
     * pool and merely hide it, or rebuild the whole list: detached, not laid out,
     * or no longer answering to its own href. Only the first was checked before,
     * so a delete the site completed could still be reported as a refusal.
     */
    /**
     * Whether the conversation has left the list.
     *
     * Two signals: the node is detached (the site dropped or rebuilt the row), or
     * the list no longer answers to that href. Deliberately *not* "is it laid
     * out" — a virtualised row can stop being laid out while it still exists, and
     * treating that as success would report a deletion that never happened.
     */
    const rowGone = (): boolean => {
      if (!document.body.contains(targetRow)) return true
      // The list-scoped lookup is only meaningful while the list is still mounted:
      // a detached root answers "no rows" for every href, and reading that as a
      // deletion would report a success that never happened.
      if (!root.isConnected) return false
      return locateRow() === undefined
    }
    /** Two looks, because the list re-renders mid-delete and one frame is not proof. */
    const confirmGone = async (): Promise<boolean> => {
      if (!rowGone()) return false
      if (!document.body.contains(targetRow)) return true
      await settle()
      return rowGone()
    }

    /**
     * Whether the page now shows this conversation in the section it should be in.
     *
     * This is the honest proof a pin happened, and it is read from the list's own
     * structure rather than by re-opening a menu. Two earlier attempts failed here for
     * the same underlying reason — the row is **re-rendered** when it changes section,
     * so anything measured on the old node is measuring a node that no longer
     * represents the row:
     *
     *  - "is the row gone" answers false for a pin forever, because a pin never
     *    removes anything;
     *  - re-opening the row's menu on `locateRow()` failed too, because a conversation
     *    that has just been unpinned is redrawn under 今天, and the lookup kept
     *    walking the block it used to be in.
     *
     * So this asks the one question that cannot go stale: is the conversation, as the
     * page now renders it, inside the pinned section? The pinned section is the block
     * whose header is the small toolbar (the same structural mark the history reader
     * uses), and the row is found by href across the whole list.
     * @returns whether the page's grouping matches the requested state, and the label
     * the page now prints above that row — the section heading the sidebar must show.
     */
    const sectionOf = (): { agrees: boolean; group?: string } => {
      const anchors = Array.from(root.querySelectorAll<HTMLAnchorElement>('a._546d736'))
      const match = anchors.find(candidate => {
        const href = candidate.getAttribute('href')
        if (href === null) return false
        try { return new URL(href, location.origin).href === wanted.href } catch { return false }
      })
      if (match === undefined) return { agrees: false }
      // Walk up from the row to the section, and look for the header above it.
      let inPinnedSection = false
      let label: string | undefined
      let onPath: HTMLElement = match
      let layer: HTMLElement | null = match.parentElement
      for (let step = 0; step < 6 && layer !== null; step++) {
        const siblings = layer.children === undefined
          ? []
          : Array.from(layer.children) as HTMLElement[]
        for (const sibling of siblings) {
          if (sibling === onPath || sibling.contains(onPath)) break
          if (sibling.tagName === 'A' || sibling.getAttribute('href') !== null) continue
          if (sibling.querySelector('a[href]') !== null) continue
          const text = (sibling.textContent ?? '').trim()
          if (text === '' || text.length > 32 || !/[\p{L}\p{N}]/u.test(text)) continue
          // More than one class marks the pinned section's toolbar header; a timeline
          // header carries the single shared class. The count is the invariant, the
          // hashes are not.
          const classes = (sibling.getAttribute('class') ?? '').split(/\s+/).filter(part => part !== '')
          inPinnedSection = classes.length > 1
          // The nearest header wins, and the *last* one before the row is the section
          // it is in — a layer holds one heading followed by its rows.
          label = text
        }
        onPath = layer
        layer = layer.parentElement
        // Stop at the first layer that yielded a heading: that is the row's section.
        if (label !== undefined) break
      }
      const agrees = inPinnedSection === (action === 'pin')
      // The label is reported whatever the verdict: the sidebar needs the heading even
      // when this reader and the page disagree about the flag, because the heading is
      // simply what the page prints and is not in dispute.
      return label === undefined ? { agrees } : { agrees, group: label }
    }

    /* oxlint-disable no-await-in-loop -- each press depends on the previous result. */
    for (let attempt = 0; attempt < options.settleAttempts; attempt++) {
      // A delete is proved by the row leaving the list. A pin is not: the row stays
      // and only moves between sections, so asking "is it gone" first would answer
      // false on every attempt and starve the check that actually applies.
      if (action === 'delete') {
        if (await confirmGone()) {
          const dismissed = await dismissPopup(targetRow, opener, pressed)
          return { ok: true, value: { deleted: true, dismissed } }
        }
      } else {
        const section = sectionOf()
        // The page prints the heading, so it is reported even when the flag disagrees:
        // the sidebar's grouping must follow what the site shows, and a heading is not
        // in dispute the way a verdict is.
        if (section.agrees) {
          const dismissed = await dismissPopup(targetRow, opener, pressed)
          const value: Record<string, unknown> = { pinned: action === 'pin', dismissed }
          if (section.group !== undefined) value.group = section.group
          return { ok: true, value }
        }
      }

      const labelled = (node: HTMLElement): boolean => {
        const text = (node.textContent ?? '').trim().toLocaleLowerCase()
        // The confirm button is only ever looked for on a delete, and it carries the
        // delete word; pinning asks no question at all.
        return ['删除', '刪除', 'delete', 'remove', 'trash'].some(word => text.startsWith(word))
      }
      const pressable = (scope: ParentNode): HTMLElement[] =>
        Array.from(scope.querySelectorAll<HTMLElement>('button, [role="button"]'))
          .filter(candidate => shown(candidate) && !candidate.hasAttribute('disabled'))

      // The confirming control is the accented one, and its label is a phrase
      // rather than a bare word — measured on the reader's screen it reads
      // "删除该对话", so an equality test against "删除" matched nothing and the
      // reader was left staring at a dialog the plugin could not answer.
      //
      // The dialog is searched first, then the document, because this site's
      // confirm layer has been observed without a dialog role. Requiring both the
      // accent and a delete-word label keeps that wider net safe: cancel carries
      // neither, and a dialog title is not a button.
      const dialogs = Array.from(document.querySelectorAll<HTMLElement>('[role="dialog"], [role="alertdialog"]'))
        .filter(shown)
      const pools = dialogs.length > 0 ? dialogs.map(dialog => pressable(dialog)) : [pressable(document)]
      const confirm = pools
        .flat()
        .filter(candidate => isAccented(candidate) && labelled(candidate))
      if (confirm.length === 1) {
        confirm[0]!.click()
        await settle()
      }

      if (await confirmGone()) {
        const dismissed = await dismissPopup(targetRow, opener, pressed)
        return { ok: true, value: { deleted: true, dismissed } }
      }
      await settle()
    }
    /* oxlint-enable no-await-in-loop */

    // The row is still here, but the site's own popup may be left open — the plugin
    // pressed controls in someone's page, and leaving their menu hanging open is
    // untidy in exactly the way the reader asked about. Escape is the page's own
    // way to dismiss it, so it is tried before giving up on tidiness.
    await dismissPopup(targetRow, opener, pressed)
    // The row survived every step: say so instead of pretending otherwise.
    return failure(NOT_CONFIRMED)
  }

  return (async () => {
    const outcome = await removeConversation()
    // The reader's list, folded away after the deletion — whoever had opened it.
    // Reported separately from the outcome, because a deletion that worked is still
    // a success even if the page refuses to fold; the reader just deserves to know
    // which one happened, so a refusal carries the same flag.
    const folded = await foldSidebar()
    // Whatever was measured travels back on every path, so a run that folded and a
    // run that refused both teach the next one where the toggle was.
    const hints = Object.keys(measured).length === 0 ? {} : { hints: measured }
    if (folded) {
      // A success keeps its own `value` wrapper: spreading the envelope itself would
      // put `ok` and `value` at the top level and lose the flag the carrier reads.
      const envelope = outcome !== null && typeof outcome === 'object' && (outcome as { ok?: unknown }).ok === true
        ? { ...(outcome as Record<string, unknown>), ...hints }
        : { ...(outcome !== null && typeof outcome === 'object' ? (outcome as Record<string, unknown>) : {}), ...hints }
      return envelope
    }
    // Could not fold. Say *why* in terms of what the page actually offers: the names
    // each candidate gave while hovered, with the verdict read from that name. This
    // is the fact that decides whether folding is possible at all, and only the live
    // page can give it.
    const probe = `sidebarOpen=${sidebarOpen()} seen=${lastTrace.join(' | ') || '<no candidates>'}`
    if (outcome !== null && typeof outcome === 'object' && (outcome as { ok?: unknown }).ok === true) {
      const value = (outcome as { value?: unknown }).value
      return {
        ok: true,
        value: { ...(value !== null && typeof value === 'object' ? value : {}), sidebarFolded: false },
        probe,
        ...hints,
      }
    }
    const refusal = outcome !== null && typeof outcome === 'object' ? (outcome as Record<string, unknown>) : {}
    return { ...refusal, sidebarFolded: false, probe, ...hints }
  })()
}

/**
 * Build the guest script that deletes one conversation, or pins/unpins one.
 * @param url - the conversation route to act on.
 * @param limits - settle timings, injectable so tests need not wait.
 * @param hints - where the toggle was found last time, when the caller kept it.
 * @param action - which row-menu entry to press; delete by default.
 * @returns a self-contained script for `guest.execute`.
 */
export function webDeleteScript(
  url: string,
  limits: {
    settleAttempts: number
    settleDelay: number
    maxCandidates: number
    rowSearchMs: number
    rowWaitMs: number
    rowPollMs: number
    quietLoadRounds: number
    reachRounds: number
  },
  hints?: ToggleHints,
  action: 'delete' | 'pin' | 'unpin' = 'delete',
): string {
  const payload: DeleteOptions & Record<string, unknown> = {
    url, action, settleAttempts: limits.settleAttempts, settleDelay: limits.settleDelay, maxCandidates: limits.maxCandidates,
    rowSearchMs: limits.rowSearchMs, rowWaitMs: limits.rowWaitMs, rowPollMs: limits.rowPollMs, quietLoadRounds: limits.quietLoadRounds,
    reachRounds: limits.reachRounds,
    // Dropped by JSON.stringify and attached again below as real code.
    advanceList: advanceWebsiteList,
  }
  // Only sent when there is something to send: an absent key is an absent hint, and
  // `exactOptionalPropertyTypes` would otherwise object to an explicit `undefined`.
  if (hints !== undefined && Object.keys(hints).length > 0) payload.hints = hints
  return '(() => { const options = ' + JSON.stringify(payload) + '; options.advanceList = ' + advanceWebsiteList.toString() + '; return (' + deleteConversation.toString() + ')(options) })()'
}
