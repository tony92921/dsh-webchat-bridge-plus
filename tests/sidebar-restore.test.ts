/**
 * The website's sidebar, folded away after a delete.
 *
 * Four live reports shaped this file, and each one corrected a different mistake:
 *
 *  1. a guard of "only fold what this run unfolded" — the reader's sidebar was
 *     already open, so it never ran;
 *  2. a fold that looked for a zero-width ancestor *while the sidebar was open* —
 *     there is none, so it refused before pressing;
 *  3. a fold that pressed the top-left corner **by position**, where the controls
 *     are the sidebar toggle, a search button and "new conversation" — it opened a
 *     search dialog over the reader's chat instead of folding;
 *  4. and (this release) a fold identified by the control's own label, which is the
 *     only kind of identity this page offers.
 *
 * These are **source-shape checks, not behavioural ones**. The delete ships as one
 * stringified function that runs inside the guest document and depends on that
 * page's layout; a fake DOM cannot honestly stand in for it, and several releases
 * were spent on unit tests that could not observe the thing being fixed. When the
 * fold cannot complete, the reader now receives a `probe` naming the corner's real
 * labels — that is how the remaining uncertainty gets answered from the live page
 * rather than guessed at here.
 *
 * @module dsh-webchat-bridge-plus/tests/sidebar-restore
 */

import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const SOURCE = readFileSync(new URL('../src/adapters/deepseek-delete-reader.ts', import.meta.url), 'utf8')

/**
 * One function's source, from its `const NAME = async` to its matching brace.
 *
 * A plain regex stops at the first `\n  }`, which is a nested closure rather than
 * the end of the function — that is how the first draft of these checks read a
 * truncated body and failed for the wrong reason.
 */
function functionSource(name: string): string {
  const start = SOURCE.indexOf(`const ${name} = async`)
  if (start < 0) throw new Error(`no such function: ${name}`)
  let depth = 0
  let seenBody = false
  for (let index = start; index < SOURCE.length; index++) {
    const char = SOURCE[index]
    if (char === '{') { depth++; seenBody = true } else if (char === '}') {
      depth--
      if (seenBody && depth === 0) return SOURCE.slice(start, index + 1)
    }
  }
  throw new Error(`unterminated function: ${name}`)
}

/** One arrow-function constant, from its name to the matching brace of its body. */
function arrowSource(name: string): string {
  const start = SOURCE.indexOf(`const ${name} = `)
  if (start < 0) throw new Error(`no such binding: ${name}`)
  // Start counting at the binding's own opening brace, not at the first one in the
  // slice: a parameter list or a nested `find(element => { … })` would otherwise be
  // taken for the body and the slice would stop inside it.
  const bodyStart = SOURCE.indexOf('{', SOURCE.indexOf('=>', start))
  if (bodyStart < 0) throw new Error(`no body for: ${name}`)
  let depth = 0
  for (let index = bodyStart; index < SOURCE.length; index++) {
    const char = SOURCE[index]
    if (char === '{') depth++
    else if (char === '}') {
      depth--
      if (depth === 0) return SOURCE.slice(start, index + 1)
    }
  }
  throw new Error(`unterminated binding: ${name}`)
}

describe('the delete folds the website sidebar away', () => {
  it('folds whenever the list is open, not only what this run opened', () => {
    const fold = functionSource('foldSidebar')
    expect(fold).toContain('if (!sidebarOpen()) return true')
    // An ownership flag is what failed twice; it must not come back.
    expect(SOURCE).not.toContain('sidebarWasFolded')
    expect(SOURCE).not.toContain('sidebarOpener')
  })

  it('never decides identity from where the control sits', () => {
    // The reader named this one: the toggle MOVES between the two states — in the
    // rail when folded, in the sidebar header when open. A fixed position box was
    // right in one state and excluded the control in the other.
    const candidates = arrowSource('toggleCandidates')
    // The band is derived from the list's own ancestry, not a constant.
    expect(candidates).toContain('sidebarBand()')
    expect(candidates).toContain('bandRect')
    // No hard-coded left/top threshold may come back.
    expect(candidates).not.toMatch(/rect\.left < \d/)
    expect(candidates).not.toMatch(/rect\.top < \d/)
    // And the band itself is width-derived, so it follows the sidebar as it resizes.
    expect(arrowSource('sidebarBand')).toContain('/ 2')
  })

  it('settles identity by pressing and measuring, in both directions', () => {
    // The one signal this page cannot fake: did the list's visibility flip?
    const toggle = functionSource('sidebarToggle')
    expect(toggle).toContain('wantOpen: boolean')
    expect(toggle).toContain('shown(root) === wantOpen')
    // A press that did not flip it is undone, and a stray panel is dismissed.
    expect(toggle).toContain('closeStrays()')
    expect(toggle).toContain('element.isConnected')
  })

  it('matches the toggle by the labels the page actually uses', () => {
    // The reader sent screenshots of the button's own tooltip, which settled what
    // four releases had guessed at: it reads **打开边栏** when folded and **收起边栏**
    // when open. Every earlier list said 侧边栏 / 展开 / 收起 — none of which appears
    // in either string, because the word is 边栏 with no 侧. The lookup could never
    // match, so both directions failed while the button sat in plain sight.
    const words = /const TOGGLE_WORDS = \[([\s\S]*?)\]/.exec(SOURCE)?.[1] ?? ''
    expect(words).toContain('边栏')
    const open = /const OPEN_LABELS = \[([^\]]+)\]/.exec(SOURCE)?.[1] ?? ''
    const close = /const CLOSE_LABELS = \[([^\]]+)\]/.exec(SOURCE)?.[1] ?? ''
    expect(open).toContain('打开边栏')
    expect(close).toContain('收起边栏')
  })

  it('reads the name from the tooltip, because no attribute carries it', () => {
    // This is the finding that unblocked the fold: the site publishes these names as
    // **hover tooltips**, not as title/aria-label. Nothing in the DOM says 收起边栏
    // until the control is hovered, which is why attribute matching never matched.
    expect(SOURCE).toContain('const hoverLabel = async')
    expect(SOURCE).toContain('const verdictOf = ')
    const label = functionSource('hoverLabel')
    // Hovering is what the reader would do, and it is how the tooltip appears.
    expect(label).toContain('mouseover')
    // A tip left over from the previous control must be cleared first, or it would
    // be read as this control's own name.
    expect(label).toContain('lastHovered')
    // The tip fades in, so a single read is not enough.
    expect(label).toContain('for (let attempt')
    // And opacity is tracked, because a pre-rendered tip is laid out either way.
    expect(SOURCE).toContain('const visibleOpacity = ')
  })

  it('never presses a control that did not say what it is', () => {
    // The reader's report after 1.0.29: "it opens a 搜索对话内容 box first, and only
    // then folds". The cause was a blind loop — press each candidate, keep it if the
    // list flipped, Escape otherwise. On this page pressing the wrong control is not
    // a harmless test: the search button opens a search dialog, and the loop had
    // already opened it before it reached the real toggle.
    //
    // So identity is now established by *asking* — attribute, descendant, tooltip —
    // and silence is not permission.
    const toggle = functionSource('sidebarToggle')
    expect(toggle).toContain('verdictOf')
    expect(toggle).toContain('hoverLabel')
    // Every candidate is asked its name before any press, and the only press left in
    // the whole lookup is the one helper's — so no loop can press an unnamed control.
    expect(toggle).toContain('const tip = await hoverLabel(element)')
    expect(toggle.match(/\.click\(\)/g)?.length).toBe(1)
    // A control that named itself as something else is never a candidate.
    const verdicts = arrowSource('verdictOf')
    expect(verdicts).toContain("return 'other'")
    expect(verdicts).toContain("if (text === '') return 'unknown'")
    expect(verdicts).toContain('SEARCH_WORDS')
  })

  it('folds with the control that measurably opened the list', () => {
    // Cheapest and safest identity there is: a control that opened this list during
    // this run is the toggle, and a control that opened it necessarily has an off
    // state. So the fold presses that one first, and the named lookup is the
    // fallback for a chrome re-render that detached it.
    expect(SOURCE).toContain('let provenOpener: HTMLElement | undefined')
    const reveal = functionSource('revealSidebar')
    expect(reveal).toContain('provenOpener = element')
    const fold = functionSource('foldSidebar')
    expect(fold).toContain('provenOpener !== undefined')
    expect(fold.indexOf('provenOpener')).toBeLessThan(fold.indexOf('await sidebarToggle(false)'))
    // Still measured: a stale handle that no longer folds is discarded, not trusted.
    expect(fold).toContain('waitFor(() => !sidebarOpen()')
  })

  it('goes straight to the remembered toggle, and still asks it to name itself', () => {
    // The reader's suggestion: record where the toggle was so the next run need not
    // scan. Adopted, with one condition that keeps this release's rule intact — a
    // remembered position is a shortcut to a *question*, never a coordinate to
    // press. If the control standing there no longer names itself as the toggle,
    // the memory is dropped and the full scan runs.
    const toggle = functionSource('sidebarToggle')
    expect(toggle).toContain('nearRemembered')
    expect(toggle).toContain('options.hints?.folded')
    expect(toggle).toContain('options.hints?.open')
    // The remembered control goes through the same name-reading as any other.
    expect(toggle).toContain('if (rememberedControl !== undefined) await spend(rememberedControl)')
    // One hint per state, because the toggle MOVES between them.
    expect(SOURCE).toContain('export interface ToggleHints')
    expect(SOURCE).toMatch(/open\?: ToggleHint[\s\S]{0,200}?folded\?: ToggleHint/)
    // A resize makes a stored coordinate a lie, so the viewport travels with it.
    expect(toggle).toContain('window.innerWidth - remembered.width')
    // Only controls the candidate scan would offer are eligible: never a blind
    // coordinate press from `elementFromPoint` alone.
    expect(toggle).toContain('!root.contains(control)')
    // And a verified press is what records a new position.
    expect(toggle).toContain('recall(rect, name, wasOpen)')
  })

  it('records the position before the press, and fills both slots', () => {
    // The reader's report after 1.0.31: "the second delete still walks every button".
    // Two causes, both about *when* and *which* position is recorded.
    //
    // 1. `recall` measured the control *after* the press. The control relocates when
    //    the sidebar changes state — that is why there are two slots — so the rect
    //    taken afterwards describes the other state and was filed under this one.
    // 2. Only the open slot was ever filled. The next delete starts with the sidebar
    //    folded and reads the folded slot, found nothing, and scanned again.
    const source = SOURCE.replace(/\/\/[^\n]*/g, '')
    // The rect is captured before the click, in the same block.
    expect(source).toMatch(/const rect = element\.getBoundingClientRect\(\)[\s\S]{0,600}?element\.click\(\)/)
    expect(source).not.toMatch(/element\.click\(\)[\s\S]{0,200}?recall\(element/)
    // `recall` takes a measured rect, so it cannot re-measure a moved control.
    expect(source).toContain('const recall = (rect: DOMRect, name: string, wasOpen: boolean)')
    // The fold fills the folded slot for the next run, on both success paths.
    const fold = functionSource('foldSidebar')
    expect(fold).toContain('rememberFolded')
    expect(fold.match(/rememberFolded\(/g)?.length).toBe(2)
    // The corner rule has the pre-press rect available to file.
    const reveal = functionSource('revealSidebar')
    expect(reveal).toContain('for (const { element, rect } of corner)')
    expect(reveal).toContain('recall(rect, ')
  })

  it('reports what the controls said when it cannot fold', () => {
    // "Could not fold" is not a useful message on its own; the verdicts gathered
    // while hovering are the only honest account of what was on screen.
    expect(SOURCE).toContain('let lastTrace: string[] = []')
    expect(functionSource('sidebarToggle')).toContain('lastTrace = ')
    expect(SOURCE).toContain('seen=${lastTrace.join')
  })

  it('never presses the search control', () => {
    const searches = /const SEARCH_WORDS = \[([^\]]+)\]/.exec(SOURCE)?.[1] ?? ''
    expect(searches).toContain('搜索')
    expect(searches).toContain('search')
    // The candidate list excludes search before anything is pressed.
    expect(arrowSource('toggleCandidates')).toContain('!SEARCH_WORDS.some')
  })

  it('opens by name first, then by the corner rule the reader proved', () => {
    // Reported live: after a successful fold, the next delete refused with "the
    // sidebar is collapsed, expand it first". Two causes, both removed:
    //  - a `foldedBox()` *precondition* that fails when this page hides the list
    //    without a zero-width ancestor, so the press never happened;
    //  - and treating the two directions as one problem.
    //
    // Folded and open are different pages, so they keep different rules: folded, the
    // toggle names itself 打开边栏 while hovered and the named lookup gets there with
    // no guessing; only if nothing names itself does the corner rule run.
    const reveal = functionSource('revealSidebar')
    const code = reveal.replace(/\/\/[^\n]*/g, '')
    // The named lookup goes first.
    expect(code.indexOf('await sidebarToggle(true)')).toBeGreaterThan(-1)
    expect(code.indexOf('await sidebarToggle(true)')).toBeLessThan(code.indexOf('rect.left < 260'))
    // The box is a hint now, not a gate: `foldedBox()` may be null and the press
    // still has to happen.
    expect(code).not.toMatch(/if \(box === null\) return false/)
    expect(code).toContain('rect.left < 260')
    // And it must still verify each press by measuring.
    expect(code).toContain('waitFor(revealed, 8)')

    const fold = functionSource('foldSidebar')
    expect(fold).toContain('await sidebarToggle(false)')
    expect(fold).toContain('closeStrays()')
  })

  it('still has candidates when the list is hidden and no ancestor measures', () => {
    // The folded state on some re-renders leaves the band unmeasurable. Returning
    // an empty list there is what made "expand" impossible; the fallback narrows to
    // the leftmost controls instead, where the rail's icons are.
    const candidates = arrowSource('toggleCandidates')
    expect(candidates).toContain('if (band === null)')
    expect(candidates).toContain('Number.POSITIVE_INFINITY')
    // Search stays excluded on both paths.
    expect(candidates).toContain('!SEARCH_WORDS.some')
  })

  it('never presses the same candidate twice', () => {
    // The report after 1.0.23: "the list folded, but a search window appeared".
    // The cause was an undo written as a second press. A toggle folds on the second
    // press, but a search button has no off — it just opens the dialog again. So a
    // wrong candidate is dismissed with Escape and never re-pressed.
    // Fold direction only. Opening may press a wrong corner control back — those are
    // the page's own opener and menus. Folding must not, because one of the controls
    // it can reach is search, which has no off state.
    for (const name of ['sidebarToggle', 'foldSidebar']) {
      const body = functionSource(name)
      expect(body).not.toMatch(/isConnected\)\s*element\.click\(\)/)
      expect(body).not.toMatch(/isConnected\)\s*named\.click\(\)/)
      expect(body).not.toMatch(/isConnected\)\s*toggle\.click\(\)/)
    }
    // Escape remains the undo for a wrong candidate while folding.
    expect(functionSource('sidebarToggle')).toContain('closeStrays()')
  })

  it('clears a stray panel after a press that did not do its job', () => {
    // A miss used to be "undone" by pressing the same element again, but this
    // page's chrome shifts as soon as a panel opens, so the undo landed elsewhere.
    // Escape touches no control.
    expect(SOURCE).toContain('const closeStrays = ')
    for (const name of ['foldSidebar', 'revealSidebar']) {
      expect(functionSource(name)).toContain('closeStrays()')
    }
  })

  it('verifies the fold instead of assuming it', () => {
    // The measurement lives in the lookup now, because pressing and measuring are
    // the same act: `wantOpen=false` means "keep the control only if the list left".
    expect(functionSource('sidebarToggle')).toContain('waitFor(settled,')
    const fold = functionSource('foldSidebar')
    expect(fold).toContain('await sidebarToggle(false)')
    // And the caller re-checks the page's own state before reporting success.
    expect(fold).toContain('if (!sidebarOpen()) return true')
  })

  it('runs the fold from one place, after the outcome', () => {
    expect(SOURCE).toContain('const removeConversation = async (): Promise<unknown> => {')
    expect(SOURCE).toMatch(/const outcome = await removeConversation\(\)[\s\S]{0,400}?const folded = await foldSidebar\(\)/)
  })

  it('explains a fold it could not complete, in terms of the page', () => {
    // "Could not fold" is not a useful message on its own: the reader needs to know
    // whether the controls on screen name themselves as the toggle at all.
    expect(SOURCE).toContain('sidebarFolded: false')
    expect(SOURCE).toContain('const probe = `sidebarOpen=')
    expect(SOURCE).toContain('seen=${lastTrace.join')
    // Both branches carry the flag and the probe.
    expect(SOURCE.match(/sidebarFolded: false/g)?.length).toBe(2)
    expect(SOURCE.match(/\bprobe\b/g)?.length).toBeGreaterThanOrEqual(2)
  })
})
