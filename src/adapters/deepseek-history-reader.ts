/** Version-gated sidebar metadata, read exclusively from the official guest DOM. */
import { WEB_HISTORY_LIMITS } from '../shared/web-history'
import type { ToggleHints } from './deepseek-delete-reader'
import { advanceWebsiteList } from './deepseek-list-scroll'

interface HistoryOptions {
  script: string
  more: boolean
  /**
   * Temporarily expand the website's own sidebar when it is collapsed.
   *
   * Only ever set by an explicit user action, never by a poll or a scroll. See the
   * ownership rule below: this may only press a control the page itself declares
   * to own the list, never one found by guessing at copy.
   */
  expand: boolean
  /** Where the toggle was found before, when the caller kept it. */
  hints?: ToggleHints
  maxItems: number
  maxBytes: number
  maxTitle: number
  /** Longest timeline header this reader will copy; longer text is not a header. */
  maxGroup: number
  /** How many times one "load more" may re-reach the end of a growing list. */
  reachRounds: number
  /**
   * The shared list-scroll gesture, attached to the payload by `webHistoryScript`
   * because functions do not survive JSON. It is the same function the row-action
   * reader uses, so the sidebar's automatic "load more" and the delete path that
   * scrolls back to an old row cannot drift apart.
   */
  advanceList: (root: HTMLElement, reachRounds: number) => void
  /** How long one "load more" waits for the website's own batch to arrive. */
  settleAttempts: number
  settleDelay: number
}

// oxlint-disable unicorn/consistent-function-scoping -- Stringified guest function cannot use outer closures.
function readSidebar(options: HistoryOptions): unknown {
  const failure = (code: string): unknown => ({ ok: false, code })
  if (location.origin !== 'https://chat.deepseek.com') return failure('WEB_NAVIGATION_BLOCKED')
  const bundle = Array.from(document.scripts).some(script => {
    try { const url = new URL(script.src); return url.origin === 'https://fe-static.deepseek.com'
      && (url.pathname.endsWith('/' + options.script) || /^\/chat\/static\/main\.[0-9a-f]{8,16}\.js$/.test(url.pathname)) } catch { return false }
  })
  if (!bundle) {
    // A document that has committed but is still parsing has not reached its bundle
    // script yet, and "not parsed yet" is not "a version this reader cannot read".
    // Reporting the second for the first is what put 网页版本或历史结构暂不支持 on the
    // panel right after a refresh, on a page that then worked normally.
    const parsing = typeof document.readyState === 'string' && document.readyState !== 'complete'
    return failure(parsing ? 'WEB_HISTORY_UNAVAILABLE' : 'WEB_HISTORY_UNSUPPORTED')
  }
  const page = { scope: 'loaded-sidebar', phase: 'ready', pageUrl: location.origin + location.pathname,
    items: [] as { url: string; title: string; group?: string; pinned?: boolean }[], loadingMore: false }
  if (['/sign_in', '/sign_up', '/forgot_password', '/mobile_verification', '/banned', '/authorized'].includes(location.pathname)) {
    page.phase = 'signed-out'
    return { ok: true, value: page }
  }

  /** The conversation-list container the website renders for its sidebar. */
  const roots = (): HTMLElement[] => Array.from(document.querySelectorAll<HTMLElement>('._6d215eb'))
  /** True when the element occupies layout, i.e. is actually on screen. */
  const shown = (element: Element): boolean => element.getClientRects().length > 0

  /** Scroll the list to its end so the website fetches the next batch. */
  const reachBottom = (root: HTMLElement): void => { options.advanceList(root, options.reachRounds) }
  /**
   * The section a row sits in, as the webpage itself printed it.
   *
   * The webpage groups its own list — 置顶, then 今天, 昨天, 7 天内, 30 天内, then one
   * section per month — and prints each header itself. The rows carry no date at
   * all, so that printed header is the only honest source for "which section is
   * this row in": anything derived here would be a guess about a calendar the page
   * owns.
   *
   * Found by shape rather than by class name, because the generated hashes change
   * between builds and a reader pinned to them stops working silently. What does
   * not change is the shape: inside the nearest ancestor that holds a run of rows,
   * the header is the last node before the row that says something short in words.
   *
   * The pinned section is told apart by a structural detail that survives a
   * rewrite: its header carries an extra class beside the shared header class,
   * because that header is the section's own toolbar (a fixed-height flex row with
   * an optional fold control), while a timeline header is bare text. Testing for
   * "is it a control" was wrong and shipped: the pinned header only becomes a
   * control when the account has more than ten pinned conversations, so with a
   * normal number of pins the section looked like an ordinary date group.
   * @param row - one conversation row on the website.
   * @returns the printed section label (if the section is labelled) and whether the
   * row belongs to the pinned section.
   */
  const sectionOf = (row: HTMLAnchorElement): { group?: string; pinned: boolean } => {
    // A detached row has no section above it, and asking a node that cannot answer
    // must not throw: the whole read would fail over a row outside the list.
    if (row.parentElement === null || row.parentElement === undefined) return { pinned: false }
    /** The nearest header found so far, while walking up towards the row. */
    let nearest: { text: string; pinned: boolean } | undefined
    /** The node on the path from the current layer down to the row. */
    let onPath: HTMLElement = row
    let layer: HTMLElement | null = row.parentElement
    for (let step = 0; step < 6 && layer !== null; step++) {
      const siblings: HTMLElement[] = layer.children === undefined
        ? []
        : Array.from(layer.children) as HTMLElement[]
      // Only siblings *before* the branch holding this row can be its header, and
      // the last one of those is the section it is actually in.
      for (const sibling of siblings) {
        if (sibling === onPath || sibling.contains(onPath)) break
        // A run of rows is not a header. A row is an anchor, and so is any other
        // conversation in the same section — without this check the row *beside*
        // the one being read would be mistaken for its header, because a row is
        // also short text with no link inside it.
        if (sibling.tagName === 'A' || sibling.getAttribute('href') !== null) continue
        if (sibling.querySelector('a[href]') !== null) continue
        const text = (sibling.textContent ?? '').trim()
        // Headings are words ("今天", "7 天内", "2025-03", "置顶"); an icon glyph such
        // as the row menu's dots is not one, and must not become a section name.
        if (text === '' || text.length > options.maxGroup || !/[\p{L}\p{N}]/u.test(text)) continue
        // The pinned section's header is a toolbar, so it carries more than the one
        // class a timeline header has. Read as "more than one class", not as a
        // specific hash: the hashes are regenerated per build, a count is not.
        const classes = (sibling.getAttribute('class') ?? '').split(/\s+/).filter(part => part !== '')
        // The *last* header before the row wins: a layer holds one header followed
        // by its rows, which is exactly the section the reader is under.
        nearest = { text, pinned: classes.length > 1 }
      }
      if (nearest !== undefined) break
      onPath = layer
      layer = layer.parentElement
    }
    if (nearest === undefined) return { pinned: false }
    // A pinned row keeps the section's own printed label — 置顶 — because that label
    // is a real heading the reader sees on the website, and dropping it left the
    // pinned rows floating above the timeline with nothing saying what they were.
    // It is still `pinned`, which is what decides the menu action and the ordering.
    return { pinned: nearest.pinned, group: nearest.text }
  }

  const read = (scroll: boolean): unknown => {
    const found = roots()
    if (found.length !== 1) { page.phase = 'sidebar-closed'; return { ok: true, value: page } }
    const root = found[0]!
    if (root.querySelector('._47ef3ad, .fa9e7cfe') !== null) return failure('WEB_HISTORY_LOAD_FAILED')
    if (root.querySelector('._06a97e9') !== null) { page.phase = 'loading'; return { ok: true, value: page } }
    page.loadingMore = root.querySelector('._0f1bc20') !== null
    page.items = []
    const rows = root.querySelectorAll<HTMLAnchorElement>('a._546d736')
    if (rows.length > options.maxItems) return failure('WEB_HISTORY_TOO_LARGE')
    const urls = new Set<string>()
    for (const row of rows) {
      // Multi-select replaces links with button roles. Do not invent targets from internal state.
      const href = row.getAttribute('href')
      const titles = row.querySelectorAll('.c08e6e93')
      // A row without a link is a structure this reader does not understand. A row
      // with a link but no title yet is a row the site has not finished drawing, and
      // the honest answer to that is "not ready", never "unsupported".
      if (href === null) return failure('WEB_HISTORY_UNSUPPORTED')
      if (titles.length !== 1) return failure('WEB_HISTORY_UNAVAILABLE')
      let url: URL
      try { url = new URL(href, location.origin) } catch { return failure('WEB_HISTORY_UNSUPPORTED') }
      if (url.origin !== location.origin || url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== ''
        || !/^\/a\/[\w-]{1,128}\/s\/[\w-]{1,128}$/.test(url.pathname)) return failure('WEB_HISTORY_UNSUPPORTED')
      const title = titles[0]!.textContent?.trim() ?? ''
      if (title === '' || title.length > options.maxTitle) return failure('WEB_HISTORY_UNSUPPORTED')
      if (!urls.has(url.href)) {
        urls.add(url.href)
        // The section the page printed above this row, copied rather than computed.
        const section = sectionOf(row)
        const entry: { url: string; title: string; group?: string; pinned?: boolean } = { url: url.href, title }
        if (section.group !== undefined) entry.group = section.group
        // Only ever present when true: an absent key is "not known to be pinned",
        // and `exactOptionalPropertyTypes` keeps that distinction meaningful.
        if (section.pinned) entry.pinned = true
        page.items.push(entry)
      }
    }
    if (rows.length === 0 && root.querySelector('.fd90d2b2') === null) {
      page.phase = 'sidebar-closed';
      return { ok: true, value: page }
    }
    if (new TextEncoder().encode(JSON.stringify(page)).byteLength > options.maxBytes) return failure('WEB_HISTORY_TOO_LARGE')
    // Explicit user action only: normal website scrolling may ask its own server for the next page.
    // Auto-refresh never scrolls, clicks, submits, reads storage, or calls a private endpoint.
    if (scroll && page.items.length > 0 && !page.loadingMore) reachBottom(root)
    return { ok: true, value: page }
  }

  if (!options.expand) return read(options.more)
  const found = roots()
  // Only a hidden list is worth expanding, and only one we can actually see is a
  // no-op: an on-screen list already answered the question by scrolling.
  if (found.length !== 1 || shown(found[0]!)) {
    return read(options.more)
  }

  // ---- Temporary expansion -------------------------------------------------
  // The website fetches its next batch when *its own* list scrolls, so a collapsed
  // sidebar makes "load more" impossible: the titles are readable (a hidden node
  // still has text) but there is no layout to scroll. The reader explicitly asked
  // for more, so open the sidebar, read, and close it again.
  //
  // Two attempts before this one failed for opposite reasons. Matching labels taught
  // nothing. Matching `aria-controls`/`aria-expanded` matched nothing at all: the
  // page reports `btn7 tl3 exp0 ac0` — seven pressable elements, no ARIA hooks
  // anywhere — so the guarded path was simply never taken.
  //
  // What the page does offer is geometry and a measurable consequence. The list's
  // direct parent is the collapsed box (width 0); pressing the right control makes
  // that width non-zero. So candidates are the visible controls in the page's
  // top-left corner (measurably 34x34 at y=15), tried left to right, and a press
  // counts only if the collapsed box actually widens. Anything else is pressed back
  // before the next candidate, and nothing inside the box is ever eligible — with
  // the box at zero size, its contents cannot even be visible.

  const listRoot = found[0]!
  /** The zero-width ancestor that holds the list while the sidebar is collapsed. */
  const collapsedBox = (): HTMLElement | null => {
    let node: HTMLElement | null = listRoot.parentElement
    for (let step = 1; step <= 8 && node !== null; step++) {
      if (node.getClientRects().length === 0 || node.offsetWidth === 0) return node
      node = node.parentElement
    }
    return null
  }
  const box = collapsedBox()
  if (box === null) return read(options.more)
  const revealed = (): boolean => box.getClientRects().length > 0 && box.offsetWidth > 0
  /** Visible page controls in the top-left corner, left to right, at most three. */
  const cornerControls = (): { element: HTMLElement; rect: DOMRect }[] => Array.from(
    document.querySelectorAll<HTMLElement>('button, [role="button"], [tabindex]'),
  ).filter(element => shown(element) && !box.contains(element)).map(element => ({ element, rect: element.getBoundingClientRect() }))
    .filter(entry => entry.rect.left < 260 && entry.rect.top < 170 && entry.rect.width > 0 && entry.rect.height > 0)
    .toSorted((a, b) => a.rect.left - b.rect.left)

  /** Whether the site is still fetching the batch it renders into the list. */
  const listLoading = (): boolean => found[0]!.querySelector('._06a97e9') !== null
  /**
   * Whether every rendered row has finished rendering.
   *
   * The site mounts a row's anchor before its title node. A read landing inside
   * that gap sees `a._546d736` with no `.c08e6e93` inside it, which the row check
   * below can only describe as "this structure is unsupported" — and that is
   * exactly the 网页版本或历史结构暂不支持 the reader saw on the first refresh
   * attempt, on a page that then worked. Half-rendered is not unsupported.
   * @returns true when no row is missing its title, or there are no rows at all.
   */
  const rowsComplete = (): boolean => {
    for (const row of Array.from(found[0]!.querySelectorAll<HTMLAnchorElement>('a._546d736'))) {
      if (row.querySelectorAll('.c08e6e93').length !== 1) return false
    }
    return true
  }
  const pause = (ms: number): Promise<void> => new Promise(resolve => { setTimeout(resolve, ms) })
  /** Loaded rows, the only thing worth measuring between two reaches. */
  const countRows = (): number => found[0]!.querySelectorAll('a._546d736').length
  const waitFor = async (done: () => boolean, attempts: number): Promise<boolean> => {
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (done()) return true
      // oxlint-disable-next-line eslint/no-await-in-loop -- polling: one attempt at a time by design.
      await pause(80)
    }
    return done()
  }

  // ---- Fold the sidebar back afterwards -------------------------------------
  //
  // The reader's request: the refresh opens the website's sidebar to read it, so it
  // should close it again when it is done. This used to be deliberately skipped —
  // four designs had failed, because the toggle could not be *identified*: matching
  // copy found nothing, `aria-controls`/`aria-expanded` do not exist here, and the
  // corner rule that finds the opener by position cannot find the closer (open, the
  // control has moved into the sidebar header). Pressing an unknown control opened
  // the page's search pane instead.
  //
  // What changed is that these names turn out to live in hover tooltips: 打开边栏
  // while folded, 收起边栏 while open. The delete reader proves that lookup on this
  // page, and this is the same code shape — ask a candidate to name itself, and only
  // press the one that says it folds. Nothing unnamed is ever pressed.

  /** Names the toggle uses, in both states. */
  const TOGGLE_NAMES = ['边栏', '邊欄', '侧边栏', '側邊欄', 'sidebar', '收起', '展开', '展開', '折叠', '摺疊']
  /** Names the search control uses — the one thing here that must never be pressed. */
  const SEARCH_NAMES = ['搜索', '搜尋', '查找', 'search', 'find']

  /** Everything an element says about itself, lower-cased. */
  const selfLabels = (element: HTMLElement): string => {
    const own = ['aria-label', 'title', 'data-testid', 'data-tooltip', 'data-title', 'data-tip', 'name']
      .map(name => element.getAttribute(name))
    const referenced = (element.getAttribute('aria-labelledby') ?? '')
      .split(/\s+/)
      .filter(id => id !== '')
      .map(id => (document.getElementById(id)?.textContent ?? '').trim())
    const inner = Array.from(element.querySelectorAll('[aria-label], [title], svg title, title'))
      .flatMap(node => [node.getAttribute('aria-label'), node.getAttribute('title'), node.textContent])
      .map(value => (value ?? '').trim())
      .filter(value => value !== '' && value.length <= 24)
    return [...own, ...referenced, ...inner]
      .filter((value): value is string => value !== null && value !== undefined && value !== '')
      .join(' ')
      .toLocaleLowerCase()
  }

  /** How opaque an element is, walked up a few ancestors — a faded tip is not a name. */
  const visibleOpacity = (node: HTMLElement): number => {
    let value = 1
    let walk: HTMLElement | null = node
    for (let depth = 0; depth < 6 && walk != null; depth++) {
      const style = getComputedStyle(walk)
      if (style.visibility === 'hidden' || style.display === 'none') return 0
      const own = Number.parseFloat(style.opacity)
      if (!Number.isNaN(own)) value *= own
      walk = walk.parentElement ?? null
      if (walk != null && walk === document.body) break
    }
    return value
  }

  /** Short texts laid out now — the shape of a hover tooltip. */
  const tipShapes = (): Map<HTMLElement, string> => {
    const shapes = new Map<HTMLElement, string>()
    let scanned = 0
    for (const node of document.querySelectorAll<HTMLElement>('[role="tooltip"], [class*="tooltip" i], [class*="popover" i], body *')) {
      if (scanned++ > 2500) break
      if (node.children.length > 0 && node.getAttribute('role') !== 'tooltip' && !/tooltip/i.test(node.getAttribute('class') ?? '')) continue
      const text = (node.textContent ?? '').trim()
      if (text === '' || text.length > 24) continue
      if (!shown(node)) continue
      shapes.set(node, text)
    }
    return shapes
  }

  /** The tooltip this control shows when hovered, lower-cased — or ''. */
  const hoverLabel = async (element: HTMLElement): Promise<string> => {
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
    // A tip the page keeps mounted and merely re-uses is still a name.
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

  /** The controls that could be the sidebar toggle, wherever they sit. */
  const toggleCandidates = (): HTMLElement[] => {
    const width = Math.max(window.innerWidth, 1)
    const band = (() => {
      const limit = width / 2
      let node: HTMLElement | null = listRoot.parentElement ?? null
      let outer: HTMLElement | null = null
      for (let step = 1; step <= 10 && node !== null && node !== document.body; step++) {
        if (node.getBoundingClientRect().width > limit) break
        outer = node
        node = node.parentElement ?? null
      }
      return outer ?? listRoot.parentElement ?? null
    })()
    const pool = Array.from(document.querySelectorAll<HTMLElement>('button, [role="button"], [tabindex]'))
      .filter(element => shown(element) && !element.hasAttribute('disabled') && !holds(listRoot, element))
      .filter(element => !SEARCH_NAMES.some(name => selfLabels(element).includes(name)))
      .map(element => ({ element, rect: element.getBoundingClientRect() }))
      .filter(entry => entry.rect.width >= 12 && entry.rect.height >= 12)
    if (band === null) return pool.map(entry => entry.element)
    const bandRect = band.getBoundingClientRect()
    return pool
      .filter(entry => entry.rect.left >= bandRect.left - 16 && entry.rect.left <= bandRect.right + 16
        && entry.rect.top >= bandRect.top - 16 && entry.rect.top <= bandRect.bottom + 16)
      .toSorted((a, b) => (a.rect.left + a.rect.top) - (b.rect.left + b.rect.top))
      .map(entry => entry.element)
  }

  // ---- Remembering the toggle's place ---------------------------------------
  //
  // The reader asked for this: once a run identifies the toggle, the next run should
  // go straight there instead of walking the candidates again. It is the same rule
  // the delete reader uses, and for the same reason.
  //
  // A remembered coordinate is a shortcut to a *question*, never a press. The point
  // only narrows which control is asked to name itself; if the control standing
  // there no longer says it is the sidebar, the memory is dropped and the full scan
  // runs. One hint per state, because the control moves between them, and the
  // viewport travels with it because this page is responsive.
  const measured: { open?: ToggleHints['open']; folded?: ToggleHints['folded'] } = {}

  /**
   * Record a control that was just proven to move the list.
   * @param element - the control that moved it.
   * @param wasOpen - whether the box was open at the moment being recorded.
   * @param measuredAt - the rect to record, when the caller measured it earlier.
   */
  const recall = (element: HTMLElement, wasOpen: boolean, measuredAt?: DOMRect): void => {
    const rect = measuredAt ?? element.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return
    const hint = {
      width: Math.round(window.innerWidth),
      height: Math.round(window.innerHeight),
      x: Math.round(rect.left + rect.width / 2),
      y: Math.round(rect.top + rect.height / 2),
      label: selfLabels(element).slice(0, 60),
    }
    if (wasOpen) measured.open = hint
    else measured.folded = hint
  }

  /** The control standing where the remembered one stood, or undefined. */
  const nearRemembered = (wasOpen: boolean): HTMLElement | undefined => {
    const hint = wasOpen ? options.hints?.open : options.hints?.folded
    if (hint === undefined) return undefined
    // A resize makes a stored coordinate a lie.
    if (Math.abs(window.innerWidth - hint.width) > 8 || Math.abs(window.innerHeight - hint.height) > 8) return undefined
    // The element under the remembered centre first: that is the one that was
    // measured, and it survives a re-render of its parent. It is only a proposal —
    // the caller still asks it to name itself.
    const atPoint = document.elementFromPoint?.(hint.x, hint.y) as HTMLElement | null | undefined
    if (atPoint != null) {
      const control = atPoint.closest?.('button, [role="button"], [tabindex]')
      if (control != null && !holds(listRoot, control)) return control as HTMLElement
    }
    const tolerance = 24
    for (const element of toggleCandidates()) {
      const rect = element.getBoundingClientRect()
      if (rect.left - tolerance <= hint.x && hint.x <= rect.right + tolerance
        && rect.top - tolerance <= hint.y && hint.y <= rect.bottom + tolerance) return element
    }
    return undefined
  }

  /** Close anything a wrong press opened, without pressing a control. */
  const closeStrays = (): void => {
    for (const target of [document.activeElement, document.body, document.documentElement, document, window]) {
      if (target === null) continue
      for (const type of ['keydown', 'keyup']) {
        target.dispatchEvent(new KeyboardEvent(type, {
          key: 'Escape', code: 'Escape', keyCode: 27, which: 27,
          bubbles: true, cancelable: true, composed: true,
        }))
      }
    }
  }

  /** Whether one element contains another, tolerating a node that cannot answer. */
  const holds = (outer: Element, inner: Element): boolean => {
    try { return typeof outer.contains === 'function' && outer.contains(inner) } catch { return false }
  }

  /**
   * Fold the sidebar this read opened, pressing only a control that names itself.
   * @returns whether the list is hidden again.
   */
  const foldSidebar = async (): Promise<boolean> => {
    if (!shown(listRoot)) return true
    const collapsed = (): boolean => !shown(listRoot)
    // The remembered place first: the control that opened the list is the one that
    // closes it, and it is now sitting where the open-state hint says it should be.
    const remembered = nearRemembered(true)
    const candidates = remembered === undefined
      ? toggleCandidates().slice(0, 6)
      : [remembered, ...toggleCandidates().slice(0, 6).filter(element => element !== remembered)]
    for (const element of candidates) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- each hover and press is sequential.
      if (!element.isConnected) continue
      // oxlint-disable-next-line eslint/no-await-in-loop -- see above.
      const name = `${selfLabels(element)} ${await hoverLabel(element)}`.trim()
      if (name === '') continue
      if (SEARCH_NAMES.some(word => name.includes(word))) continue
      if (!TOGGLE_NAMES.some(word => name.includes(word))) continue
      // Measured before the press: the control relocates once the list changes
      // state, so a rect taken afterwards describes the other slot.
      const rect = element.getBoundingClientRect()
      element.click()
      // oxlint-disable-next-line eslint/no-await-in-loop -- one press, then measured.
      if (await waitFor(collapsed, 8)) {
        // It was open when pressed, so this is the open-state position.
        if (rect.width > 0 && rect.height > 0) {
          measured.open = {
            width: Math.round(window.innerWidth), height: Math.round(window.innerHeight),
            x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2),
            label: name.slice(0, 60),
          }
        }
        return true
      }
      // It named itself as the toggle but did not fold: dismiss whatever it opened
      // and do not press it again — a search button has no off state.
      closeStrays()
    }
    return !shown(listRoot)
  }

  const expandAndRead = async (): Promise<unknown> => {
    // What the read would have returned anyway: a hidden list is not scrolled,
    // because scrolling it is exactly what cannot work.
    const plain = read(false)
    const before = cornerControls()
    let opener: HTMLElement | undefined
    /** The folded-slot rect of the control that turned out to be the opener. */
    let foldedBoxAt: DOMRect | undefined
    // The remembered place first, when the caller kept one: it is asked for its name
    // like any other candidate, so a stale point costs a hover and nothing more.
    const remembered = nearRemembered(false)
    const corner = remembered === undefined ? before.slice(0, 3) : [{ element: remembered }, ...before.slice(0, 3)]
    for (const { element } of corner) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- each press must be verified before the next.
      if (!element.isConnected) continue
      // Measured *before* the press. This page moves the control into the sidebar
      // header the moment the box opens, so a rect taken afterwards describes the
      // open slot while the state being recorded here is the folded one. Recording
      // the wrong slot is why the next run's remembered point landed on empty space,
      // failed `nearRemembered`, and walked the whole candidate list again — every
      // single time, which is exactly what the reader saw.
      const foldedBox = element.getBoundingClientRect()
      element.click()
      // oxlint-disable-next-line eslint/no-await-in-loop -- see above.
      if (await waitFor(revealed, 8)) { opener = element; foldedBoxAt = foldedBox; break }
      // Wrong control: put it back before trying the next one, so a stray menu or
      // panel is never left open over the reader's page.
      element.click()
    }
    if (opener === undefined) return plain
    recall(opener, false, foldedBoxAt)
    await pause(240)
    let result = read(options.more)
    // Let the site finish the fetch this expansion triggered before deciding what
    // the list holds.
    //
    // The reader pressed refresh and saw the sidebar open and close **twice**. The
    // cause was here: the expansion happens before the site has rendered the list it
    // fetches on open, so the read came back `loading` with no rows — a truthful
    // answer, and the wrong one to settle on. The panel's settle window then treated
    // it as "the page has not answered yet" and retried a second later, opening and
    // closing the box a second time. One press, two cycles. Waiting out the site's
    // own fetch costs a beat inside one read instead.
    if (listLoading()) {
      for (let attempt = 0; attempt < options.settleAttempts; attempt++) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- polling the page's own fetch by design.
        await pause(160)
        if (!listLoading()) break
      }
      result = read(options.more)
    }
    // Same reason, one step later: the rows exist but are still being filled in. A
    // read taken now can only call them unsupported, which is the false verdict the
    // reader saw on the first attempt after a refresh.
    for (let attempt = 0; attempt < options.settleAttempts && !rowsComplete(); attempt++) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- polling the page's own render by design.
      await pause(160)
      result = read(options.more)
    }
    if (options.more) {
      // The scroll above only asked the website for its next batch. Wait for the rows
      // to actually arrive, and keep reaching while the list keeps growing: measured
      // on the real page the batch takes ~2.5s and pushes the end ~4000px further
      // down, so a single reach returns the old list and leaves the reader to click
      // again merely to catch up.
      let rows = countRows()
      for (let attempt = 0; attempt < options.settleAttempts; attempt++) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- polling the page's own fetch by design.
        await pause(options.settleDelay)
        const grown = countRows()
        if (grown > rows) {
          rows = grown
          // The end moved: reach it again so the next batch can start.
          reachBottom(found[0]!)
          continue
        }
        break
      }
      result = read(false)
    }
    // Fold back what this read opened.
    //
    // The reader asked for this: pressing refresh opens the website's sidebar to
    // read it, and it should close again when the read is done. Only an expansion
    // *this run* performed is folded — a sidebar the reader had open is theirs, and
    // folding it would be taking their page away from them.
    await foldSidebar()
    // Hand back whatever was measured, so the next run can go straight there. It
    // rides on the success envelope; the caller validates it before keeping it.
    return { ...(result as Record<string, unknown>),
      ...(measured.open === undefined && measured.folded === undefined ? {} : { hints: measured }) }
  }
  return expandAndRead()
}
// oxlint-enable unicorn/consistent-function-scoping

/**
 * Build the reader script for one read.
 * @param more - explicit "load more": allow one scroll of the website's own list.
 * @param expand - explicit user action: temporarily expand a collapsed sidebar.
 * @param hints - where the toggle was found last time, when the caller kept it.
 * @returns source to evaluate inside the guest page.
 */
export function webHistoryScript(more = false, expand = false, hints?: ToggleHints): string {
  const payload: Record<string, unknown> & { advanceList: (root: HTMLElement, reachRounds: number) => void } = {
    script: 'main.6fca03582d.js', more, expand,
    maxItems: WEB_HISTORY_LIMITS.items, maxBytes: WEB_HISTORY_LIMITS.bytes, maxTitle: WEB_HISTORY_LIMITS.title,
    maxGroup: WEB_HISTORY_LIMITS.group,
    reachRounds: WEB_HISTORY_LIMITS.reachRounds, settleAttempts: WEB_HISTORY_LIMITS.settleAttempts,
    settleDelay: WEB_HISTORY_LIMITS.settleDelay,
    // Dropped by JSON.stringify and attached again below as real code.
    advanceList: advanceWebsiteList,
  }
  // Only sent when there is something to send, so an absent hint stays absent.
  if (hints !== undefined && Object.keys(hints).length > 0) payload.hints = hints
  return '(() => { const options = ' + JSON.stringify(payload) + '; options.advanceList = ' + advanceWebsiteList.toString() + '; return (' + readSidebar.toString() + ')(options) })()'
}
