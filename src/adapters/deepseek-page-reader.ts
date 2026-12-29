/** Read-only adapter derived from the official public main.6fca03582d.js render code. */
import { LIMITS } from '../shared/limits'
import { WEB_CAPTURE_ADAPTER, WEB_CAPTURE_CANCEL_KEY } from '../import/web-capture'
import type { CaptureProgress } from '../shared/contracts'

/**
 * How long the in-page walk may scroll before it stops and returns what it has.
 *
 * Sits under the carrier's transport budget (`CAPTURE_MAX_BUDGET_MS`) so the
 * reader — not the transport — decides when to stop, which keeps every message
 * collected so far. A virtual list grows as it loads, so a very long
 * conversation can otherwise walk until something outside kills it and loses
 * the whole capture.
 */
export const WALK_BUDGET_MS = 300000

interface PageOptions {
  adapter: string
  script: string
  maxMessages: number
  maxBytes: number
  cancelKey: string
  /**
   * Time the walk may spend scrolling before it stops and returns what it has.
   *
   * A virtual list grows as it loads, so a very long conversation can keep
   * revealing rows indefinitely; without a deadline the walk is eventually
   * killed from outside (`executeJavaScript` timeout), which loses the whole
   * capture. Stopping here instead keeps every message already collected, and
   * the envelope is `partial` either way. Sits under the caller's budget so the
   * reader — not the transport — decides when to stop.
   */
  maxWalkMs: number
  staticOnly?: boolean
  /**
   * Opt-in: expand the page's thinking areas, read their fragments, and put
   * each area back the way it was. Absent/false keeps the reader click-free.
   */
  captureReasoning?: boolean
}

/**
 * Cancellation channel for the injected reader.
 *
 * `element.executeJavaScript` offers no way to signal a script that is already
 * running in the guest, and the reader is a long-lived async function whose
 * scroll walk can outlast the user's patience. So the cancel flag lives *in the
 * page*: the reader records itself under `cancelKey` and polls it at every step,
 * and the renderer trips it with a second, trivial script. Without this the
 * caller could only stop *waiting* (Promise.race) while the guest kept
 * scrolling the conversation to the bottom — exactly the reported "cancel, but
 * the scrolling will not stop".
 *
 * The key is plugin-owned and namespaced by `WEB_CAPTURE_CANCEL_KEY`; the flag
 * is deleted by the reader on every exit path so a stale `true` can never
 * cancel the next capture.
 */
export interface CaptureCancelSlot extends Partial<CaptureProgress> {
  canceled: boolean
}

/**
 * Reads the live progress a running reader publishes.
 *
 * Returns `null` when no reader is active, so the caller can tell "nothing is
 * running" from "it has not taken a step yet". Every field is optional on the
 * way out: a reader started by an older build of this plugin publishes only
 * `canceled`, and the caller must not be handed `undefined` as a count.
 * @param cancelKey - the plugin-owned slot name.
 * @returns the progress snapshot, or null when no reader holds the slot.
 */
export function captureProgressScript(cancelKey: string): string {
  return '(() => { const slot = globalThis[' + JSON.stringify(cancelKey) + '];'
    + ' if (slot === undefined || slot === null) return null;'
    + ' const num = (value) => (typeof value === "number" && Number.isFinite(value) ? value : 0);'
    + ' return { collected: num(slot.collected), seen: num(slot.seen), blank: num(slot.blank),'
    + ' reasoningSteps: num(slot.reasoningSteps), step: num(slot.step), height: num(slot.height),'
    + ' atBottom: slot.atBottom === true, elapsedMs: num(slot.elapsedMs) } })()'
}

/** Trips the in-page cancel flag. Safe to run when no reader is active. */
export function captureCancelScript(cancelKey: string): string {
  return '(() => { const slot = globalThis[' + JSON.stringify(cancelKey) + '];'
    + ' if (slot) slot.canceled = true; return true })()'
}

/**
 * Polls until a previous reader's cancel slot has been cleared (its `finish`
 * ran and deleted the key), so a new capture never starts scrolling while the
 * canceled reader is still unwinding its walk. A cancel does not stop the guest
 * script synchronously — it checks the flag at the next `pause` — so the old
 * script can keep nudging `scrollTop` for a beat after the user cancels. If the
 * next capture jumps to the top during that beat, the two walks fight and the
 * virtual list renders transitional rows whose parents match neither the user
 * nor assistant wrapper, which the reader reports as `WEB_CAPTURE_UNSUPPORTED`.
 * Waiting here closes that window. Bounded so it can never hang the read.
 */
export function waitForReaderClearScript(cancelKeys: string | readonly string[]): string {
  // A reader started by the previous build of this plugin is still polling its
  // own slot under the old name, so clearing must watch every key this plugin
  // has ever published. A single key still arrives as a plain string.
  const keys = typeof cancelKeys === 'string' ? [cancelKeys] : cancelKeys
  return '(() => new Promise((resolve) => {'
    + ' const keys = ' + JSON.stringify(keys) + ';'
    + ' const started = Date.now();'
    + ' const tick = () => {'
    + '   if (keys.every((key) => globalThis[key] === undefined) || Date.now() - started > 3000) { resolve(true); return }'
    + '   setTimeout(tick, 60)'
    + ' };'
    + ' tick()'
    + ' }))()'
}

/**
 * Self-contained: its compiled function text runs only inside the sandboxed official guest.
 *
 * The page renders conversations as a virtual list — only the visible window
 * exists in the DOM. Before reading, the guest list is scrolled top→bottom (and
 * back) so every message renders at least once; content captured while still
 * rendering is overwritten by the second pass. The envelope keeps
 * `completeness: 'partial'`: the site offers no total count, so scrolling makes
 * the capture best-effort complete, never a claimed server-side full.
 */
// oxlint-disable unicorn/consistent-function-scoping -- Helpers must stay inside the stringified function; outer closures do not exist in the guest.
async function readRenderedConversation(options: PageOptions): Promise<unknown> {
  const failure = (code: string): unknown => ({ ok: false, code })
  // Cancellation slot: registered before any await so a cancel that arrives
  // while an earlier capture is still unwinding can never be observed as this
  // capture's own flag.
  const slot: CaptureCancelSlot = { canceled: false }
  const holder = globalThis as unknown as Record<string, CaptureCancelSlot | undefined>
  const previous = holder[options.cancelKey]
  holder[options.cancelKey] = slot
  const canceled = (): boolean => slot.canceled
  // Every exit path clears the slot, but only if it is still ours.
  const finish = (result: unknown): unknown => {
    if (holder[options.cancelKey] === slot) delete holder[options.cancelKey]
    else if (previous !== undefined) holder[options.cancelKey] = previous
    return result
  }
  if (location.origin !== 'https://chat.deepseek.com') return finish(failure('WEB_NAVIGATION_BLOCKED'))
  const knownBuild = Array.from(document.scripts).some(script => {
    try { const url = new URL(script.src); return url.origin === 'https://fe-static.deepseek.com'
      && (url.pathname.endsWith('/' + options.script) || /^\/chat\/static\/main\.[0-9a-f]{8,16}\.js$/.test(url.pathname)) } catch { return false }
  })
  if (!knownBuild) return finish(failure('WEB_CAPTURE_UNSUPPORTED'))
  const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))
  // Cancellation-aware wait: the caller stops caring the moment the user
  // cancels, so a long settle step must not hold the scroll loop alive.
  const pause = async (ms: number): Promise<boolean> => { await sleep(ms); return !canceled() }
  /**
   * The row key of the first rendered message, or `''` when there is none.
   *
   * This is the signal that a scroll step actually swapped the virtual list's
   * window: row *count* never changes (the window is a fixed number of rows),
   * but the first row's key does. Read through querySelectorAll because a
   * synthetic page need only provide the collection form.
   * @returns the first row's key, or an empty string.
   */
  const firstRowKeyOf = (): string => {
    const first = Array.from(document.querySelectorAll<HTMLElement>('.ds-message'))[0]
    if (first === undefined) return ''
    // Same lookup `keyOf` uses: the list key lives on an *ancestor* of the
    // message row, not on the row itself. Reading the row's own attribute found
    // nothing on the live page and fell back to its text, so the wait watched a
    // value that did not track the window.
    const key = first.closest('[data-virtual-list-item-key]')?.getAttribute('data-virtual-list-item-key')
    // A row the list has mounted but not hydrated has no key yet; its ordinal
    // position is the honest stand-in, and an empty string means "nothing read".
    return (key ?? (first.textContent ?? '')).slice(0, 64)
  }
  /**
   * Wait until the scrolled window has rendered, bounded by a frame cap.
   *
   * The old fixed 180 ms wait paid the same cost whether or not the list had
   * drawn, and was too short exactly when a row was slow. Watching the first
   * row's key answers the real question, and the cap keeps progress even when
   * the page will never change (the bottom, or a genuinely unrenderable row).
   * `before` is captured *before* the scroll so a synchronous render (a test
   * page, or a fast swap) is already seen as changed on the first look.
   * @param before - first row key before this step scrolled.
   * @returns false when the capture was canceled during the wait.
   */
  const settle = async (before: string): Promise<boolean> => {
    /**
     * One rendered frame, or a short timer, whichever comes first.
     *
     * A hidden document — the guest is `display: none` while the review dialog
     * is open — does not run animation frames at all, so waiting on
     * `requestAnimationFrame` alone hangs the walk until the transport gives up.
     * Racing it with a timer means the wait always completes: on a visible page
     * the frame wins (and is what "rendered" means), and on a hidden one the
     * timer does.
     * @returns when the wait is over.
     */
    const frame = (): Promise<void> => new Promise<void>(resolve => {
      let done = false
      const finishWait = (): void => { if (done) return; done = true; resolve() }
      if (typeof requestAnimationFrame === 'function') {
        try { requestAnimationFrame(finishWait) } catch { /* fall through to the timer */ }
      }
      setTimeout(finishWait, 32)
    })
    // Eight frames is plenty for a window swap and keeps a step that changes
    // nothing cheap: a long conversation needs thousands of steps, so the
    // per-step ceiling is what decides whether the walk finishes at all.
    for (let i = 0; i < 8; i++) {
      if (canceled()) return false
      // Already swapped (sync render or a fast frame) — no wait needed.
      if (firstRowKeyOf() !== before) return true
      // oxlint-disable-next-line no-await-in-loop
      await frame()
    }
    return !canceled()
  }
  // With an unsent draft, the website may replace the Stop control with Send while generating.
  if (Array.from(document.querySelectorAll('textarea')).some(input => input.value.trim() !== '')) {
    return finish(failure('WEB_CAPTURE_DRAFT_PRESENT'))
  }
  // Exact controls/loader from the gated frontend build; no guessed translated tooltip.
  const controls = Array.from(document.querySelectorAll('._52c986b'))
  if (controls.some(control => control.querySelector('[data-icon="spin"]') !== null
    || Array.from(control.querySelectorAll('path')).some(path => (path.getAttribute('d') ?? '').startsWith('M2 4.88C2 3.68009')))
    || document.querySelector('.ds-message .b4e4476b') !== null) return finish(failure('WEB_CAPTURE_BUSY'))
  if (canceled()) return finish(failure('WEB_CAPTURE_CANCELED'))

  let unsupported = false
  const fence = (text: string, minimum = 3): string => {
    let length = minimum
    for (const match of text.matchAll(/`+/g)) length = Math.max(length, match[0].length + 1)
    return '`'.repeat(length)
  }
  /**
   * The language label of one rendered code block, or `''` when it has none.
   *
   * Measured on the live page (build main.6fca03582d.js): the label is the first
   * cell of the block's own banner —
   *   .md-code-block > .md-code-block-banner-wrap > .md-code-block-banner
   *     > <wrapper> > <first cell><span>matlab</span></first cell> <copy/download>
   * — and `.md-code-block-infostring` does not exist in that build at all (9 blocks
   * on screen, zero matches). Reading only the old class therefore returned `''`
   * for every fence, which is why an exported block showed the reading side's
   * generic "code block" label and no highlighting.
   *
   * The first cell is used rather than the whole banner because the banner's text
   * is the label *and* the button row concatenated ("matlab复制下载"), and rather
   * than a hashed class because those change between builds. A leaf whose whole
   * text is one short token is the label; the buttons live in the next cell.
   * @param block - the `.md-code-block` wrapper, or a bare `<pre>`.
   * @returns the language token, or `''`.
   */
  const languageOf = (block: HTMLElement): string => {
    const legacy = (block.querySelector('.md-code-block-infostring')?.textContent ?? '').trim()
    if (/^[\w.+#-]{1,40}$/.test(legacy)) return legacy
    const banner = block.querySelector('.md-code-block-banner')
    const firstCell = banner?.firstElementChild?.firstElementChild
    if (firstCell !== undefined && firstCell !== null) {
      for (const leaf of Array.from(firstCell.querySelectorAll('*'))) {
        if (leaf.children.length > 0) continue
        const text = (leaf.textContent ?? '').trim()
        if (/^[\w.+#-]{1,40}$/.test(text)) return text
      }
      const own = (firstCell.textContent ?? '').trim()
      if (/^[\w.+#-]{1,40}$/.test(own)) return own
    }
    return ''
  }
  const read = (node: Node, listDepth = 0): string => {
    if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? ''
    if (!(node instanceof HTMLElement)) return ''
    if (['SCRIPT', 'STYLE', 'BUTTON', 'INPUT', 'TEXTAREA'].includes(node.tagName)) return ''
    // A code block is recognised by what the node itself is, not by whether a
    // distant descendant happens to be a `<pre>`. A `querySelector('pre')` here
    // recursed into every ancestor container, so a whole assistant message that
    // merely *contained* a code block was treated as one code block and its
    // surrounding prose (the search notice, the explanation paragraph, the
    // heading) was swallowed — which is exactly how an export came back as a
    // bare code fence with all its text gone. Only a node that IS a `<pre>`, or
    // is the site's own `.md-code-block` wrapper, is a code block.
    const codePre = node.tagName === 'PRE' ? node
      : node.classList.contains('md-code-block') ? node.querySelector('pre') : null
    if (codePre !== null) {
      const code = codePre.textContent ?? ''
      const marker = fence(code)
      // A bare `<pre>` carries its banner in the enclosing wrapper, so look one
      // level out before giving up on the language.
      const language = languageOf(node) || (node.parentElement === null ? '' : languageOf(node.parentElement))
      return '\n\n' + marker + language + '\n'
        + code + (code.endsWith('\n') ? '' : '\n') + marker + '\n\n'
    }
    if (node.classList.contains('md-code-block')) { unsupported = true; return '' }
    if (node.classList.contains('katex')) {
      const tex = node.querySelector('annotation[encoding="application/x-tex"]')?.textContent
      if (tex === undefined || tex === null) { unsupported = true; return '' }
      return '$' + tex + '$'
    }
    if (node.tagName === 'BR') return '\n'
    if (node.tagName === 'IMG') {
      // The picture itself is not transferred, but the page's own URL for it is
      // part of the rendered DOM, so it is recorded as a link rather than a bare
      // placeholder — same reading of an attribute as the `<a>` case below, with
      // no request made and no account session used. Only an absolute http(s)
      // URL is kept: a `blob:` URL dies with the tab, and a `data:` URL would
      // inline the whole picture into the message text, which is precisely the
      // context bloat this avoids. Length bound matches `maxSourceUrlLength`.
      const alt = (node.getAttribute('alt') ?? '').trim().replace(/\]/g, '\\]')
      const label = alt === '' ? '图片' : '图片: ' + alt.slice(0, 60)
      const src = (node.getAttribute('src') ?? '').trim()
      const usable = /^https?:\/\//i.test(src) && src.length <= 2048 && !/[\s<>]/.test(src)
      return usable ? '[' + label + '](<' + src + '>)' : '[' + label + ']'
    }
    const children = Array.from(node.childNodes, child => read(child, listDepth)).join('')
    if (node.tagName === 'A') {
      const href = node.getAttribute('href') ?? ''
      return /^[a-z][\w+.-]*:/i.test(href) && !/[\s<>]/.test(href)
        ? '[' + children.replace(/\]/g, '\\]') + '](<' + href + '>)' : children
    }
    if (node.tagName === 'CODE') {
      const marker = fence(children, 1)
      return marker + ' ' + children + ' ' + marker
    }
    if (node.tagName === 'UL' || node.tagName === 'OL') {
      const ordered = node.tagName === 'OL'
      // `<ol start="3">` and `value` on an item shift the numbering; the site
      // emits neither today, but honoring them keeps a numbered list faithful
      // if it ever does.
      const declaredStart = Number(node.getAttribute('start') ?? '')
      let counter = Number.isSafeInteger(declaredStart) && declaredStart !== 0 ? declaredStart : 1
      const indent = '  '.repeat(listDepth)
      const items: string[] = []
      for (const child of Array.from(node.childNodes)) {
        if (!(child instanceof HTMLElement) || child.tagName !== 'LI') continue
        const value = Number(child.getAttribute('value') ?? '')
        if (ordered && Number.isSafeInteger(value) && value !== 0) counter = value
        const marker = ordered ? counter + '. ' : '- '
        counter += 1
        // A list item's own text is read at the CHILD depth, so a nested list
        // inside it knows to indent one level further. Only text before the
        // first nested list belongs on the marker line.
        const own: string[] = []
        const nested: string[] = []
        for (const part of Array.from(child.childNodes)) {
          if (part instanceof HTMLElement && (part.tagName === 'UL' || part.tagName === 'OL')) {
            nested.push(read(part, listDepth + 1))
          } else {
            own.push(read(part, listDepth))
          }
        }
        const text = own.join('').replace(/\s*\n\s*/g, ' ').trim()
        // A tight list has one line per item: `- text` then any nested block.
        const nestedText = nested.join('').replace(/^\n+|\n+$/g, '')
        items.push(indent + marker + text + (nestedText === '' ? '' : '\n' + nestedText))
      }
      const body = items.join('\n')
      // A nested list is already positioned by its parent item; only a
      // top-level list opens its own block.
      return listDepth === 0 ? '\n\n' + body + '\n\n' : '\n' + body + '\n'
    }
    if (node.tagName === 'LI') {
      // A stray `<li>` outside any list still reads as an item rather than
      // vanishing into the paragraph flow.
      const indent = '  '.repeat(listDepth)
      return indent + '- ' + children.replace(/\s*\n\s*/g, ' ').trim()
    }
    if (/^H[1-6]$/.test(node.tagName)) return '\n\n' + '#'.repeat(Number(node.tagName.slice(1))) + ' ' + children + '\n\n'
    if (node.tagName === 'STRONG' || node.tagName === 'B') return '**' + children + '**'
    if (node.tagName === 'EM' || node.tagName === 'I') return '*' + children + '*'
    if (node.tagName === 'TABLE') return readTable(node)
    if (node.tagName === 'TD' || node.tagName === 'TH' || node.tagName === 'TR'
      || node.tagName === 'THEAD' || node.tagName === 'TBODY' || node.tagName === 'TFOOT'
      || node.tagName === 'CAPTION' || node.tagName === 'COLGROUP' || node.tagName === 'COL') {
      // Reached only for a cell/row outside a `<table>` we already handled
      // (a malformed fragment): its cells stay tab-separated rather than
      // collapsing into one unreadable run.
      return children.replace(/\s*\n\s*/g, ' ').trim()
    }
    if (['P', 'DIV', 'UL', 'OL', 'BLOCKQUOTE'].includes(node.tagName)) return '\n' + children + '\n'
    return children
  }
  /**
   * Render a `<table>` as a Markdown pipe table.
   *
   * A table is the one structure that cannot survive being flattened into the
   * paragraph flow: the previous handling emitted cells as `text\t` inside a
   * bare `\n` wrapper, which dropped the header/body distinction and produced
   * no table syntax at all, so a captured table read back as one run-on line.
   *
   * Alignment is read from the site's own `style`/`align` attributes when it
   * states one; otherwise the column is left unaligned. A cell's inline pipes
   * are escaped so a value containing `|` cannot invent a column.
   *
   * @param table - the `<table>` element.
   * @returns a block-level Markdown table, or the flattened text when the table
   *   has no rows at all.
   */
  const readTable = (table: HTMLElement): string => {
    const cellText = (cell: HTMLElement): string => Array.from(cell.childNodes, child => read(child))
      .join('')
      // A cell is one line in the output, so internal breaks become spaces and
      // any pipe is escaped rather than allowed to split the column.
      .replace(/\s*\n\s*/g, ' ')
      .replace(/\|/g, '\\|')
      .trim()
    const spanOf = (cell: HTMLElement): number => {
      const span = Number(cell.getAttribute('colspan') ?? '')
      return Number.isSafeInteger(span) && span > 1 ? span : 1
    }
    const alignmentOf = (cell: HTMLElement): string => {
      const declared = (cell.getAttribute('align') ?? '').toLowerCase()
      if (declared === 'center' || declared === 'right' || declared === 'left') return declared
      const style = (cell.getAttribute('style') ?? '').replace(/\s+/g, '')
      const match = /text-align:(center|right|left)/i.exec(style)
      return match?.[1]?.toLowerCase() ?? ''
    }
    const rows: string[][] = []
    let alignments: string[] = []
    let hasHeader = false
    // Walk every row in document order; `<thead>` cells are headers, and a
    // leading row made only of `<th>` is a header too (how most Markdown
    // renderers emit a table without a `<thead>`).
    const sections = Array.from(table.querySelectorAll<HTMLElement>('tr'))
    sections.forEach((row, rowIndex) => {
      const cells = Array.from(row.children).filter((child): child is HTMLElement =>
        child instanceof HTMLElement && (child.tagName === 'TD' || child.tagName === 'TH'))
      if (cells.length === 0) return
      const inHead = row.closest('thead') !== null
      const allHeaders = cells.every(cell => cell.tagName === 'TH')
      if (rowIndex === 0 && (inHead || allHeaders)) hasHeader = true
      const values: string[] = []
      cells.forEach(cell => {
        values.push(cellText(cell))
        // `colspan` widens the row so every row has the same column count;
        // the extra columns stay empty rather than shifting later cells.
        for (let extra = 1; extra < spanOf(cell); extra++) values.push('')
      })
      if (rows.length === 0 && (inHead || allHeaders)) alignments = cells.map(alignmentOf)
      rows.push(values)
    })
    if (rows.length === 0) return '\n' + Array.from(table.childNodes, child => read(child)).join('') + '\n'
    const columns = Math.max(...rows.map(row => row.length))
    const pad = (row: string[]): string[] => Array.from({ length: columns }, (_, index) => row[index] ?? '')
    const padCell = (value: string): string => value === '' ? '   ' : ' ' + value + ' '
    const lines: string[] = []
    // Markdown requires a header row. When the site gives one (`<thead>` or a
    // leading all-`<th>` row) it is emitted as the header and the remaining rows
    // follow. When it does NOT — a body-only table — that first row is real
    // data: promoting it to the header as well would duplicate it, so an empty
    // header is synthesized and every row is emitted as data.
    const body = hasHeader ? rows.slice(1) : rows
    lines.push('|' + pad(hasHeader ? rows[0] ?? [] : []).map(padCell).join('|') + '|')
    lines.push('|' + Array.from({ length: columns }, (_, index) => {
      const marker = alignments[index] === 'center' ? ':---:' : alignments[index] === 'right' ? '---:' : alignments[index] === 'left' ? ':---' : '---'
      return ' ' + marker + ' '
    }).join('|') + '|')
    for (const row of body) lines.push('|' + pad(row).map(padCell).join('|') + '|')
    return '\n\n' + lines.join('\n') + '\n\n'
  }
  /**
   * Whether a row shows an attachment instead of a text body.
   *
   * Two measured shapes, both from live conversations where one of them failed the
   * whole capture with "structure unsupported" and made every message unimportable:
   *  - an image sent on its own is a bare `<img>`, with no text of its own;
   *  - an uploaded file is an attachment card (`._25c7358`) that carries the file name
   *    and size as text but has no `.ds-collapsible-text` body.
   *
   * The test is about the outcome, not the element: whatever the row renders, if its
   * body selector found nothing and the row still says something (or holds an image),
   * it is a real message and its text is the honest record of it. A row that renders
   * nothing at all still fails loudly, so a genuinely changed selector cannot pass
   * silently as an empty message.
   * @param row - one rendered message row.
   * @returns true when the row is an attachment and not a text message.
   */
  const isAttachmentRow = (row: HTMLElement): boolean => (row.textContent ?? '').trim() !== ''
    || row.querySelector('img') !== null

  /** Stable identity of one rendered row, from the virtual list's own key. */
  const keyOf = (row: HTMLElement, index: number): string =>
    row.closest('[data-virtual-list-item-key]')?.getAttribute('data-virtual-list-item-key')
    ?? 'rendered-' + String(index + 1)

  /**
   * Whether the virtual list has mounted this row but not hydrated it yet.
   *
   * Measured on the live page: right after a jump (`scrollTop = 0`) the list keeps
   * painting its *previous* window for a beat, and the items it is rebuilding show
   * as an empty shimmer placeholder — `<div class="cc804671 _4037039" style="width:
   * 240px; height: 60px">` with no text, no image and no message body. That is a
   * transient render state, not a message, and not a structural anomaly. Treating
   * it as one aborted the whole capture with `WEB_CAPTURE_UNSUPPORTED` before the
   * walk had taken a single step, which is exactly what a reader saw as "cancel,
   * retry, and it fails instantly without even scrolling".
   */
  const isUnrenderedRow = (row: HTMLElement): boolean => {
    if ((row.textContent ?? '').trim() !== '') return false
    if (row.querySelector('img') !== null) return false
    return row.querySelector('.ds-assistant-message-main-content') === null
      && row.querySelector('.ds-collapsible-text') === null
  }

  /** Parse one rendered row; structural anomalies are never transient and fail the capture. */
  const rowContent = (row: HTMLElement, index: number):
    { ok: false; code: string } | { ok: true; id: string; role: 'user' | 'assistant'; content: string } => {
    const isUser = row.closest('._9663006') !== null
    const isAssistant = row.closest('._4f9bf79') !== null
    if (isUser === isAssistant) return { ok: false, code: 'WEB_CAPTURE_UNSUPPORTED' }
    const bodies = row.querySelectorAll<HTMLElement>(isUser ? '.ds-collapsible-text > div > span' : '.ds-assistant-message-main-content')
    // An image or a file sent on its own renders without a text body at all. Text-only
    // capture cannot transfer the attachment, so it records what the row itself says:
    // `[图片: alt]` for an image, or the card's own name and size for a file.
    if (bodies.length === 0 && isAttachmentRow(row)) {
      const key = keyOf(row, index)
      // `read` walks child nodes to translate markup; an attachment card may carry its
      // name and size as one flat text node, so take whichever of the two actually
      // yields something rather than assuming the markup walk finds it.
      const rendered = read(row).replace(/^\n+|\n+$/g, '')
      const content = rendered.trim() === '' ? (row.textContent ?? '').trim() : rendered
      return { ok: true, id: key, role: isUser ? 'user' : 'assistant', content }
    }
    if (bodies.length !== 1 || row.querySelector('textarea') !== null) return { ok: false, code: 'WEB_CAPTURE_UNSUPPORTED' }
    const body = bodies[0]
    if (body === undefined) return { ok: false, code: 'WEB_CAPTURE_UNSUPPORTED' }
    // User rows keep their flat text: the site renders a user message through a
    // different component whose child markup is not the assistant's, and walking
    // it changed how rows were recognised at all (measured: five capture tests
    // went from pass to fail). Code fences in user messages therefore stay as
    // their plain text, which is faithful — nothing is lost, it is simply not
    // coloured on the reading side.
    const content = isUser ? body.textContent ?? '' : read(body).replace(/^\n+|\n+$/g, '')
    return { ok: true, id: keyOf(row, index), role: isUser ? 'user' : 'assistant', content }
  }

  /**
   * Thinking-area helpers. The live page mounts one collapsible area per
   * assistant reply; when expanded, each THINK fragment is its own
   * `.ds-think-content` node in document order. The header title is a rendered
   * language string, while the collapsed-state class is build-specific, so the
   * finder prefers the measured build hook and falls back to the title plus the
   * header's empty body slot / clickable ancestor. Nothing outside the header
   * is ever clicked, and an unrecognized structure only marks the report
   * unsupported — it never guesses a control to press.
   */
  const THINK_TITLE = /^(?:已(?:深度)?思考\s*[（(]\s*用时\s*\d+\s*秒\s*[）)]|正在思考|已停止|Thought for \d+ seconds?|Thinking|Stopped)$/i
  const compactText = (el: Element): string => (el.textContent ?? '').replace(/\s+/g, ' ').trim()
  const thinkNodesOf = (row: HTMLElement): HTMLElement[] =>
    Array.from(row.querySelectorAll<HTMLElement>('.ds-think-content'))
  const thinkHeaderOf = (row: HTMLElement): { header: HTMLElement | null; detected: boolean } => {
    const measured = Array.from(row.querySelectorAll<HTMLElement>('._245c867'))
      .find(el => THINK_TITLE.test(compactText(el)))
    if (measured !== undefined) return { header: measured, detected: true }
    const leaves: HTMLElement[] = []
    for (const el of Array.from(row.querySelectorAll<HTMLElement>('*'))) {
      // The answer body is never a control: a literal "已思考（用时…）" in the
      // prose must not be mistaken for the collapsible header.
      if (el.closest('.ds-assistant-message-main-content') !== null) continue
      const text = compactText(el)
      if (!THINK_TITLE.test(text)) continue
      if (Array.from(el.children).some(child => compactText(child) === text)) continue
      leaves.push(el)
    }
    for (const leaf of leaves) {
      let pointerCandidate: HTMLElement | null = null
      let cur: HTMLElement | null = leaf
      while (cur !== null && cur !== row) {
        // Current build header root and its empty measuring slot.
        if (cur.classList.contains('_245c867')
          || Array.from(cur.children).some(child => child.classList.contains('c99b79f8'))) {
          return { header: cur, detected: true }
        }
        if (typeof getComputedStyle === 'function') {
          try { if (getComputedStyle(cur).cursor === 'pointer') pointerCandidate = cur } catch { /* keep walking */ }
        }
        cur = cur.parentElement
      }
      if (pointerCandidate !== null) return { header: pointerCandidate, detected: true }
    }
    return { header: null, detected: leaves.length > 0 }
  }
  /** Read thinking fragments in DOM order and restore a collapsed area after reading. */
  const readReasoningForRow = async (row: HTMLElement): Promise<{ steps: string[]; failed: boolean }> => {
    const readSteps = (): string[] => thinkNodesOf(row)
      .map(node => read(node).replace(/^\n+|\n+$/g, ''))
      .filter(text => text.trim() !== '')
    const mounted = thinkNodesOf(row)
    if (mounted.length > 0) {
      const steps = readSteps()
      return steps.length > 0 ? { steps, failed: false } : { steps: [], failed: true }
    }
    const found = thinkHeaderOf(row)
    const header = found.header
    if (header === null) return { steps: [], failed: found.detected }
    const measuredBuild = header.classList.contains('_245c867')
    // In the measured build the collapsed class is the only reliable state
    // marker. If a known header is already expanded (no collapsed class), do
    // not click it: clicking would close the content we were trying to read.
    if (measuredBuild && !header.classList.contains('_34a54ec')) {
      for (let i = 0; i < 4; i++) {
        if (canceled()) return { steps: [], failed: true }
        // oxlint-disable-next-line no-await-in-loop
        await sleep(40)
        const steps = readSteps()
        if (steps.length > 0) return { steps, failed: false }
      }
      return { steps: [], failed: true }
    }
    let clicked = false
    try {
      if (canceled()) return { steps: [], failed: true }
      header.click()
      clicked = true
      for (let i = 0; i < 30; i++) {
        if (canceled()) return { steps: [], failed: true }
        const steps = readSteps()
        if (steps.length > 0) return { steps, failed: false }
        // oxlint-disable-next-line no-await-in-loop
        await sleep(50)
      }
      return { steps: [], failed: true }
    } catch {
      return { steps: [], failed: true }
    } finally {
      // The row stays collapsed exactly as the reader found it, even when a
      // cancellation or a read failure interrupted the expansion.
      if (clicked) {
        try { header.click() } catch { /* row may have been recycled */ }
        // React commits the state change asynchronously in some hosts. Wait,
        // bounded, for the fragments to unmount before the walk scrolls away.
        for (let i = 0; i < 4 && thinkNodesOf(row).length > 0; i++) {
          // oxlint-disable-next-line no-await-in-loop
          await sleep(20)
        }
      }
    }
  }

  // The message list is virtualized: only the visible window is in the DOM.
  // Find the scroll container so the whole list can be walked top→bottom.
  let scrollEl: HTMLElement | null = null
  for (const it of Array.from(document.querySelectorAll<HTMLElement>('[data-virtual-list-item-key]'))) {
    let cur: HTMLElement | null = it.parentElement
    for (let i = 0; i < 8 && cur; i++) {
      if (cur.scrollHeight > cur.clientHeight + 50) { scrollEl = cur; break }
      cur = cur.parentElement
    }
    if (scrollEl !== null) break
  }

  const rows0 = Array.from(document.querySelectorAll<HTMLElement>('.ds-message'))
  if (rows0.length === 0) return finish(failure('WEB_CAPTURE_EMPTY'))
  if (rows0.length > options.maxMessages) return finish(failure('INPUT_TOO_LARGE'))

  type CapturedMessage = {
    id: string
    role: 'user' | 'assistant'
    content: string
    reasoningSteps?: string[]
  }
  const messages: CapturedMessage[] = []
  /** Successful reasoning fragments per message, in DOM order. */
  const reasoningById = new Map<string, string[]>()
  /** Messages where a thinking area was detected but could not be read. */
  const reasoningFailed = new Set<string>()
  const reasoningChecked = new Set<string>()
  const reasoningReport = (): { status: string; messages: number; steps: number } => {
    if (options.captureReasoning !== true) return { status: 'disabled', messages: 0, steps: 0 }
    let messageCount = 0
    let stepCount = 0
    for (const steps of reasoningById.values()) {
      if (steps.length === 0) continue
      messageCount += 1
      stepCount += steps.length
    }
    const failed = reasoningFailed.size
    const status = messageCount === 0 ? (failed === 0 ? 'none' : 'unsupported')
      : failed === 0 ? 'captured' : 'partial'
    return { status, messages: messageCount, steps: stepCount }
  }
  // Builds the final capture envelope from whatever is in `messages`; used by both
  // the scrolled walk and the static-only read so the two paths share one shape.
  /**
   * Whether the walk stopped at its deadline rather than at the bottom.
   *
   * Reported in the envelope's `probe` so a capture that is merely *partial*
   * can be told apart from one that reached the end. The walk is `partial`
   * either way — the site publishes no total — but a reader whose capture
   * stopped early deserves to know why it is short.
   */
  let walkTimedOut = false
  const captureEnvelope = (): unknown => {
    if (messages.length > options.maxMessages) return finish(failure('INPUT_TOO_LARGE'))
    const capture = { adapter: options.adapter, url: location.origin + location.pathname,
      title: document.title.trim() || 'DeepSeek', scope: 'rendered-current-branch', completeness: 'partial',
      messages, reasoning: reasoningReport() }
    if (new TextEncoder().encode(JSON.stringify(capture)).byteLength > options.maxBytes - 256) return finish(failure('INPUT_TOO_LARGE'))
    return finish(walkTimedOut
      ? { ok: true, value: capture, probe: `walk-deadline messages=${messages.length} maxWalkMs=${options.maxWalkMs}` }
      : { ok: true, value: capture })
  }
  if (scrollEl === null) {
    // No virtual list: a single strict pass over every rendered row.
    for (let index = 0; index < rows0.length; index += 1) {
      const row = rows0[index]
      if (row === undefined) continue
      if (canceled()) return finish(failure('WEB_CAPTURE_CANCELED'))
      const parsed = rowContent(row, index)
      if (!parsed.ok) return finish(failure(parsed.code))
      if (unsupported || parsed.content.trim() === '') return finish(failure('WEB_CAPTURE_UNSUPPORTED'))
      if (parsed.content.length > options.maxBytes) return finish(failure('INPUT_TOO_LARGE'))
      if (parsed.role === 'assistant' && options.captureReasoning === true && !reasoningChecked.has(parsed.id)) {
        // oxlint-disable-next-line no-await-in-loop
        const found = await readReasoningForRow(row)
        reasoningChecked.add(parsed.id)
        if (found.failed) reasoningFailed.add(parsed.id)
        else if (found.steps.length > 0) reasoningById.set(parsed.id, found.steps)
      }
      const entry: CapturedMessage = { id: parsed.id, role: parsed.role, content: parsed.content }
      const steps = reasoningById.get(parsed.id)
      if (steps !== undefined) entry.reasoningSteps = steps
      messages.push(entry)
    }
  } else {
    // Scrolled path: walk the virtual list so every message renders at least
    // once. Content read while still rendering is skipped this window and
    // overwritten by the second top→bottom pass.
    const collected = new Map<string, { role: 'user' | 'assistant'; content: string; reasoningSteps?: string[] }>()
    // Rows the virtual list mounted but never hydrated. Measured on a live
    // conversation: one message that carries an attachment card can stay a bare
    // 240x60 shimmer for the whole walk — the page itself never renders it, so no
    // amount of scrolling recovers it. That is one unreadable message, not a
    // broken page: failing every capture over it made the export impossible, and
    // dropping it silently would misreport the conversation. So it is recorded
    // with an explicit marker, which keeps the export honest and still `partial`.
    const blank = new Map<string, 'user' | 'assistant'>()
    /** When the walk began; the deadline and the reported elapsed time share it. */
    const walkStart = Date.now()
    /**
     * Publish the walk's live progress for the panel to display.
     *
     * Only the page can count what the virtual list has mounted, so the numbers
     * go into the same slot the cancel flag lives in and the carrier polls them.
     * `seen` is one past the highest *ordinal* key observed: the live page's
     * keys are list ordinals, so that is exactly how far down the list the walk
     * has reached — `collected` and `seen` together are what show whether a
     * position was skipped. A page whose keys are synthetic would make the
     * number meaningless, so it is reported as 0 instead of as a wrong count.
     * @param step - scroll steps taken so far.
     * @param atBottom - whether the walk has reached the bottom of the list.
     */
    const publish = (step: number, atBottom: boolean): void => {
      const highest = (keys: Iterable<string>): number => {
        let max = 0
        for (const key of keys) {
          if (!/^\d+$/.test(key)) continue
          const value = Number(key) + 1
          if (value > max) max = value
        }
        return max
      }
      const ordinal = highest(collected.keys()) > 0 || highest(blank.keys()) > 0
      slot.seen = ordinal ? Math.max(highest(collected.keys()), highest(blank.keys())) : 0
      slot.collected = collected.size
      slot.blank = blank.size
      let reasoningSteps = 0
      for (const steps of reasoningById.values()) reasoningSteps += steps.length
      slot.reasoningSteps = reasoningSteps
      slot.step = step
      slot.height = scrollEl === null ? 0 : scrollEl.scrollHeight
      slot.atBottom = atBottom
      slot.elapsedMs = Date.now() - walkStart
    }
    const grab = async (): Promise<string | null> => {
      // A row whose wrapper is present but whose contents are still being built
      // (a `.md-code-block` with no `<pre>` yet, a katex node with no tex source)
      // sets `unsupported` inside `read`. That is the same transient render beat
      // as a shimmer placeholder, so the flag is judged on the most recent grab
      // instead of poisoning the whole walk from the first step that saw one.
      unsupported = false
      for (const [index, row] of Array.from(document.querySelectorAll<HTMLElement>('.ds-message')).entries()) {
        if (canceled()) return null
        if (isUnrenderedRow(row)) {
          blank.set(keyOf(row, index), row.closest('._9663006') !== null ? 'user' : 'assistant')
          continue
        }
        const parsed = rowContent(row, index)
        if (!parsed.ok) return parsed.code
        if (parsed.content.trim() === '') continue
        if (parsed.role === 'assistant' && options.captureReasoning === true && !reasoningChecked.has(parsed.id)) {
          // oxlint-disable-next-line no-await-in-loop
          const found = await readReasoningForRow(row)
          reasoningChecked.add(parsed.id)
          if (found.failed) reasoningFailed.add(parsed.id)
          else if (found.steps.length > 0) reasoningById.set(parsed.id, found.steps)
        }
        const message: { role: 'user' | 'assistant'; content: string; reasoningSteps?: string[] } = {
          role: parsed.role, content: parsed.content,
        }
        const steps = reasoningById.get(parsed.id)
        if (steps !== undefined) message.reasoningSteps = steps
        collected.set(parsed.id, message)
        blank.delete(parsed.id)
      }
      return null
    }
    // Chronological order. Keys are the list's ordinal strings, so a placeholder
    // hydrated after its neighbours would otherwise land at the end of the Map;
    // sort numerically whenever every id is an ordinal, and keep the discovery
    // order for synthetic (non-ordinal) ids the way earlier fixtures expect.
    const drained = (): Array<[string, { role: 'user' | 'assistant'; content: string; reasoningSteps?: string[] }]> => {
      const entries = Array.from(collected)
      return entries.every(([id]) => /^\d+$/.test(id))
        ? entries.toSorted((a, b) => Number(a[0]) - Number(b[0]))
        : entries
    }
    // Static-only mode: the caller already walked the list on a prior read, so
    // this read must NOT scroll — a second top→bottom walk is exactly what the
    // user saw as "the list scrolls twice". It reads whatever window is currently
    // rendered. The carrier pairs it with the full result of the prior read (see
    // desktop-web-carrier), so the comparison still detects a mid-stream change
    // without touching the scroll position again.
    if (options.staticOnly === true) {
      const bad = await grab()
      if (canceled()) return finish(failure('WEB_CAPTURE_CANCELED'))
      if (bad !== null) return finish(failure(bad))
      if (collected.size === 0) return finish(failure('WEB_CAPTURE_EMPTY'))
      for (const [id, message] of drained()) {
        if (message.content.length > options.maxBytes) return finish(failure('INPUT_TOO_LARGE'))
        const entry: CapturedMessage = { id, role: message.role, content: message.content }
        if (message.reasoningSteps !== undefined) entry.reasoningSteps = message.reasoningSteps
        messages.push(entry)
      }
      return captureEnvelope()
    }
    // Every scroll step and every settle wait below checks `canceled()`, so a
    // cancel takes effect within one step (~150ms) instead of at the end of the
    // walk. `done` collapses "canceled or row error" into one early exit.
    const done = (bad: string | null): unknown | null => canceled()
      ? finish(failure('WEB_CAPTURE_CANCELED'))
      : bad === null ? null : finish(failure(bad))
    // The page auto-scrolls to the newest messages on load; jump to the very top
    // so collection stays chronological. The jump is synchronous, but the virtual
    // list keeps painting its *previous* window for a beat afterwards, and the
    // items it rebuilds show as empty shimmer placeholders. A fixed wait was wrong
    // both ways: 600ms read as a separate "go to the top" step (the "scrolls
    // twice" complaint) while a short one grabbed a stale window. Wait exactly
    // until the list has actually swapped windows, then start walking.
    const firstRowKey = (): string | null => {
      const first = document.querySelector<HTMLElement>('.ds-message')
      return first === null ? null : keyOf(first, 0)
    }
    const beforeJump = firstRowKey()
    scrollEl.scrollTop = 0
    // Nothing to wait for when the whole branch already fits on one screen.
    if (scrollEl.scrollHeight - scrollEl.clientHeight > 5) {
      for (let i = 0; i < 12; i++) {
        // oxlint-disable-next-line no-await-in-loop
        if (!await pause(60)) return finish(failure('WEB_CAPTURE_CANCELED'))
        if (firstRowKey() !== beforeJump) break
      }
    }
    let bad = await grab(); let exit = done(bad); if (exit !== null) return exit
    // Publish once before the first step so the panel shows "0 so far" rather
    // than nothing while the list is still settling.
    let stepCount = 0
    publish(stepCount, false)

    // One pass, small steps. The previous four-stage walk (scan, push-bottom,
    // four bottom holds, second scan) was built on the assumption that a virtual
    // list needs two sweeps to catch every message; measured against the real
    // page it instead caused the "scrolls the whole list four times" the reader
    // saw, and still missed messages because a step of 0.8× the viewport plus a
    // 150ms settle let rows render and be recycled between two grabs. A half-view
    // step with a longer settle catches every row on the way down in one sweep.
    //
    // `lastTop` is not a reliable "done" signal — the virtual list can report the
    // same offset while still delivering rows — so the loop walks until the bottom
    // is reached AND a trailing hold confirms nothing more is loading.
    let lastTop = -1
    // The walk's own deadline. A virtual list keeps revealing rows as it loads,
    // so a very long conversation can outlast any step count; stopping here
    // returns everything collected so far (the envelope is `partial` either
    // way) instead of being killed by the transport, which would lose it all.
    // `walkStart` is declared with `publish`, which reports the elapsed time.
    const walkExpired = (): boolean => Date.now() - walkStart > options.maxWalkMs
    // The step stays at half a viewport: the list only ever scrolls downward,
    // so a row skipped by a larger step is gone for good. Speed instead comes
    // from waiting only as long as the window actually takes to swap (see
    // `settle`), not from scrolling farther per step.
    for (let guard = 0; guard < 2500; guard++) {
      if (walkExpired()) { walkTimedOut = true; break }
      const step = Math.max(scrollEl.clientHeight * 0.5, 80)
      const target = Math.min(scrollEl.scrollTop + step, scrollEl.scrollHeight - scrollEl.clientHeight)
      const before = firstRowKeyOf()
      scrollEl.scrollTop = target
      if (scrollEl.scrollTop === lastTop) break
      lastTop = scrollEl.scrollTop
      // oxlint-disable-next-line no-await-in-loop
      if (!await settle(before)) return finish(failure('WEB_CAPTURE_CANCELED'))
      // oxlint-disable-next-line no-await-in-loop
      bad = await grab(); exit = done(bad); if (exit !== null) return exit
      const atBottom = target >= scrollEl.scrollHeight - scrollEl.clientHeight - 5
      stepCount += 1
      publish(stepCount, atBottom)
      if (atBottom) break
    }

    // Hold at the bottom until the container stops growing: the last messages
    // render a beat after the height stabilizes, and progressive loading only
    // reveals them once the bottom has been held. This replaces the old "four
    // bottom holds then a full second scan" — a single hold that stops on
    // stability catches the same tail without scrolling the whole list again.
    let stable = 0
    for (let i = 0; i < 20; i++) {
      // The tail hold is part of the same budget: a page that keeps growing
      // must not keep the reader waiting past its deadline.
      if (walkExpired()) { walkTimedOut = true; break }
      const before = scrollEl.scrollHeight
      scrollEl.scrollTop = scrollEl.scrollHeight
      // oxlint-disable-next-line no-await-in-loop
      if (!await pause(400)) return finish(failure('WEB_CAPTURE_CANCELED'))
      // oxlint-disable-next-line no-await-in-loop
      bad = await grab(); exit = done(bad); if (exit !== null) return exit
      // The tail hold is still scrolling and collecting, so the panel keeps
      // counting; this loop only runs at the bottom, hence the constant `true`.
      stepCount += 1
      publish(stepCount, true)
      if (scrollEl.scrollHeight === before) {
        stable += 1
        if (stable >= 2) break
      } else {
        stable = 0
      }
    }
    if (collected.size === 0) return finish(failure('WEB_CAPTURE_EMPTY'))
    if (unsupported) return finish(failure('WEB_CAPTURE_UNSUPPORTED'))
    // A row the page itself never rendered still belongs in the record: mark it
    // rather than omit it. `blank` only holds rows no grab ever read, so a
    // placeholder that hydrated later is already in `collected` and untouched.
    for (const [id, role] of blank) {
      if (!collected.has(id)) collected.set(id, { role, content: '[内容未渲染]' })
    }
    for (const [id, message] of drained()) {
      if (message.content.length > options.maxBytes) return finish(failure('INPUT_TOO_LARGE'))
      const entry: CapturedMessage = { id, role: message.role, content: message.content }
      if (message.reasoningSteps !== undefined) entry.reasoningSteps = message.reasoningSteps
      messages.push(entry)
    }
  }
  return captureEnvelope()
}
// oxlint-enable unicorn/consistent-function-scoping

/** No user-controlled code is interpolated; all options are plugin-owned constants. */
export function currentConversationScript(staticOnly = false, maxWalkMs = WALK_BUDGET_MS, captureReasoning = false): string {
  return '(' + readRenderedConversation.toString() + ')(' + JSON.stringify({ adapter: WEB_CAPTURE_ADAPTER,
    script: 'main.6fca03582d.js', maxMessages: LIMITS.maxMessages, maxBytes: LIMITS.manualInputBytes,
    cancelKey: WEB_CAPTURE_CANCEL_KEY, maxWalkMs, ...(staticOnly ? { staticOnly: true } : {}),
    ...(captureReasoning ? { captureReasoning: true } : {}) }) + ')'
}
